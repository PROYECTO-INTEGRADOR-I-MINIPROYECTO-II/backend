import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app';
import { crearCuenta, hayEmulador, limpiar } from './emulador';

const VARS = ['STUN_URLS', 'TURN_URLS', 'TURN_USERNAME', 'TURN_CREDENTIAL'];

describe.skipIf(!hayEmulador)('GET /api/rtc/ice-servers (emuladores)', () => {
  beforeEach(limpiar);
  afterEach(() => VARS.forEach((v) => delete process.env[v]));

  it('exige sesión', async () => {
    await request(app).get('/api/rtc/ice-servers').expect(401);
  });

  it('devuelve solo STUN por defecto', async () => {
    const { idToken } = await crearCuenta('ana@x.com');
    const res = await request(app).get('/api/rtc/ice-servers').set('Authorization', `Bearer ${idToken}`).expect(200);
    expect(res.body).toEqual({ iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
  });

  it('agrega TURN solo con las tres variables', async () => {
    const { idToken } = await crearCuenta('ana@x.com');
    const pedir = async () => (await request(app).get('/api/rtc/ice-servers').set('Authorization', `Bearer ${idToken}`).expect(200)).body;
    process.env.STUN_URLS = 'stun:a:1, stun:b:2';
    process.env.TURN_URLS = 'turn:t:3478';
    process.env.TURN_USERNAME = 'u';
    expect((await pedir()).iceServers).toHaveLength(1);
    process.env.TURN_CREDENTIAL = 'c';
    expect(await pedir()).toEqual({
      iceServers: [{ urls: ['stun:a:1', 'stun:b:2'] }, { urls: ['turn:t:3478'], username: 'u', credential: 'c' }],
    });
  });
});
