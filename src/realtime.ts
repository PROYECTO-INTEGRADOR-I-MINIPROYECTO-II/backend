import type http from 'node:http';
import { Server, type Socket } from 'socket.io';
import { getAuthAdmin } from './config/firebase';
import { getSala, guardarMensaje, observarSala, type Sala } from './repositories/rooms.repository';
import { getPerfil } from './repositories/users.repository';
import { confiarCloudflare, enteroDeEntorno, ipCliente, Limitador, mensajeLimite, saltosDeProxy, type Regla } from './limitador';
import { historial, rolEnSala } from './services/rooms.service';
import { ID_SALA } from './validaciones';

const MAX_TEXTO = 1000;

type Ack = (res: unknown) => void;
type Datos = { uid: string; username: string; nombre: string; foto: string | null };
type Medios = { audio: boolean; video: boolean; pantalla: boolean; ensordecido: boolean };
type Observacion = { sala: Sala | null; cancelar: () => void };

const PREFIJO_SALA = 'sala:';
const canal = (id: string) => PREFIJO_SALA + id;
const PREFIJO_RTC = 'rtc:';
const grupoRtc = (id: string) => PREFIJO_RTC + id;

/**
 * Cuántas veces por ventana se acepta cada evento. `por` dice a quién se cuenta: a la conexión (cada pestaña) o a la persona (todas sus pestañas).
 * Los eventos que no están aquí no se limitan. `rtc:senal` es alto porque una negociación WebRTC manda muchos candidatos ICE de golpe.
 */
type ReglaEvento = Regla & { por: 'conexion' | 'persona' };
export interface LimitesTiempoReal {
  eventos: Record<string, ReglaEvento>;
  /** Conexiones nuevas por IP (cada una verifica un token con Firebase). */
  conexiones: Regla;
}
const DIEZ_S = 10_000;
export const LIMITES_TIEMPO_REAL: LimitesTiempoReal = {
  eventos: {
    'mensaje:enviar': { max: 10, ventanaMs: DIEZ_S, por: 'persona' },
    'rtc:senal': { max: 300, ventanaMs: DIEZ_S, por: 'conexion' },
    'rtc:medios': { max: 30, ventanaMs: DIEZ_S, por: 'conexion' },
    'sala:unirse': { max: 20, ventanaMs: DIEZ_S, por: 'conexion' },
    'sala:salir': { max: 20, ventanaMs: DIEZ_S, por: 'conexion' },
    'rtc:unirse': { max: 20, ventanaMs: DIEZ_S, por: 'conexion' },
    'rtc:salir': { max: 20, ventanaMs: DIEZ_S, por: 'conexion' },
    'rtc:participantes': { max: 20, ventanaMs: DIEZ_S, por: 'conexion' },
  },
  conexiones: { max: enteroDeEntorno('LIMITE_CONEXIONES_POR_MIN', 300), ventanaMs: 60_000 },
};

let io: Server | undefined;

const error = (code: string, message: string, campo?: string) => ({ error: { code, message, campo } });
const dbError = (err: unknown) => {
  console.error('Error de Firestore en tiempo real:', err);
  return error('DB_UNAVAILABLE', 'No pudimos completar la operación. Intenta de nuevo en unos segundos.');
};
const responder = (ack: unknown, res: unknown) => {
  if (typeof ack === 'function') (ack as Ack)(res);
};
// Id de sala recortado y válido (solo alfanuméricos: evita rutas de Firestore con '/'), o null.
const idSala = (p: unknown) => {
  const id = objeto(p).id;
  const limpio = typeof id === 'string' ? id.trim() : '';
  return ID_SALA.test(limpio) ? limpio : null;
};
const mediosDe = (data: { medios?: Record<string, Medios> }, salaId: string): Medios => data.medios?.[salaId] ?? { audio: false, video: false, pantalla: false, ensordecido: false };
const objeto = (p: unknown): Record<string, unknown> => (p && typeof p === 'object' ? (p as Record<string, unknown>) : {});

async function emitirPresencia(servidor: Server, salaId: string) {
  const sockets = await servidor.in(canal(salaId)).fetchSockets();
  const usuarios = new Map<string, { uid: string; username: string; nombre: string; foto: string | null }>();
  for (const s of sockets) {
    const { uid, username, nombre, foto } = s.data as Datos;
    usuarios.set(uid, { uid, username, nombre, foto });
  }
  servidor.to(canal(salaId)).emit('sala:presencia', { salaId, usuarios: [...usuarios.values()] });
}

const presencia = (servidor: Server, salaId: string) =>
  emitirPresencia(servidor, salaId).catch((err) => console.error('Error emitiendo presencia:', err));

// Quiénes están en la llamada de la sala y con qué medios, para que toda la sala (también quien aún no se ha unido) vea la llamada como en Discord.
// Un solo usuario con dos pestañas aparece una vez por socket; el cliente los junta por uid.
async function participantesLlamada(servidor: Server, salaId: string) {
  const sockets = await servidor.in(grupoRtc(salaId)).fetchSockets();
  return sockets.map((s) => ({ socketId: s.id, uid: (s.data as Datos).uid, nombre: (s.data as Datos).nombre, foto: (s.data as Datos).foto, ...mediosDe(s.data, salaId) }));
}
// Avisa a toda la sala el estado completo de la llamada: se emite al unirse, salir o cambiar de medios alguien (es un estado, no un diff: no se acumula error).
const presenciaLlamada = (servidor: Server, salaId: string) =>
  participantesLlamada(servidor, salaId)
    .then((participantes) => servidor.to(canal(salaId)).emit('rtc:presencia', { salaId, participantes }))
    .catch((err) => console.error('Error emitiendo la presencia de la llamada:', err));

function conectar(servidor: Server, socket: Socket, vigilar: (sala: Sala) => Observacion, limitadores: Map<string, Limitador>) {
  const { uid, nombre } = socket.data as Datos;

  // Pasado el límite el evento se descarta (el handler no corre) y, si trae ack, se responde RATE_LIMITED para que el cliente lo muestre.
  socket.use(([evento, ...args], next) => {
    const limitador = limitadores.get(evento);
    if (!limitador) return next();
    const { por } = limitador.regla as ReglaEvento;
    const r = limitador.consumir(por === 'persona' ? uid : socket.id);
    if (r.permitido) return next();
    responder(args.at(-1), error('RATE_LIMITED', mensajeLimite(r.reinicioSeg)));
  });

  socket.on('sala:unirse', async (payload: unknown, ack: unknown) => {
    const limpio = idSala(payload);
    if (!limpio) return responder(ack, error('VALIDATION_ERROR', 'Indica un ID de sala válido.', 'id'));
    try {
      const sala = await getSala(limpio);
      if (socket.disconnected) return;
      if (!sala) return responder(ack, error('NOT_FOUND', 'La sala no existe. Revisa el ID.'));
      // Se une antes de leer el historial para no perder mensajes en medio; el cliente deduplica por id.
      const grupo = canal(limpio);
      await socket.join(grupo);
      if (socket.disconnected) return;
      try {
        const observacion = vigilar(sala);
        const { mensajes, hayMas } = await historial(limpio);
        const actual = observacion.sala;
        if (!actual) return responder(ack, error('NOT_FOUND', 'La sala ya no existe.'));
        if (!socket.rooms.has(grupo)) return;
        responder(ack, { sala: actual, rol: rolEnSala(actual, uid), mensajes, hayMas });
      } catch (err) {
        await socket.leave(grupo);
        throw err;
      }
      await presencia(servidor, limpio);
    } catch (err) {
      responder(ack, dbError(err));
    }
  });

  socket.on('sala:salir', async (payload: unknown, ack: unknown) => {
    const limpio = idSala(payload);
    if (!limpio) return responder(ack, error('VALIDATION_ERROR', 'Indica un ID de sala válido.', 'id'));
    try {
      await socket.leave(grupoRtc(limpio));
      await socket.leave(canal(limpio));
      responder(ack, { ok: true });
    } catch (err) {
      responder(ack, dbError(err));
    }
  });

  // Señalización WebRTC en malla: quien entra crea las ofertas hacia los pares existentes (sin glare).
  socket.on('rtc:unirse', async (payload: unknown, ack: unknown) => {
    const { salaId, audio, video, pantalla, ensordecido } = objeto(payload);
    if (typeof salaId !== 'string' || !socket.rooms.has(canal(salaId))) {
      return responder(ack, error('FORBIDDEN', 'Primero únete a la sala.'));
    }
    const grupo = grupoRtc(salaId);
    const medios: Medios = { audio: audio === true, video: video === true, pantalla: pantalla === true, ensordecido: ensordecido === true };
    try {
      const pares = (await participantesLlamada(servidor, salaId)).filter((p) => p.socketId !== socket.id);
      if (!socket.rooms.has(canal(salaId))) return responder(ack, error('FORBIDDEN', 'Primero únete a la sala.'));
      // Sin await entre comprobar y unir: dos rtc:unirse concurrentes no duplican par-nuevo. Asume una sola instancia (adapter en memoria).
      const yaEstaba = socket.rooms.has(grupo);
      socket.data.medios = { ...socket.data.medios, [salaId]: medios };
      await socket.join(grupo);
      if (!yaEstaba) socket.to(grupo).emit('rtc:par-nuevo', { salaId, socketId: socket.id, uid, nombre, foto: (socket.data as Datos).foto, ...medios });
      else socket.to(grupo).emit('rtc:medios', { salaId, socketId: socket.id, uid, ...medios });
      responder(ack, { pares });
      void presenciaLlamada(servidor, salaId);
    } catch (err) {
      responder(ack, dbError(err));
    }
  });

  socket.on('rtc:medios', (payload: unknown, ack: unknown) => {
    const { salaId, audio, video, pantalla = false, ensordecido = false } = objeto(payload);
    if (typeof salaId !== 'string' || !socket.rooms.has(grupoRtc(salaId))) {
      return responder(ack, error('FORBIDDEN', 'Primero únete a la llamada.'));
    }
    if (typeof audio !== 'boolean') return responder(ack, error('VALIDATION_ERROR', 'Indica si el micrófono está activo.', 'audio'));
    if (typeof video !== 'boolean') return responder(ack, error('VALIDATION_ERROR', 'Indica si la cámara está activa.', 'video'));
    if (typeof pantalla !== 'boolean') return responder(ack, error('VALIDATION_ERROR', 'Indica si estás compartiendo pantalla.', 'pantalla'));
    if (typeof ensordecido !== 'boolean') return responder(ack, error('VALIDATION_ERROR', 'Indica si estás ensordecido.', 'ensordecido'));
    socket.data.medios = { ...socket.data.medios, [salaId]: { audio, video, pantalla, ensordecido } };
    socket.to(grupoRtc(salaId)).emit('rtc:medios', { salaId, socketId: socket.id, uid, audio, video, pantalla, ensordecido });
    responder(ack, { ok: true });
    void presenciaLlamada(servidor, salaId);
  });

  // Quién está en la llamada ahora mismo, para quien llega a la sala (o reconecta) sin haberse unido a ella.
  socket.on('rtc:participantes', async (payload: unknown, ack: unknown) => {
    const { salaId } = objeto(payload);
    if (typeof salaId !== 'string' || !socket.rooms.has(canal(salaId))) {
      return responder(ack, error('FORBIDDEN', 'Primero únete a la sala.'));
    }
    try {
      responder(ack, { participantes: await participantesLlamada(servidor, salaId) });
    } catch (err) {
      responder(ack, dbError(err));
    }
  });

  // Sale solo de la llamada; sigue en la sala y el chat. El aviso rtc:par-salio sale del hook leave-room.
  socket.on('rtc:salir', async (payload: unknown, ack: unknown) => {
    const { salaId } = objeto(payload);
    const limpio = typeof salaId === 'string' ? salaId.trim() : '';
    if (!ID_SALA.test(limpio)) return responder(ack, error('VALIDATION_ERROR', 'Indica un ID de sala válido.', 'salaId'));
    try {
      await socket.leave(grupoRtc(limpio));
      responder(ack, { ok: true });
    } catch (err) {
      responder(ack, dbError(err));
    }
  });

  socket.on('rtc:senal', (payload: unknown, ack: unknown) => {
    const { salaId, para, descripcion, candidato } = objeto(payload);
    if (typeof salaId !== 'string' || !socket.rooms.has(grupoRtc(salaId))) {
      return responder(ack, error('FORBIDDEN', 'Primero únete a la llamada.'));
    }
    if (typeof para !== 'string' || !servidor.of('/').adapter.rooms.get(grupoRtc(salaId))?.has(para)) {
      return responder(ack, error('VALIDATION_ERROR', 'El destinatario no está en la llamada.', 'para'));
    }
    const esDescripcion = typeof descripcion === 'object' && descripcion !== null;
    const esCandidato = typeof candidato === 'object' && candidato !== null;
    if (esDescripcion === esCandidato) {
      return responder(ack, error('VALIDATION_ERROR', 'Envía solo una descripción o un candidato.', 'descripcion'));
    }
    servidor.to(para).emit('rtc:senal', { salaId, de: socket.id, ...(esDescripcion ? { descripcion } : { candidato }) });
    responder(ack, { ok: true });
  });

  socket.on('mensaje:enviar', async (payload: unknown, ack: unknown) => {
    const { salaId, texto } = objeto(payload);
    if (typeof salaId !== 'string' || !socket.rooms.has(canal(salaId))) {
      return responder(ack, error('FORBIDDEN', 'Primero únete a la sala.'));
    }
    const limpio = typeof texto === 'string' ? texto.trim() : '';
    if (!limpio || limpio.length > MAX_TEXTO) {
      return responder(ack, error('VALIDATION_ERROR', `El mensaje debe tener entre 1 y ${MAX_TEXTO} caracteres.`, 'texto'));
    }
    try {
      const mensaje = await guardarMensaje(salaId, { uid, autor: nombre, texto: limpio });
      if (!mensaje) {
        return responder(ack, error('NOT_FOUND', 'La sala ya no existe.'));
      }
      servidor.to(canal(salaId)).emit('mensaje:nuevo', mensaje);
      responder(ack, { mensaje });
    } catch (err) {
      responder(ack, dbError(err));
    }
  });
}

export function iniciarTiempoReal(server: http.Server, limites: LimitesTiempoReal = LIMITES_TIEMPO_REAL) {
  // Misma regla que app.ts: sin CORS_ORIGIN no se permite ningún origen.
  const servidor = new Server(server, { maxHttpBufferSize: 64 * 1024, cors: { origin: process.env.CORS_ORIGIN?.split(',').map((s) => s.trim()) ?? false } });
  io = servidor;
  const limitadores = new Map(Object.entries(limites.eventos).map(([evento, regla]) => [evento, new Limitador(regla)]));
  const conexiones = new Limitador(limites.conexiones);
  const saltos = saltosDeProxy();

  const observaciones = new Map<string, Observacion>();
  const adapter = servidor.of('/').adapter;
  adapter.on('leave-room', (grupo: string, socketId: string) => {
    if (grupo.startsWith(PREFIJO_RTC)) {
      const salaId = grupo.slice(PREFIJO_RTC.length);
      servidor.to(grupo).emit('rtc:par-salio', { salaId, socketId, nombre: (servidor.sockets.sockets?.get(socketId)?.data as Datos | undefined)?.nombre });
      void presenciaLlamada(servidor, salaId);
    }
    if (grupo.startsWith(PREFIJO_SALA) && adapter.rooms.get(grupo)?.size) {
      void presencia(servidor, grupo.slice(PREFIJO_SALA.length));
    }
  });
  adapter.on('delete-room', (grupo: string) => {
    observaciones.get(grupo)?.cancelar();
    observaciones.delete(grupo);
  });

  // La API y el servicio Socket.IO comparten Firestore aunque estén en procesos distintos.
  function vigilar(sala: Sala): Observacion {
    const grupo = canal(sala.id);
    const existente = observaciones.get(grupo);
    if (existente) return existente;
    let cancelarWatch: (() => void) | undefined;
    let reintento: ReturnType<typeof setTimeout> | undefined;
    let espera = 1000;
    let generacion = 0;
    const observacion: Observacion = { sala, cancelar: () => {
      generacion++;
      if (reintento) clearTimeout(reintento);
      cancelarWatch?.();
    } };
    observaciones.set(grupo, observacion);

    function observar() {
      if (observaciones.get(grupo) !== observacion || !adapter.rooms.get(grupo)?.size) return;
      const turno = ++generacion;
      const vigente = () => turno === generacion && observaciones.get(grupo) === observacion;
      const fallo = (err: unknown) => {
        if (!vigente()) return;
        generacion++;
        cancelarWatch?.();
        cancelarWatch = undefined;
        console.error('Error observando la sala:', err);
        reintento = setTimeout(() => {
          reintento = undefined;
          observar();
        }, espera);
        espera = Math.min(espera * 2, 30000);
      };
      try {
        const cancelar = observarSala(sala.id, (actual) => {
          if (!vigente()) return;
          espera = 1000;
          const anterior = observacion.sala;
          observacion.sala = actual;
          if (!actual) {
            servidor.to(grupo).emit('sala:eliminada', { salaId: sala.id });
            servidor.in(grupo).socketsLeave([grupo, grupoRtc(sala.id)]);
          } else if (actual.nombre !== anterior?.nombre || actual.descripcion !== anterior?.descripcion) {
            servidor.to(grupo).emit('sala:actualizada', { sala: actual });
          }
        }, fallo);
        // Un callback síncrono pudo cancelar esta suscripción antes de recibir su cierre.
        if (vigente()) cancelarWatch = cancelar;
        else cancelar();
      } catch (err) {
        fallo(err);
      }
    }
    observar();
    return observacion;
  }

  // io.use espera un callback síncrono: la promesa se maneja aquí.
  servidor.use((socket, next) => {
    const ip = ipCliente(socket.handshake.headers, socket.handshake.address, saltos, confiarCloudflare());
    const r = conexiones.consumir(ip);
    if (!r.permitido) {
      const message = mensajeLimite(r.reinicioSeg);
      return next(Object.assign(new Error(message), { data: { code: 'RATE_LIMITED', message } }));
    }
    autenticar(socket, next).catch(next);
  });

  servidor.on('connection', (socket) => conectar(servidor, socket, vigilar, limitadores));
  return servidor;
}

async function autenticar(socket: Socket, next: (err?: Error) => void) {
  const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
  const fallo = (code: string, message: string) => next(Object.assign(new Error(message), { data: { code, message } }));
  if (typeof token !== 'string' || !token) return fallo('UNAUTHENTICATED', 'Inicia sesión para continuar.');
  try {
    const { uid } = await getAuthAdmin().verifyIdToken(token, true);
    const perfil = await getPerfil(uid);
    if (!perfil?.username) return fallo('PROFILE_INCOMPLETE', 'Primero elige tu username.');
    const nombre = `${perfil.nombres} ${perfil.apellidos}`.trim() || perfil.username;
    socket.data = { uid, username: perfil.username, nombre, foto: perfil.foto ?? null } satisfies Datos;
    await socket.join('user:' + uid);
    next();
  } catch (err) {
    if (String((err as { code?: unknown }).code).startsWith('auth/')) return fallo('UNAUTHENTICATED', 'Inicia sesión para continuar.');
    console.error('Error verificando el token del socket:', err);
    fallo('AUTH_UNAVAILABLE', 'No pudimos verificar tu sesión. Intenta de nuevo en unos segundos.');
  }
}

// Corta las conexiones de un usuario (p. ej. al eliminar su cuenta).
export function desconectarUsuario(uid: string) {
  io?.in('user:' + uid).disconnectSockets(true);
}
