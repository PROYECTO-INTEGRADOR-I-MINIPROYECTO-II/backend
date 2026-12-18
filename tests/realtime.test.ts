import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as cliente, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app';
import { getAuthAdmin, getDb } from '../src/config/firebase';
import { desconectarUsuario } from '../src/realtime';
import { crearServidorTiempoReal } from '../src/tiempo-real';
import { crearCuenta, hayEmulador, limpiar } from './emulador';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe.skipIf(!hayEmulador)('tiempo real (emuladores)', () => {
  const server = crearServidorTiempoReal();
  let url = '';
  const abiertos: Socket[] = [];

  beforeAll(async () => {
    process.env.INTERNO_TOKEN = 'secreto';
    await new Promise<void>((ok) => server.listen(0, ok));
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
    process.env.REALTIME_URL = url;
  });
  afterAll(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
  beforeEach(limpiar);
  afterEach(() => abiertos.splice(0).forEach((s) => s.close()));

  const conectar = (token?: string) => {
    const s = cliente(url, { auth: { token }, reconnection: false, forceNew: true });
    abiertos.push(s);
    return s;
  };
  const conectado = (s: Socket) => new Promise<Socket>((ok, ko) => { s.on('connect', () => ok(s)); s.on('connect_error', ko); });
  const rechazo = (s: Socket) => new Promise<{ data?: { code: string } }>((ok) => s.on('connect_error', ok));
  const emitir = (s: Socket, evento: string, payload: unknown) => s.emitWithAck(evento, payload);
  const siguiente = <T = any>(s: Socket, evento: string) => new Promise<T>((ok) => s.once(evento, ok));
  const pausa = (ms = 300) => new Promise((ok) => setTimeout(ok, ms));

  async function usuario(correo: string, username: string) {
    const { idToken, localId } = await crearCuenta(correo);
    await request(app).put('/api/usuarios/yo/username').set(bearer(idToken)).send({ username }).expect(200);
    const { nombres, apellidos } = (await request(app).get('/api/usuarios/yo').set(bearer(idToken)).expect(200)).body;
    const nombre = `${nombres} ${apellidos}`.trim() || username;
    return { idToken, uid: localId, nombre, socket: await conectado(conectar(idToken)) };
  }
  const crearSala = async (token: string) =>
    (await request(app).post('/api/salas').set(bearer(token)).send({ nombre: 'Estudio' }).expect(201)).body.id as string;

  it('rechaza el handshake sin token o con token inválido', async () => {
    expect((await rechazo(conectar())).data?.code).toBe('UNAUTHENTICATED');
    expect((await rechazo(conectar('basura'))).data?.code).toBe('UNAUTHENTICATED');
  });

  it('rechaza si no hay perfil con username', async () => {
    const { idToken } = await crearCuenta('ana@x.com');
    expect((await rechazo(conectar(idToken))).data?.code).toBe('PROFILE_INCOMPLETE');
  });

  it('valida el ID al unirse y lo recorta', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const id = await crearSala(ana.idToken);
    expect((await emitir(ana.socket, 'sala:unirse', { id: 'noexiste' })).error.code).toBe('NOT_FOUND');
    expect((await emitir(ana.socket, 'sala:unirse', { id: '   ' })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'id' });
    expect((await emitir(ana.socket, 'sala:unirse', null)).error.code).toBe('VALIDATION_ERROR');
    expect((await emitir(ana.socket, 'sala:unirse', { id: `  ${id} ` })).sala.id).toBe(id);
  });

  it('el mensaje llega a la misma sala, no a otra, y se guarda', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const cai = await usuario('cai@x.com', 'cai');
    const sala = await crearSala(ana.idToken);
    const otra = await crearSala(cai.idToken);
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    await emitir(bea.socket, 'sala:unirse', { id: sala });
    await emitir(cai.socket, 'sala:unirse', { id: otra });

    let fuera = false;
    cai.socket.on('mensaje:nuevo', () => (fuera = true));
    const recibido = siguiente(bea.socket, 'mensaje:nuevo');
    const ack = await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: '  hola  ' });
    expect(ack.mensaje).toMatchObject({ salaId: sala, uid: ana.uid, autor: ana.nombre, texto: 'hola' });
    expect(await recibido).toEqual(ack.mensaje);
    await pausa();
    expect(fuera).toBe(false);

    const docs = await getDb().collection('rooms').doc(sala).collection('messages').get();
    expect(docs.size).toBe(1);
    expect(docs.docs[0].data()).toEqual({ uid: ana.uid, autor: ana.nombre, texto: 'hola', creado: ack.mensaje.creado });
  });

  it('rechaza texto vacío o demasiado largo y no lo guarda', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const sala = await crearSala(ana.idToken);
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    for (const texto of ['', '   ', 'a'.repeat(1001), 5]) {
      expect((await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'texto' });
    }
    expect((await getDb().collection('rooms').doc(sala).collection('messages').get()).empty).toBe(true);
  });

  it('no deja enviar sin unirse', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const sala = await crearSala(ana.idToken);
    expect((await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: 'hola' })).error.code).toBe('FORBIDDEN');
    expect((await emitir(ana.socket, 'mensaje:enviar', null)).error.code).toBe('FORBIDDEN');
    for (const salaId of [`user:${ana.uid}`, ana.socket.id]) {
      expect((await emitir(ana.socket, 'mensaje:enviar', { salaId, texto: 'hola' })).error.code).toBe('FORBIDDEN');
    }
    const rooms = await getDb().collection('rooms').listDocuments();
    expect(rooms.map((d) => d.id)).toEqual([sala]);
    expect((await rooms[0].collection('messages').get()).empty).toBe(true);
  });

  it('avisa a los participantes cuando el anfitrión edita o borra la sala', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = await crearSala(ana.idToken);
    const otra = await crearSala(bea.idToken);
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    await emitir(bea.socket, 'sala:unirse', { id: sala });
    await emitir(ana.socket, 'sala:unirse', { id: otra });
    await emitir(bea.socket, 'mensaje:enviar', { salaId: sala, texto: 'hola' });

    const actualizada = siguiente(bea.socket, 'sala:actualizada');
    await request(app).patch(`/api/salas/${sala}`).set(bearer(ana.idToken)).send({ nombre: 'Nuevo nombre' }).expect(200);
    expect(await actualizada).toMatchObject({ sala: { id: sala, nombre: 'Nuevo nombre' } });

    const eliminada = siguiente(bea.socket, 'sala:eliminada');
    await request(app).delete(`/api/salas/${sala}`).set(bearer(ana.idToken)).expect(204);
    expect(await eliminada).toEqual({ salaId: sala });
    expect((await emitir(bea.socket, 'mensaje:enviar', { salaId: sala, texto: 'hola' })).error.code).toBe('FORBIDDEN');
    expect((await getDb().collection('rooms').doc(sala).collection('messages').get()).empty).toBe(true);
    expect((await emitir(ana.socket, 'mensaje:enviar', { salaId: otra, texto: 'hola' })).mensaje.salaId).toBe(otra);
    expect((await emitir(bea.socket, 'sala:unirse', { id: sala })).error.code).toBe('NOT_FOUND');
  });

  it('rechaza IDs con caracteres no válidos', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    for (const id of ['a/messages/m', 'user:x', 'a'.repeat(129)]) {
      expect((await emitir(ana.socket, 'sala:unirse', { id })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'id' });
    }
  });

  it('sala:salir no saca de la sala privada: desconectarUsuario sigue funcionando', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    await emitir(ana.socket, 'sala:salir', { id: `user:${ana.uid}` });
    const cerrado = new Promise((ok) => ana.socket.on('disconnect', ok));
    desconectarUsuario(ana.uid);
    await cerrado;
    expect(ana.socket.connected).toBe(false);
  });

  it('el ack de unirse incluye el rol', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = await crearSala(ana.idToken);
    expect((await emitir(ana.socket, 'sala:unirse', { id: sala })).rol).toBe('anfitrion');
    expect((await emitir(bea.socket, 'sala:unirse', { id: sala })).rol).toBe('participante');
  });

  it('el ack de sala:unirse incluye el historial', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = await crearSala(ana.idToken);
    const vacio = await emitir(ana.socket, 'sala:unirse', { id: sala });
    expect(vacio).toMatchObject({ mensajes: [], hayMas: false });
    const { mensaje } = await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: 'hola' });
    const ack = await emitir(bea.socket, 'sala:unirse', { id: sala });
    expect(ack.mensajes).toEqual([mensaje]);
    expect(ack.hayMas).toBe(false);
  });

  it('al reconectar recupera el chat de su sala y vuelve a recibir en vivo', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = await crearSala(ana.idToken);
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    await emitir(bea.socket, 'sala:unirse', { id: sala });
    bea.socket.disconnect();

    const ausente = await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: 'Mientras no estabas' });
    await conectado(bea.socket.connect());
    const ack = await emitir(bea.socket, 'sala:unirse', { id: sala });
    expect(ack.mensajes).toEqual([ausente.mensaje]);

    const recibido = siguiente(bea.socket, 'mensaje:nuevo');
    const presente = await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: 'Ya volviste' });
    expect(await recibido).toEqual(presente.mensaje);
  });

  it('emite la presencia al unirse y al salir', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = await crearSala(ana.idToken);
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    const lista = siguiente(ana.socket, 'sala:presencia');
    await emitir(bea.socket, 'sala:unirse', { id: sala });
    const { usuarios } = await lista;
    expect(usuarios).toHaveLength(2);
    expect(usuarios).toEqual(
      expect.arrayContaining([
        { uid: ana.uid, username: 'ana', nombre: ana.nombre, foto: null },
        { uid: bea.uid, username: 'bea', nombre: bea.nombre, foto: null },
      ]),
    );

    const tras = siguiente(ana.socket, 'sala:presencia');
    bea.socket.close();
    expect((await tras).usuarios).toEqual([{ uid: ana.uid, username: 'ana', nombre: ana.nombre, foto: null }]);
  });

  it('desconectarUsuario corta sus sockets', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const cerrado = new Promise((ok) => ana.socket.on('disconnect', ok));
    desconectarUsuario(ana.uid);
    await cerrado;
    expect(ana.socket.connected).toBe(false);
  });

  it('eliminar la cuenta corta sus sockets', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const cerrado = new Promise((ok) => ana.socket.on('disconnect', ok));
    await request(app).delete('/api/usuarios/yo').set(bearer(ana.idToken)).expect(204);
    await cerrado;
    expect(ana.socket.connected).toBe(false);
    expect((await rechazo(conectar(ana.idToken))).data?.code).toBe('UNAUTHENTICATED');
  });

  it('/api/health responde 200', async () => {
    expect((await fetch(`${url}/api/health`)).status).toBe(200);
  });

  it('el endpoint interno exige el token correcto', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const llamar = (headers: Record<string, string> = {}) => fetch(`${url}/interno/desconectar/${ana.uid}`, { method: 'POST', headers });
    expect((await llamar()).status).toBe(401);
    expect((await llamar({ 'x-interno': 'otro' })).status).toBe(401);
    await pausa(100);
    expect(ana.socket.connected).toBe(true);
    const cerrado = new Promise((ok) => ana.socket.on('disconnect', ok));
    expect((await llamar({ 'x-interno': 'secreto' })).status).toBe(204);
    await cerrado;
    expect(ana.socket.connected).toBe(false);
  });

  it('sin INTERNO_TOKEN configurado el endpoint interno responde 401', async () => {
    const guardado = process.env.INTERNO_TOKEN;
    delete process.env.INTERNO_TOKEN;
    try {
      expect((await fetch(`${url}/interno/desconectar/x`, { method: 'POST', headers: { 'x-interno': '' } })).status).toBe(401);
    } finally {
      process.env.INTERNO_TOKEN = guardado;
    }
  });

  it('si el tiempo real no responde, eliminar la cuenta da 502 y no la borra', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const guardado = process.env.REALTIME_URL;
    process.env.REALTIME_URL = 'http://localhost:1';
    try {
      const r = await request(app).delete('/api/usuarios/yo').set(bearer(ana.idToken)).expect(502);
      expect(r.body.error?.code ?? r.body.code).toBe('REALTIME_UNAVAILABLE');
    } finally {
      process.env.REALTIME_URL = guardado;
    }
    expect((await getAuthAdmin().getUser(ana.uid)).uid).toBe(ana.uid);
    // La sesión no se revocó: el mismo token sirve para reintentar.
    await request(app).delete('/api/usuarios/yo').set(bearer(ana.idToken)).expect(204);
  });

  it('rutas desconocidas dan 404', async () => {
    expect((await fetch(`${url}/otra`)).status).toBe(404);
  });

  describe('señalización WebRTC', () => {
    async function llamada(n: number) {
      const ana = await usuario('ana@x.com', 'ana');
      const sala = await crearSala(ana.idToken);
      const todos = [ana];
      for (const nom of ['bea', 'cai'].slice(0, n - 1)) todos.push(await usuario(`${nom}@x.com`, nom));
      for (const u of todos) await emitir(u.socket, 'sala:unirse', { id: sala });
      return { sala, todos };
    }

    it('exige sala:unirse y la lista de pares excluye al propio', async () => {
      const { sala, todos: [ana, bea] } = await llamada(2);
      const fuera = await usuario('dan@x.com', 'dan');
      expect((await emitir(fuera.socket, 'rtc:unirse', { salaId: sala })).error.code).toBe('FORBIDDEN');
      expect((await emitir(ana.socket, 'rtc:unirse', null)).error.code).toBe('FORBIDDEN');
      expect(await emitir(ana.socket, 'rtc:unirse', { salaId: sala })).toEqual({ pares: [] });
      const nuevo = siguiente(ana.socket, 'rtc:par-nuevo');
      const ack = await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      expect(ack.pares).toEqual([{ socketId: ana.socket.id, uid: ana.uid, nombre: ana.nombre, foto: null, audio: false, video: false, pantalla: false, ensordecido: false }]);
      expect(await nuevo).toEqual({ salaId: sala, socketId: bea.socket.id, uid: bea.uid, nombre: bea.nombre, foto: null, audio: false, video: false, pantalla: false, ensordecido: false });
    });

    it('incluye el estado inicial de micrófono y cámara en el ack y en rtc:par-nuevo', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala, audio: true, video: 'si' });
      const nuevo = siguiente(ana.socket, 'rtc:par-nuevo');
      const ack = await emitir(bea.socket, 'rtc:unirse', { salaId: sala, audio: false, video: true });
      expect(ack.pares).toMatchObject([{ socketId: ana.socket.id, audio: true, video: false }]);
      expect(await nuevo).toMatchObject({ socketId: bea.socket.id, audio: false, video: true });
      const ack2 = await emitir(cai.socket, 'rtc:unirse', { salaId: sala });
      expect(ack2.pares).toMatchObject([{ audio: true, video: false }, { audio: false, video: true }]);
    });

    it('rtc:medios actualiza el estado y avisa a los demás, no al emisor', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      for (const u of [ana, bea]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      let propio = false;
      ana.socket.on('rtc:medios', () => (propio = true));
      const aviso = siguiente(bea.socket, 'rtc:medios');
      expect(await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: false })).toEqual({ ok: true });
      expect(await aviso).toEqual({ salaId: sala, socketId: ana.socket.id, uid: ana.uid, audio: true, video: false, pantalla: false, ensordecido: false });
      expect(propio).toBe(false);
      const ack = await emitir(cai.socket, 'rtc:unirse', { salaId: sala });
      expect(ack.pares).toMatchObject([{ uid: ana.uid, audio: true, video: false }, { uid: bea.uid, audio: false, video: false }]);
    });

    it('quien llega tarde ve el último estado de medios de los demás', async () => {
      const { sala, todos: [ana, bea] } = await llamada(2);
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
      for (let i = 0; i < 5; i++) await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: i % 2 === 0, video: i % 2 === 1 });
      await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: false, video: true });
      const ack = await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      expect(ack.pares).toMatchObject([{ uid: ana.uid, audio: false, video: true }]);
      const lista = await emitir(bea.socket, 'rtc:participantes', { salaId: sala });
      expect(lista.participantes).toMatchObject([{ uid: ana.uid, audio: false, video: true }, { uid: bea.uid, audio: false, video: false }]);
    });

    it('pantalla se reenvía, aparece en la presencia y en pares de quien llega tarde, y vale false si se omite', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      for (const u of [ana, bea]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      await pausa();
      const aviso = siguiente(bea.socket, 'rtc:medios');
      const presencia = siguiente(cai.socket, 'rtc:presencia');
      await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: false, video: true, pantalla: true });
      expect(await aviso).toMatchObject({ socketId: ana.socket.id, pantalla: true });
      expect((await presencia).participantes).toMatchObject([{ uid: ana.uid, pantalla: true }, { uid: bea.uid, pantalla: false }]);
      const ack = await emitir(cai.socket, 'rtc:unirse', { salaId: sala });
      expect(ack.pares).toMatchObject([{ uid: ana.uid, pantalla: true }, { uid: bea.uid, pantalla: false }]);
      expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true, pantalla: 'si' })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'pantalla' });
      await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true });
      expect((await emitir(cai.socket, 'rtc:participantes', { salaId: sala })).participantes[0]).toMatchObject({ uid: ana.uid, pantalla: false });
    });

    it('ensordecido se reenvía, aparece en la presencia y en pares de quien llega tarde, y vale false si se omite', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      for (const u of [ana, bea]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      await pausa();
      const aviso = siguiente(bea.socket, 'rtc:medios');
      const presencia = siguiente(cai.socket, 'rtc:presencia');
      await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: false, ensordecido: true });
      expect(await aviso).toMatchObject({ socketId: ana.socket.id, ensordecido: true });
      expect((await presencia).participantes).toMatchObject([{ uid: ana.uid, ensordecido: true }, { uid: bea.uid, ensordecido: false }]);
      const ack = await emitir(cai.socket, 'rtc:unirse', { salaId: sala });
      expect(ack.pares).toMatchObject([{ uid: ana.uid, ensordecido: true }, { uid: bea.uid, ensordecido: false }]);
      expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true, ensordecido: 'si' })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'ensordecido' });
      await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true });
      expect((await emitir(cai.socket, 'rtc:participantes', { salaId: sala })).participantes[0]).toMatchObject({ uid: ana.uid, ensordecido: false });
    });

    it('rtc:medios valida el payload y exige estar en la llamada', async () => {
      const { sala, todos: [ana] } = await llamada(1);
      expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true })).error.code).toBe('FORBIDDEN');
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
      expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: 'x', video: true })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'audio' });
      expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'video' });
    });

    it('toda la sala ve quién está en la llamada, también quien no se unió (rtc:presencia y rtc:participantes)', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      const visto = (u: typeof ana) => {
        const estados: any[] = [];
        u.socket.on('rtc:presencia', (p) => estados.push(p.participantes.map((x: any) => `${x.uid}:${x.audio ? 'a' : '-'}${x.video ? 'v' : '-'}`)));
        return estados;
      };
      const deCai = visto(cai); // Cai nunca entra a la llamada
      expect(await emitir(cai.socket, 'rtc:participantes', { salaId: sala })).toEqual({ participantes: [] });
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala, audio: true, video: true });
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala, audio: true });
      await emitir(bea.socket, 'rtc:medios', { salaId: sala, audio: false, video: false });
      await pausa();
      expect(deCai.at(-1)).toEqual([`${ana.uid}:av`, `${bea.uid}:--`]);
      const ack = await emitir(cai.socket, 'rtc:participantes', { salaId: sala });
      expect(ack.participantes).toMatchObject([{ uid: ana.uid, audio: true, video: true }, { uid: bea.uid, audio: false, video: false }]);
      await emitir(ana.socket, 'rtc:salir', { salaId: sala });
      await pausa();
      expect(deCai.at(-1)).toEqual([`${bea.uid}:--`]);
      bea.socket.close(); // al desconectarse también se avisa
      await pausa(500);
      expect(deCai.at(-1)).toEqual([]);
    });

    it('rtc:participantes exige estar en la sala', async () => {
      const { sala } = await llamada(1);
      const fuera = await usuario('dan@x.com', 'dan');
      expect((await emitir(fuera.socket, 'rtc:participantes', { salaId: sala })).error.code).toBe('FORBIDDEN');
      expect((await emitir(fuera.socket, 'rtc:participantes', null)).error.code).toBe('FORBIDDEN');
    });

    it('rtc:unirse repetido (incluso concurrente) no duplica par-nuevo', async () => {
      const { sala, todos: [ana, bea] } = await llamada(2);
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
      const nuevos: string[] = [];
      ana.socket.on('rtc:par-nuevo', (p) => nuevos.push(p.socketId));
      await Promise.all([emitir(bea.socket, 'rtc:unirse', { salaId: sala }), emitir(bea.socket, 'rtc:unirse', { salaId: sala })]);
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      await pausa();
      expect(nuevos).toEqual([bea.socket.id]);
    });

    it('con 4 participantes y orden mezclado cada uno recibe sus avisos', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      const dan = await usuario('dan@x.com', 'dan');
      await emitir(dan.socket, 'sala:unirse', { id: sala });
      const todos = [ana, bea, cai, dan];
      const ids = new Map(todos.map((u) => [u, u.socket.id!]));
      const id = (u: (typeof todos)[number]) => ids.get(u)!;
      const ev = new Map(todos.map((u) => [id(u), [] as string[]]));
      for (const u of todos) {
        u.socket.on('rtc:par-nuevo', (p) => ev.get(id(u))!.push('+' + p.socketId));
        u.socket.on('rtc:par-salio', (p) => ev.get(id(u))!.push('-' + p.socketId));
      }
      await emitir(cai.socket, 'rtc:unirse', { salaId: sala });
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
      await emitir(dan.socket, 'rtc:unirse', { salaId: sala });
      await emitir(ana.socket, 'sala:salir', { id: sala });
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      cai.socket.close();
      await pausa();
      expect(ev.get(id(cai))).toEqual(['+' + id(ana), '+' + id(dan), '-' + id(ana)].concat('+' + id(bea)));
      expect(ev.get(id(ana))).toEqual(['+' + id(dan)]);
      expect(ev.get(id(dan))).toEqual(['-' + id(ana), '+' + id(bea), '-' + id(cai)]);
      expect(ev.get(id(bea))).toEqual(['-' + id(cai)]);
    });

    it('reenvía oferta, respuesta y candidato solo al destinatario', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      for (const u of [ana, bea, cai]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      let ajeno = false;
      cai.socket.on('rtc:senal', () => (ajeno = true));
      const descripcion = { type: 'offer', sdp: 'v=0\r\n'.repeat(1500) };
      const oferta = siguiente(ana.socket, 'rtc:senal');
      expect(await emitir(bea.socket, 'rtc:senal', { salaId: sala, para: ana.socket.id, descripcion })).toEqual({ ok: true });
      expect(await oferta).toEqual({ salaId: sala, de: bea.socket.id, descripcion });
      const respuesta = siguiente(bea.socket, 'rtc:senal');
      await emitir(ana.socket, 'rtc:senal', { salaId: sala, para: bea.socket.id, descripcion: { type: 'answer', sdp: 'x' } });
      expect((await respuesta).descripcion.type).toBe('answer');
      const candidato = siguiente(ana.socket, 'rtc:senal');
      await emitir(bea.socket, 'rtc:senal', { salaId: sala, para: ana.socket.id, candidato: { candidate: 'c' } });
      expect(await candidato).toEqual({ salaId: sala, de: bea.socket.id, candidato: { candidate: 'c' } });
      await pausa();
      expect(ajeno).toBe(false);
    });

    it('rechaza señales sin rtc:unirse, a un destino ajeno o con payload inválido', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      const candidato = { candidate: 'c' };
      expect((await emitir(ana.socket, 'rtc:senal', { salaId: sala, para: bea.socket.id, candidato })).error.code).toBe('FORBIDDEN');
      await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      // cai está en la sala pero no en la llamada
      expect((await emitir(ana.socket, 'rtc:senal', { salaId: sala, para: cai.socket.id, candidato })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'para' });
      expect((await emitir(ana.socket, 'rtc:senal', { salaId: sala, para: 'nadie', candidato })).error.code).toBe('VALIDATION_ERROR');
      for (const extra of [{}, { candidato, descripcion: candidato }, { candidato: 'x' }, { descripcion: null }]) {
        expect((await emitir(ana.socket, 'rtc:senal', { salaId: sala, para: bea.socket.id, ...extra })).error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('avisa rtc:par-salio al desconectarse, al sala:salir y al eliminar la sala', async () => {
      const { sala, todos: [ana, bea, cai] } = await llamada(3);
      for (const u of [ana, bea, cai]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      const vistoPorAna: string[] = [];
      ana.socket.on('rtc:par-salio', (p) => vistoPorAna.push(p.socketId));
      const idBea = bea.socket.id;
      const idCai = cai.socket.id;

      const aviso = siguiente(ana.socket, 'rtc:par-salio');
      await emitir(bea.socket, 'sala:salir', { id: sala });
      expect(await aviso).toEqual({ salaId: sala, socketId: idBea, nombre: bea.nombre });
      expect((await emitir(bea.socket, 'rtc:senal', { salaId: sala, para: ana.socket.id, candidato: {} })).error.code).toBe('FORBIDDEN');

      const aviso2 = siguiente(ana.socket, 'rtc:par-salio');
      cai.socket.close();
      expect((await aviso2).socketId).toBe(idCai);
      expect(vistoPorAna).toEqual([idBea, idCai]);

      const eliminada = siguiente(bea.socket, 'sala:eliminada');
      await emitir(bea.socket, 'sala:unirse', { id: sala });
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      const eliminadaAna = siguiente(ana.socket, 'sala:eliminada');
      const salioAna = siguiente(bea.socket, 'rtc:par-salio');
      await request(app).delete(`/api/salas/${sala}`).set(bearer(ana.idToken)).expect(204);
      await Promise.all([eliminada, eliminadaAna]);
      expect((await salioAna).socketId).toBe(ana.socket.id);
      expect((await emitir(bea.socket, 'rtc:senal', { salaId: sala, para: ana.socket.id, candidato: {} })).error.code).toBe('FORBIDDEN');
    });
    it('rtc:salir deja la llamada pero conserva el chat; sala:salir también saca de la llamada', async () => {
      const { sala, todos: [ana, bea] } = await llamada(2);
      for (const u of [ana, bea]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      expect((await emitir(bea.socket, 'rtc:salir', { salaId: '../x' })).error).toMatchObject({ code: 'VALIDATION_ERROR', campo: 'salaId' });
      const aviso = siguiente(ana.socket, 'rtc:par-salio');
      expect(await emitir(bea.socket, 'rtc:salir', { salaId: sala })).toEqual({ ok: true });
      expect(await aviso).toEqual({ salaId: sala, socketId: bea.socket.id, nombre: bea.nombre });
      const senal = { salaId: sala, candidato: { candidate: 'c' } };
      expect((await emitir(bea.socket, 'rtc:senal', { ...senal, para: ana.socket.id })).error.code).toBe('FORBIDDEN');
      expect((await emitir(ana.socket, 'rtc:senal', { ...senal, para: bea.socket.id })).error.code).toBe('VALIDATION_ERROR');
      expect((await emitir(bea.socket, 'mensaje:enviar', { salaId: sala, texto: 'sigo aquí' })).mensaje.texto).toBe('sigo aquí');
      // vuelve a entrar como solo-recepción (sin medios) y recibe señales
      await emitir(bea.socket, 'rtc:unirse', { salaId: sala });
      const recibida = siguiente(bea.socket, 'rtc:senal');
      await emitir(ana.socket, 'rtc:senal', { ...senal, para: bea.socket.id });
      expect((await recibida).de).toBe(ana.socket.id);
      const salio = siguiente(ana.socket, 'rtc:par-salio');
      await emitir(bea.socket, 'sala:salir', { id: sala });
      expect((await salio).socketId).toBe(bea.socket.id);
    });

    it('avisa rtc:par-salio al eliminar la cuenta (desconectarUsuario)', async () => {
      const { sala, todos: [ana, bea] } = await llamada(2);
      for (const u of [ana, bea]) await emitir(u.socket, 'rtc:unirse', { salaId: sala });
      const aviso = siguiente(ana.socket, 'rtc:par-salio');
      const id = bea.socket.id;
      desconectarUsuario(bea.uid);
      expect(await aviso).toEqual({ salaId: sala, socketId: id, nombre: bea.nombre });
    });
  });
});
