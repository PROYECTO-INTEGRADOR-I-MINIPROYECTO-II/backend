import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as cliente, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app';
import { LIMITES_TIEMPO_REAL } from '../src/realtime';
import { crearServidorTiempoReal } from '../src/tiempo-real';
import { crearCuenta, hayEmulador, limpiar } from './emulador';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const ventana = 60_000;

describe.skipIf(!hayEmulador)('límite de eventos en tiempo real (emuladores)', () => {
  const server = crearServidorTiempoReal({
    eventos: {
      ...LIMITES_TIEMPO_REAL.eventos,
      'mensaje:enviar': { max: 3, ventanaMs: ventana, por: 'persona' },
      'rtc:medios': { max: 2, ventanaMs: ventana, por: 'conexion' },
    },
    conexiones: { max: 100, ventanaMs: ventana },
  });
  let url = '';
  const abiertos: Socket[] = [];

  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, ok));
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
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
  const emitir = (s: Socket, evento: string, payload: unknown) => s.emitWithAck(evento, payload);

  async function usuario(correo: string, username: string) {
    const { idToken } = await crearCuenta(correo);
    await request(app).put('/api/usuarios/yo/username').set(bearer(idToken)).send({ username }).expect(200);
    return { idToken, socket: await conectado(conectar(idToken)) };
  }

  it('pasado el máximo de mensajes responde RATE_LIMITED, no los guarda y el chat sigue funcionando para los demás', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const bea = await usuario('bea@x.com', 'bea');
    const sala = (await request(app).post('/api/salas').set(bearer(ana.idToken)).send({ nombre: 'Estudio' }).expect(201)).body.id as string;
    for (const u of [ana, bea]) await emitir(u.socket, 'sala:unirse', { id: sala });
    for (let i = 0; i < 3; i++) expect((await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: `hola ${i}` })).mensaje).toBeTruthy();
    const bloqueado = await emitir(ana.socket, 'mensaje:enviar', { salaId: sala, texto: 'spam' });
    expect(bloqueado.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(bloqueado.error.message).toMatch(/Espera \d+ s/);
    expect((await emitir(bea.socket, 'mensaje:enviar', { salaId: sala, texto: 'yo sí puedo' })).mensaje).toBeTruthy();
    const historial = (await request(app).get(`/api/salas/${sala}/mensajes`).set(bearer(bea.idToken)).expect(200)).body;
    expect(JSON.stringify(historial)).not.toContain('spam');
  });

  it('el límite de un evento no afecta a los otros', async () => {
    const ana = await usuario('ana@x.com', 'ana');
    const sala = (await request(app).post('/api/salas').set(bearer(ana.idToken)).send({ nombre: 'Estudio' }).expect(201)).body.id as string;
    await emitir(ana.socket, 'sala:unirse', { id: sala });
    await emitir(ana.socket, 'rtc:unirse', { salaId: sala });
    expect(await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: false })).toEqual({ ok: true });
    expect(await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: true, video: true })).toEqual({ ok: true });
    expect((await emitir(ana.socket, 'rtc:medios', { salaId: sala, audio: false, video: true })).error.code).toBe('RATE_LIMITED');
    expect((await emitir(ana.socket, 'rtc:participantes', { salaId: sala })).participantes).toBeTruthy();
  });

  it('limita las conexiones nuevas por IP', async () => {
    const aparte = crearServidorTiempoReal({ eventos: LIMITES_TIEMPO_REAL.eventos, conexiones: { max: 3, ventanaMs: ventana } });
    await new Promise<void>((ok) => aparte.listen(0, ok));
    const direccion = `http://localhost:${(aparte.address() as AddressInfo).port}`;
    try {
      const { idToken } = await crearCuenta('ana@x.com');
      await request(app).put('/api/usuarios/yo/username').set(bearer(idToken)).send({ username: 'ana' }).expect(200);
      const nuevo = () => {
        const s = cliente(direccion, { auth: { token: idToken }, reconnection: false, forceNew: true });
        abiertos.push(s);
        return s;
      };
      for (let i = 0; i < 3; i++) await conectado(nuevo());
      const rechazo = await new Promise<{ data?: { code: string } }>((ok) => nuevo().on('connect_error', ok));
      expect(rechazo.data?.code).toBe('RATE_LIMITED');
    } finally {
      abiertos.splice(0).forEach((s) => s.close());
      aparte.closeAllConnections();
      await new Promise<void>((ok) => aparte.close(() => ok()));
    }
  });
});
