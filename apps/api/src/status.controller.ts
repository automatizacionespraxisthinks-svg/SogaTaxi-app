import { Controller, Get, Inject, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { DB, type Database } from './db/db.module';
import { REDIS } from './redis/redis.module';
import { SessionGuard } from './modules/identity/guards';

/**
 * Salud y métricas (§10.4).
 *
 * Endpoint liviano, sin pila de monitoreo propia: Dokploy recoge los logs, el
 * monitor externo golpea `/health` y `/ready`, y `/status` es para la
 * oficina con sesión.
 */
@Controller()
export class StatusController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** Sonda de vida: barata, sin tocar la base. */
  @Get('health')
  health() {
    return { ok: true, uptimeSeconds: Math.round(process.uptime()) };
  }

  /** Sonda de preparación: comprueba de verdad las dependencias. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    const [database, cache] = await Promise.allSettled([
      this.db.execute(sql`select 1`),
      this.redis.ping(),
    ]);

    const ok = database.status === 'fulfilled' && cache.status === 'fulfilled';
    const estado = {
      ok,
      postgres: database.status === 'fulfilled',
      redis: cache.status === 'fulfilled',
    };
    // Con 503, para que un vigilante de fuera que solo mira el código se entere.
    if (!ok) void reply.status(503);
    return estado;
  }

  /**
   * Lo que el panel necesita para su página de estado: carreras sin asignar,
   * tiempo a asignación, eventos en cola muerta.
   */
  /*
   * Solo con sesión de la oficina (decisión del 03/12/2026). Era pública:
   * cualquiera veía cuántas carreras había, y como cada llamada consulta la
   * base, servía para cargarla. El monitor externo usa `/ready`.
   */
  @Get('status')
  @UseGuards(SessionGuard)
  async status() {
    const result = await this.db.execute<{
      unassigned: number;
      active: number;
      dead_events: number;
      p95_assignment: number | null;
    }>(sql`
      select
        (select count(*) from rides where status = 'UNASSIGNED')::int as unassigned,
        (select count(*) from rides
          where status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS'))::int as active,
        (select count(*) from outbox_events where status = 'dead' and payload ->> 'suprimido' is null)::int as dead_events,
        (select percentile_cont(0.95) within group (order by extract(epoch from assigned_at - created_at))
           from rides
          where assigned_at is not null and created_at >= now() - interval '1 day')::int as p95_assignment
    `);

    const rows = result.rows[0];
    const memory = process.memoryUsage();

    return {
      rides: { unassigned: rows?.unassigned ?? 0, active: rows?.active ?? 0 },
      outbox: { dead: rows?.dead_events ?? 0 },
      slo: { assignmentP95Seconds: rows?.p95_assignment ?? null },
      process: {
        rssMb: Math.round(memory.rss / 1024 / 1024),
        heapMb: Math.round(memory.heapUsed / 1024 / 1024),
        uptimeSeconds: Math.round(process.uptime()),
      },
    };
  }
}
