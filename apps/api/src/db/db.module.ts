import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { loadEnv } from '../config/env';
import * as schema from './schema';

export const DB = Symbol('DB');
export const PG_POOL = Symbol('PG_POOL');

export type Database = NodePgDatabase<typeof schema>;

/**
 * Tipo de la transacción de Drizzle.
 *
 * Todo lo que deba confirmarse junto —cambio de estado y evento del outbox,
 * sobre todo— recibe un `Tx`, no la base: así la firma del método dice si
 * puede participar en una transacción ajena o si abre la suya.
 */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Que un corte de la base no tumbe la API (16/12/2026).
 *
 * Al reiniciarse PostgreSQL, cada conexión abierta emite `error`, y en Node
 * un `error` que nadie escucha cierra el proceso: la API entera se caía. Son
 * dos sitios: el pool, por las conexiones en reposo, y cada conexión, por las
 * que están prestadas a una transacción en ese momento. Basta con
 * escucharlos: el pool descarta la conexión rota y abre otra cuando la base
 * vuelve, y la consulta que iba en curso falla por su lado, como siempre.
 *
 * Y una red: drizzle pide la conexión y hace `begin` sin protegerlo, así que
 * si el corte cae justo ahí nadie la devuelve y el pool pierde un puesto para
 * siempre. Una conexión rota no le sirve a nadie: si al minuto sigue
 * prestada, se devuelve desde aquí.
 */
export function resistirCortes(pool: Pool, avisar: (error: Error) => void, esperaMs = 60_000): Pool {
  const devueltas = new WeakSet<PoolClient>();
  pool.on('error', avisar);
  pool.on('remove', (conexion) => devueltas.add(conexion));
  pool.on('connect', (conexion) => {
    // El fallo ya sale por la consulta en curso o por el pool: aquí no se repite.
    conexion.on('error', () => {
      setTimeout(() => {
        if (devueltas.has(conexion)) return;
        try {
          conexion.release(true);
        } catch {
          // La devolvieron justo ahora: no hay nada que hacer.
        }
      }, esperaMs).unref();
    });
  });
  return pool;
}

/**
 * Acceso a la base `tax`.
 *
 * Drizzle con SQL explícito donde hace falta control fino de transacciones y
 * bloqueos (ADR-04): la exclusividad de la carrera se juega en una sentencia
 * concreta, no en una abstracción.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () => {
        const env = loadEnv();
        const logger = new Logger('PostgreSQL');
        const pool = new Pool({
          connectionString: env.DATABASE_URL,
          max: env.DATABASE_POOL_MAX,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
          // El despacho no puede quedarse colgado esperando a la base.
          statement_timeout: 10_000,
          application_name: 'tax-api',
        });
        return resistirCortes(pool, (error) =>
          logger.error({ err: error.message }, 'Se cortó una conexión con la base; se abre otra cuando vuelva'),
        );
      },
    },
    {
      provide: DB,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => drizzle(pool, { schema, casing: 'snake_case' }),
    },
  ],
  exports: [DB, PG_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Cierra el pool al apagar, para que Dokploy no deje conexiones colgadas. */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

export { schema };
