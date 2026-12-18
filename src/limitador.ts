import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from './errors';

/** Cuántas veces se permite algo dentro de una ventana de tiempo. */
export interface Regla {
  max: number;
  ventanaMs: number;
}

export interface Consumo {
  permitido: boolean;
  /** Cuántas quedan en la ventana actual. */
  restante: number;
  /** Segundos hasta que la ventana se reinicia (mínimo 1). */
  reinicioSeg: number;
}

// Ventana fija por clave, en memoria. Basta para una sola instancia (nuestro caso en Render); con varias instancias cada una cuenta aparte.
export class Limitador {
  private cubos = new Map<string, { n: number; hasta: number }>();

  constructor(
    readonly regla: Regla,
    private ahora: () => number = Date.now,
  ) {}

  consumir(clave: string): Consumo {
    const t = this.ahora();
    if (this.cubos.size > 5000) this.barrer(t);
    let cubo = this.cubos.get(clave);
    if (!cubo || cubo.hasta <= t) {
      cubo = { n: 0, hasta: t + this.regla.ventanaMs };
      this.cubos.set(clave, cubo);
    }
    const reinicioSeg = Math.max(1, Math.ceil((cubo.hasta - t) / 1000));
    if (cubo.n >= this.regla.max) return { permitido: false, restante: 0, reinicioSeg };
    cubo.n++;
    return { permitido: true, restante: this.regla.max - cubo.n, reinicioSeg };
  }

  private barrer(t: number) {
    for (const [clave, cubo] of this.cubos) if (cubo.hasta <= t) this.cubos.delete(clave);
  }
}

/**
 * IP de quien hizo la petición. Detrás de `saltos` proxies de confianza (Render), la IP real es la que ese proxy anotó en X-Forwarded-For,
 * contando desde el final: lo que el cliente escriba antes no cuenta, así que no se puede falsear. Sin proxy (`saltos` 0) se ignora la cabecera.
 * Render va detrás de Cloudflare, que siempre escribe la IP de la visita en `CF-Connecting-IP` (una sola IP, sin listas): con `cloudflare`
 * se usa esa primero, porque en X-Forwarded-For lo que queda al final puede ser una IP de Cloudflare y no la de la persona.
 */
export function ipCliente(cabeceras: IncomingHttpHeaders, direccion: string | undefined, saltos: number, cloudflare = false): string {
  if (saltos > 0) {
    if (cloudflare) {
      const cf = cabeceras['cf-connecting-ip'];
      const ip = (Array.isArray(cf) ? cf[0] : cf)?.trim();
      if (ip && isIP(ip)) return ip;
    }
    const crudo = cabeceras['x-forwarded-for'];
    const lista = (Array.isArray(crudo) ? crudo.join(',') : (crudo ?? '')).split(',').map((s) => s.trim()).filter(Boolean);
    const ip = lista[lista.length - saltos];
    if (ip) return ip;
  }
  return direccion ?? 'desconocida';
}

/** ¿Se confía en `CF-Connecting-IP`? `CONFIAR_CLOUDFLARE=1|0`; por defecto sí en Render (siempre pasa por Cloudflare) y no en local, donde cualquiera podría escribirla. */
export const confiarCloudflare = () => {
  const v = process.env.CONFIAR_CLOUDFLARE;
  return v === undefined ? Boolean(process.env.RENDER) : v === '1' || v === 'true';
};

/** Un entero positivo de una variable de entorno, o `porDefecto` si falta o no es válido. Permite subir o bajar un límite sin redesplegar. */
export const enteroDeEntorno = (nombre: string, porDefecto: number): number => {
  const n = Number(process.env[nombre]);
  return Number.isInteger(n) && n > 0 ? n : porDefecto;
};

/** Cuántos proxies de confianza hay delante: `PROXIES_CONFIABLES`, o 1 en Render (que lo define como `RENDER`) y 0 en local. */
export const saltosDeProxy = () => {
  const n = Number(process.env.PROXIES_CONFIABLES ?? (process.env.RENDER ? 1 : 0));
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

export const mensajeLimite = (segundos: number) => `Demasiadas peticiones. Espera ${segundos} s e inténtalo de nuevo.`;

/** Limita por IP. Al pasarse responde 429 `RATE_LIMITED` con `Retry-After`; siempre informa `RateLimit-*`. */
export function limitarPorIp(regla: Regla, saltos: number, omitir: (req: Request) => boolean = () => false): RequestHandler {
  const limitador = new Limitador(regla);
  return (req: Request, res: Response, next: NextFunction) => {
    if (omitir(req)) return next();
    const r = limitador.consumir(ipCliente(req.headers, req.socket.remoteAddress, saltos, confiarCloudflare()));
    res.setHeader('RateLimit-Limit', String(regla.max));
    res.setHeader('RateLimit-Remaining', String(r.restante));
    res.setHeader('RateLimit-Reset', String(r.reinicioSeg));
    if (r.permitido) return next();
    res.setHeader('Retry-After', String(r.reinicioSeg));
    next(new AppError(429, 'RATE_LIMITED', mensajeLimite(r.reinicioSeg)));
  };
}
