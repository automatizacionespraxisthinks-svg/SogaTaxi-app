import 'reflect-metadata';
// Lee apps/api/.env en desarrollo. Va antes de AppModule porque loadEnv() se
// ejecuta al importar los módulos. No pisa variables ya definidas, así que en
// el VPS mandan las de Dokploy (y la imagen no lleva .env: .dockerignore).
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { Redis } from 'ioredis';
import { AppModule } from './app.module';
import { loadEnv } from './config/env';
import { AppError, ProblemFilter } from './common/problem';
import { POSICIONES_POR_MINUTO, claveDeLimite, esAcceso, esPosicion, rutaDeLimite } from './common/limite';
import { exigeOrigen, origenPermitido } from './common/origen';
import { SESSION_COOKIE } from './modules/identity/guards';
import { IdentityService } from './modules/identity/identity.service';

async function bootstrap(): Promise<void> {
  const env = loadEnv();

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      trustProxy: env.TRUST_PROXY,
      // Límite de tamaño de cuerpo: una foto del lugar va por otro endpoint
      // con su propio límite de 5 MB (§8.2).
      bodyLimit: 1024 * 1024,
    }),
    { bufferLogs: true },
  );

  app.useLogger(app.get(Logger));
  app.useGlobalFilters(new ProblemFilter());

  await app.register(cookie, { secret: env.SESSION_SECRET });

  await app.register(helmet, {
    // CSP estricta sin unsafe-inline (§8.2). La API sirve también el panel y
    // la PWA, que se compilan sin estilos ni scripts en línea.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", ...env.PUBLIC_ORIGINS, 'wss:'],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    hsts: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });

  /**
   * Limitación de tasa en Redis, no en memoria: el contador debe sobrevivir a
   * un reinicio y, el día que haya una segunda réplica, ser compartido (§8.2).
   */
  const identidad = app.get(IdentityService);
  await app.register(rateLimit, {
    global: true,
    /*
     * Los accesos tienen su propio tope, mucho más bajo y siempre por IP: es
     * donde se prueban PIN y contraseñas (17/11/2026).
     */
    // Con la ruta resuelta, no con la `url` cruda: ver `rutaDeLimite`.
    max: (request) => {
      const ruta = rutaDeLimite(request);
      return esAcceso(ruta) ? 20 : esPosicion(ruta) ? POSICIONES_POR_MINUTO : 240;
    },
    timeWindow: '1 minute',
    redis: new Redis(env.REDIS_URL, { keyPrefix: 'tax:rl:', maxRetriesPerRequest: 1, commandTimeout: 1_000 }),
    // Con Redis caído se atiende sin contar (24/12/2026): la base sigue
    // frenando por su lado las claves y los PIN equivocados.
    skipOnError: true,
    // La sonda de vida no depende de nada más que del proceso.
    allowList: (request) => rutaDeLimite(request) === '/health',
    // Por conductor, por clave de API o por IP: ver `claveDeLimite`.
    // Un token o una cookie solo cuentan aparte si son de verdad (03/12/2026):
    // inventados, la petición cae en el cubo de su IP. Ver `credencialVigente`.
    keyGenerator: async (request) => {
      const url = rutaDeLimite(request);
      let authorization = request.headers.authorization;
      let cookie = request.headers.cookie;
      if (!esAcceso(url)) {
        const token = /^Bearer (\S{20,})$/.exec(authorization ?? '')?.[1];
        if (token && !(await identidad.credencialVigente('token', token).catch(() => false))) authorization = undefined;
        const sesion = /(?:^|;\s*)tax_session=([^;\s]{20,})/.exec(cookie ?? '')?.[1];
        if (sesion && !(await identidad.credencialVigente('sesion', sesion).catch(() => false))) cookie = undefined;
      }
      // La clave de API cuenta por su prefijo, y solo si existe: con una
      // inventada se cuenta por IP. Con la IP dentro (24/12/2026): el prefijo se
      // ve en el panel, y con él solo cualquiera le gastaba el cupo a n8n.
      const prefijo = /^tax_([0-9a-f]{8})_/.exec((request.headers['x-api-key'] as string | undefined) ?? '')?.[1];
      const apiKey =
        prefijo && (await identidad.credencialVigente('clave', prefijo).catch(() => false)) ? `tax_${prefijo}|${request.ip}` : undefined;
      return claveDeLimite({
        url,
        ip: request.ip,
        apiKey,
        authorization,
        cookie,
      });
    },
    /*
     * Un 429 de verdad, con el formato de los demás errores (17/11/2026). Lo
     * que lanzaba el plugin no lo reconocía el filtro de errores y salía como
     * un 500: el límite frenaba, pero quien llamaba creía que la API falló.
     */
    // De tú en la app del conductor y de usted en el panel (03/12/2026).
    errorResponseBuilder: (request, contexto) => {
      const segundos = Math.ceil(contexto.ttl / 1000);
      return new AppError(
        'RATE_LIMITED',
        (rutaDeLimite(request).startsWith('/v1/driver') || esAccesoDeConductor(rutaDeLimite(request)))
          ? `Demasiadas peticiones. Espera ${segundos} s y vuelve a intentarlo.`
          : `Demasiadas peticiones. Espere ${segundos} s y vuelva a intentarlo.`,
      );
    },
  });

  app.enableCors({
    origin: env.PUBLIC_ORIGINS,
    credentials: true,
    // Explícitos: @fastify/cors solo admite GET, HEAD y POST por defecto, y el
    // panel y la PWA viven en otro dominio. Sin esto, activar o desactivar un
    // conductor (PATCH) o quitar una línea (DELETE) fallaban en el navegador
    // con «Failed to fetch» antes de llegar a la API.
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['content-type', 'authorization', 'x-api-key', 'idempotency-key'],
    // El permiso previo del navegador vale diez minutos (24/12/2026): con los
    // cinco segundos de fábrica, cada consulta repetida costaba dos viajes.
    maxAge: 600,
  });

  // Dokploy manda SIGTERM: hay que cerrar colas, socket y pool antes de irse.
  app.enableShutdownHooks();

  // El adaptador de Nest registra su propio parser de JSON durante `init`,
  // así que hay que sustituirlo después: varios comandos del conductor
  // (cerrar turno, aceptar, rechazar) no llevan cuerpo, y el parser por
  // defecto responde 400 a un `content-type: application/json` vacío.
  await app.init();
  const fastify = app.getHttpAdapter().getInstance();

  // Un cambio hecho con la sesión del panel solo se acepta desde sus páginas:
  // ver `common/origen.ts`.
  fastify.addHook('onRequest', async (request, reply) => {
    if (!exigeOrigen(request.method, request.headers.cookie, SESSION_COOKIE)) return;
    if (origenPermitido(request.headers.origin, env.PUBLIC_ORIGINS)) return;
    const problem = new AppError('FORBIDDEN', 'La petición no viene de una página de SOGATAXI.').toProblem(request.url);
    return reply.status(problem.status).header('content-type', 'application/problem+json').send(problem);
  });
  fastify.removeContentTypeParser('application/json');
  // La foto del lugar llega como archivo: el cuerpo es la imagen tal cual.
  // Con su propio límite, el de 5 MB del §8.2, y el resto sigue en 1 MB.
  fastify.addContentTypeParser(
    /^image\/(jpeg|png|webp)$/,
    { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 },
    (_request, body, done) => done(null, body),
  );
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: 1024 * 1024 },
    (_request, body: string | Buffer, done) => {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      if (text.trim() === '') return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch {
        // Un cuerpo dañado es un 400 de quien lo mandó, no un fallo de la API (27/12/2026).
        done(new AppError('VALIDATION_FAILED', 'Los datos llegaron dañados. Vuelva a intentarlo.'));
      }
    },
  );

  await app.listen({ port: env.PORT, host: '0.0.0.0' });
}

void bootstrap();

function esAccesoDeConductor(ruta: string): boolean {
  return ruta.split('?')[0] === '/v1/auth/driver';
}
