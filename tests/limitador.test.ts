import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { crearApp } from '../src/app';
import { confiarCloudflare, enteroDeEntorno, ipCliente, Limitador } from '../src/limitador';

describe('Limitador', () => {
  it('permite hasta el máximo por clave y bloquea el resto hasta que acaba la ventana', () => {
    let t = 1000;
    const l = new Limitador({ max: 2, ventanaMs: 10_000 }, () => t);
    expect(l.consumir('a')).toMatchObject({ permitido: true, restante: 1 });
    expect(l.consumir('a')).toMatchObject({ permitido: true, restante: 0 });
    expect(l.consumir('a')).toMatchObject({ permitido: false, restante: 0, reinicioSeg: 10 });
    expect(l.consumir('b').permitido).toBe(true); // otra clave no se ve afectada
    t += 4000;
    expect(l.consumir('a')).toMatchObject({ permitido: false, reinicioSeg: 6 });
    t += 6000;
    expect(l.consumir('a')).toMatchObject({ permitido: true, restante: 1 });
  });

  it('libera la memoria de las claves vencidas', () => {
    let t = 0;
    const l = new Limitador({ max: 1, ventanaMs: 1000 }, () => t);
    for (let i = 0; i < 5001; i++) l.consumir(`k${i}`);
    t = 5000;
    l.consumir('nueva');
    expect((l as unknown as { cubos: Map<string, unknown> }).cubos.size).toBe(1);
  });
});

describe('ipCliente', () => {
  it('sin proxy de confianza ignora X-Forwarded-For (no se puede falsear)', () => {
    expect(ipCliente({ 'x-forwarded-for': '1.1.1.1' }, '9.9.9.9', 0)).toBe('9.9.9.9');
  });
  it('con un proxy toma lo que ese proxy anotó, al final, no lo que escribió el cliente', () => {
    expect(ipCliente({ 'x-forwarded-for': '6.6.6.6, 2.2.2.2' }, '10.0.0.1', 1)).toBe('2.2.2.2');
  });
  it('con dos proxies toma la penúltima entrada', () => {
    expect(ipCliente({ 'x-forwarded-for': '2.2.2.2, 3.3.3.3' }, '10.0.0.1', 2)).toBe('2.2.2.2');
  });
  it('con Cloudflare usa CF-Connecting-IP antes que X-Forwarded-For (que puede terminar en una IP de Cloudflare)', () => {
    expect(ipCliente({ 'cf-connecting-ip': '8.8.4.4', 'x-forwarded-for': '8.8.4.4, 172.70.1.1' }, '10.0.0.1', 1, true)).toBe('8.8.4.4');
    expect(ipCliente({ 'cf-connecting-ip': '2001:db8::1', 'x-forwarded-for': '1.1.1.1' }, '10.0.0.1', 1, true)).toBe('2001:db8::1');
  });
  it('ignora CF-Connecting-IP si no se confía en Cloudflare, no es una IP o no hay proxy', () => {
    expect(ipCliente({ 'cf-connecting-ip': '6.6.6.6', 'x-forwarded-for': '2.2.2.2' }, '10.0.0.1', 1, false)).toBe('2.2.2.2');
    expect(ipCliente({ 'cf-connecting-ip': 'no-es-ip', 'x-forwarded-for': '2.2.2.2' }, '10.0.0.1', 1, true)).toBe('2.2.2.2');
    expect(ipCliente({ 'cf-connecting-ip': '6.6.6.6' }, '9.9.9.9', 0, true)).toBe('9.9.9.9');
  });
  it('si falta la cabecera usa la dirección de la conexión', () => {
    expect(ipCliente({}, '9.9.9.9', 1)).toBe('9.9.9.9');
    expect(ipCliente({}, undefined, 0)).toBe('desconocida');
  });
});

describe('límite de peticiones HTTP', () => {
  const pequenos = {
    general: { max: 3, ventanaMs: 60_000 },
    registro: { max: 2, ventanaMs: 60_000 },
    username: { max: 2, ventanaMs: 60_000 },
  };

  it('pasado el máximo responde 429 RATE_LIMITED con Retry-After y las cabeceras RateLimit', async () => {
    const app = crearApp(pequenos);
    for (let i = 0; i < 3; i++) {
      const r = await request(app).get('/api/nada').expect(401);
      expect(r.headers['ratelimit-limit']).toBe('3');
      expect(r.headers['ratelimit-remaining']).toBe(String(2 - i));
    }
    const r = await request(app).get('/api/nada').expect(429);
    expect(r.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(r.body.error.message).toMatch(/Espera \d+ s/);
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('la ruta de salud no cuenta ni se bloquea', async () => {
    const app = crearApp({ ...pequenos, general: { max: 1, ventanaMs: 60_000 } });
    for (let i = 0; i < 5; i++) await request(app).get('/api/health').expect((r) => expect(r.status).not.toBe(429));
    await request(app).get('/api/nada').expect(401);
    await request(app).get('/api/nada').expect(429);
  });

  it('crear cuenta tiene un límite más estricto que el general', async () => {
    const app = crearApp({ ...pequenos, general: { max: 100, ventanaMs: 60_000 } });
    for (let i = 0; i < 2; i++) await request(app).post('/api/auth/registro').send({}).expect((r) => expect(r.status).not.toBe(429));
    const r = await request(app).post('/api/auth/registro').send({}).expect(429);
    expect(r.body.error.code).toBe('RATE_LIMITED');
    await request(app).get('/api/nada').expect(401); // lo demás sigue disponible
  });

  it('la consulta de username tiene su propio límite', async () => {
    const app = crearApp({ ...pequenos, general: { max: 100, ventanaMs: 60_000 } });
    for (let i = 0; i < 2; i++) await request(app).get('/api/usernames/ab/disponible').expect((r) => expect(r.status).not.toBe(429));
    await request(app).get('/api/usernames/ab/disponible').expect(429);
  });

  it('el límite es por IP: con proxy de confianza, dos clientes distintos no se afectan', async () => {
    process.env.PROXIES_CONFIABLES = '1';
    try {
      const app = crearApp({ ...pequenos, general: { max: 1, ventanaMs: 60_000 } });
      await request(app).get('/api/nada').set('X-Forwarded-For', '1.1.1.1').expect(401);
      await request(app).get('/api/nada').set('X-Forwarded-For', '1.1.1.1').expect(429);
      await request(app).get('/api/nada').set('X-Forwarded-For', '2.2.2.2').expect(401);
    } finally {
      delete process.env.PROXIES_CONFIABLES;
    }
  });
});

describe('configuración por entorno', () => {
  it('enteroDeEntorno acepta enteros positivos y si no, usa el valor por defecto', () => {
    process.env.LIMITE_PRUEBA = '500';
    expect(enteroDeEntorno('LIMITE_PRUEBA', 10)).toBe(500);
    for (const malo of ['0', '-3', '2.5', 'abc', '']) {
      process.env.LIMITE_PRUEBA = malo;
      expect(enteroDeEntorno('LIMITE_PRUEBA', 10)).toBe(10);
    }
    delete process.env.LIMITE_PRUEBA;
    expect(enteroDeEntorno('LIMITE_PRUEBA', 10)).toBe(10);
  });

  it('confiarCloudflare: por defecto solo en Render, y CONFIAR_CLOUDFLARE manda', () => {
    const antes = { r: process.env.RENDER, c: process.env.CONFIAR_CLOUDFLARE };
    delete process.env.RENDER;
    delete process.env.CONFIAR_CLOUDFLARE;
    expect(confiarCloudflare()).toBe(false);
    process.env.RENDER = 'true';
    expect(confiarCloudflare()).toBe(true);
    process.env.CONFIAR_CLOUDFLARE = '0';
    expect(confiarCloudflare()).toBe(false);
    process.env.RENDER = '';
    process.env.CONFIAR_CLOUDFLARE = '1';
    expect(confiarCloudflare()).toBe(true);
    for (const [k, v] of [['RENDER', antes.r], ['CONFIAR_CLOUDFLARE', antes.c]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});
