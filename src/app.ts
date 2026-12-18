import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { AppError } from './errors';
import { enteroDeEntorno, limitarPorIp, saltosDeProxy, type Regla } from './limitador';
import openapi from './openapi.json';
import authRoutes from './routes/auth.routes';
import baseRoutes from './routes/base.routes';
import rtcRoutes from './routes/rtc.routes';
import roomsRoutes from './routes/rooms.routes';
import usersRoutes from './routes/users.routes';

/** Límites por IP y por minuto/ventana. Se pueden cambiar al crear la app (las pruebas usan valores pequeños). */
export interface LimitesHttp {
  /** Todas las rutas de /api salvo la de salud (que consultan el despliegue y el ping). */
  general: Regla;
  /** Crear cuenta: lo más abusable, porque cada intento crea una cuenta real. */
  registro: Regla;
  /** Saber si un username está libre se puede usar para listar usuarios. */
  username: Regla;
}
// Por IP. Se pueden cambiar con variables de entorno (LIMITE_GENERAL_POR_MIN, LIMITE_REGISTRO_POR_15MIN, LIMITE_USERNAME_POR_MIN) sin tocar el código:
// en una red compartida (la universidad, una demo) varias personas salen con la misma IP y comparten el contador.
export const LIMITES_HTTP: LimitesHttp = {
  general: { max: enteroDeEntorno('LIMITE_GENERAL_POR_MIN', 1000), ventanaMs: 60_000 },
  registro: { max: enteroDeEntorno('LIMITE_REGISTRO_POR_15MIN', 30), ventanaMs: 15 * 60_000 },
  username: { max: enteroDeEntorno('LIMITE_USERNAME_POR_MIN', 120), ventanaMs: 60_000 },
};

export function crearApp(limites: LimitesHttp = LIMITES_HTTP) {
  const app = express();
  const saltos = saltosDeProxy();

  // Sin CORS_ORIGIN no se permite ningún origen externo (no se abre a '*').
  app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',').map((s) => s.trim()) ?? false }));
  app.use(express.json({ limit: '200kb' }));
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use('/api', limitarPorIp(limites.general, saltos, (req) => req.path === '/health'));
  app.use('/api/auth/registro', limitarPorIp(limites.registro, saltos));
  app.use('/api/usernames', limitarPorIp(limites.username, saltos));
  app.use('/api', baseRoutes);
  app.use('/api', authRoutes);
  app.use('/api', usersRoutes);
  app.use('/api', roomsRoutes);
  app.use('/api', rtcRoutes);

  app.use((_req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Ruta no encontrada.'));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, campo: err.campo } });
      return;
    }
    const type = (err as { type?: string }).type;
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'El cuerpo no es un JSON válido.' } });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'El cuerpo es demasiado grande.' } });
      return;
    }
    const status = (err as { status?: number }).status;
    if (type && status && status >= 400 && status < 500) {
      res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'La petición no es válida.' } });
      return;
    }
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Ocurrió un error inesperado' } });
  });

  return app;
}

export default crearApp();
