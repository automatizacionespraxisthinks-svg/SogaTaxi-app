import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { loadEnv } from '../config/env';

export const REDIS = Symbol('REDIS');

/**
 * Redis 7 existente, con usuario ACL propio y todas las claves bajo el
 * prefijo `tax:` (ADR-05): un fallo de seguridad en otro sistema del VPS no
 * alcanza estos datos.
 *
 * Guarda tres cosas: la última posición de cada conductor (GEO), las colas de
 * BullMQ y las claves de limitación de tasa.
 */
@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      useFactory: () => {
        const env = loadEnv();
        return new Redis(env.REDIS_URL, {
          keyPrefix: env.REDIS_PREFIX,
          ...FALLAR_PRONTO,
          enableReadyCheck: true,
          lazyConnect: false,
        });
      },
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * Con Redis caído, un comando falla en un par de segundos en vez de esperar a
 * que vuelva (24/12/2026): esperando, ninguna petición contestaba, ni las que
 * solo usan la base. Los trabajadores de BullMQ no llevan esto: ellos sí se
 * quedan esperando el siguiente trabajo.
 */
export const FALLAR_PRONTO = { maxRetriesPerRequest: 1, commandTimeout: 2_000 } as const;

/** La conexión con la que se encolan trabajos: también falla pronto. */
export const conexionDeCola = () => ({ url: loadEnv().REDIS_URL, maxRetriesPerRequest: 1, commandTimeout: 5_000 });

/** La de quien los atiende: espera a Redis lo que haga falta. */
export const conexionDeTrabajador = () => ({ url: loadEnv().REDIS_URL });

/**
 * Hace algo al arrancar y otra vez cada vez que vuelve la conexión con Redis
 * (24/12/2026). Lo que vive solo en Redis —los trabajos periódicos, en qué
 * cola está cada conductor— se perdía si Redis se reiniciaba sin sus datos, y
 * no volvía hasta reiniciar la API. `tarea` tiene que poder repetirse.
 */
export async function alTenerRedis(redis: Redis, logger: Logger, que: string, tarea: () => Promise<unknown>): Promise<void> {
  let enCurso: Promise<void> | null = null;
  const intentar = async () => {
    for (let intento = 1; intento <= 10; intento += 1) {
      try {
        await tarea();
        return;
      } catch (error) {
        logger.warn({ err: error, intento }, `No se pudo dejar listo: ${que}`);
        if (redis.status === 'end') return;
        await new Promise((listo) => setTimeout(listo, Math.min(intento * 2_000, 15_000)).unref());
      }
    }
  };
  const hacer = () => (enCurso ??= intentar().finally(() => (enCurso = null)));
  redis.on('ready', () => void hacer());
  // Con Redis arriba se espera a que quede listo; caído, la API arranca igual y lo hace cuando vuelva.
  if (redis.status === 'ready') await hacer();
}

/** Claves de Redis en un solo sitio, para no escribirlas sueltas por ahí. */
export const redisKeys = {
  /** Conjunto GEO con la última posición de cada conductor en turno. */
  driverPositions: 'geo:drivers',
  /** Hash con la antigüedad y el estado de cada posición. */
  driverMeta: (driverId: string) => `driver:${driverId}:meta`,
  /** Limitación de tasa por sujeto. */
  rateLimit: (subject: string, window: number) => `rl:${subject}:${window}`,
  /**
   * Cerrojo corto mientras una carrera pasa de una oleada a la siguiente
   * (ver `DispatchService.escalate`).
   */
  escalada: (rideId: string) => `dispatch:${rideId}:escalando`,
  /**
   * En qué cola está cada conductor enturnado: un hash `conductor → cola|fuera`
   * (etapa 2). Es solo memoria de lo que dice la tabla `turnos`, para no
   * consultarla con cada ubicación que llega.
   */
  turnos: 'turnos:de',
  /** El conductor ya tiene una oferta: de qué carrera (una sola oferta por taxi). */
  ofertaDe: (driverId: string) => `turnos:oferta:${driverId}`,
  /** Ya se avisó a la oficina de que esta reserva sigue sin taxi (03/12/2026). */
  reservaAvisada: (rideId: string) => `reserva:${rideId}:avisada`,
  /**
   * Dirección ya resuelta. En un pueblo las mismas direcciones se repiten
   * mucho, y cada consulta al geocodificador se paga y se espera.
   *
   * `q2` desde que el filtro de resultados se endureció (3/11/2026): las
   * respuestas guardadas con el filtro viejo pueden ser puntos equivocados,
   * y con la clave nueva se vuelven a preguntar en vez de reutilizarse.
   */
  // q3 (30/11/2026): la lectura nueva de direcciones; lo guardado con q2
  // puede traer puntos de otra cuadra (ver `diferenciaConLaPedida`).
  geocode: (consulta: string) => `geo:q3:${consulta}`,
  /** Cuentas de la aplicación del cliente: topes por hora o por día de cada celular. */
  clienteTope: (que: string, id: string) => `cliente:${que}:${id}`,
  /** Los viajes de mentira del celular de muestra, y cada uno por su id para el enlace compartido (27/12/2026). */
  clienteMuestra: (clienteAppId: string) => `cliente:muestra:${clienteAppId}`,
  clienteMuestraViaje: (rideId: string) => `cliente:muestra-viaje:${rideId}`,
  /** Ya se le avisó al cliente de esta etapa de su viaje (15/12/2026). */
  clienteAvisado: (rideId: string, que: string) => `cliente:aviso:${rideId}:${que}`,
  /** Cuántas veces se le ha preguntado a un cliente por una recogida que no se pudo ubicar. */
  preguntasDeUbicacion: (telefono: string) => `ride:preguntas-ubicacion:${telefono}`,
  /** La respuesta del asistente en la que ya se le está preguntando (unos segundos). */
  rondaDePreguntas: (telefono: string) => `ride:preguntas-ubicacion:${telefono}:ronda`,
  /** El uso de Google de un día en Paipa (YYYY-MM-DD): un hash de contadores. */
  geocodeUso: (dia: string) => `geo:uso:${dia}`,
} as const;
