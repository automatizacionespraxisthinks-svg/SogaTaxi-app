import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Database } from '../../db/db.module';
import { loadEnv } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { DIAS_DE_RETENCION as DIAS_DE_REPORTES } from '../reports/exports.service';

export const MAINTENANCE_QUEUE = 'maintenance';
export const PURGE_POSITIONS_JOB = 'purge-positions';

export interface PurgeResult {
  removed: number;
  batches: number;
  ms: number;
  /** Falso si quedó trabajo para la próxima noche. */
  complete: boolean;
  reason?: 'tope' | 'bloqueo' | 'error';
}

/**
 * Retención de datos (§9.3).
 *
 * De momento solo el histórico de GPS, que es el único que crece rápido y el
 * más sensible: `driver_positions` es el recorrido minuto a minuto de 62
 * personas, y pasados unos meses no sirve para operar pero sigue siendo un
 * riesgo si alguien se lleva un volcado de la base.
 *
 * La regla que gobierna el diseño es que esto **no se puede notar**. Corre de
 * madrugada, pero una madrugada con una carrera en curso es una carrera en
 * curso, así que el borrado va por lotes pequeños con pausas en medio en vez
 * de una sentencia enorme: transacciones cortas, WAL repartido, bloqueos que
 * duran milisegundos y hueco para que autovacuum vaya detrás recuperando el
 * espacio.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async purgePositions(): Promise<PurgeResult> {
    const { POSITION_RETENTION_DAYS, POSITION_PURGE_BATCH, POSITION_PURGE_PAUSE_MS } = this.env;
    const max = this.env.POSITION_PURGE_MAX_ROWS;

    const started = Date.now();
    let removed = 0;
    let batches = 0;
    let complete = true;
    let reason: PurgeResult['reason'];

    for (;;) {
      if (removed >= max) {
        // Se para en seco y lo que quede se lleva mañana. Es preferible a una
        // purga que se alargue hasta la hora punta de la mañana.
        complete = false;
        reason = 'tope';
        break;
      }

      // El último lote se recorta para no pasarse del tope.
      const size = Math.min(POSITION_PURGE_BATCH, max - removed);

      let lote: number;
      try {
        const result = await this.db.execute<{ removed: string }>(
          sql`select purge_driver_positions(${POSITION_RETENTION_DAYS}, ${size}) as removed`,
        );
        lote = Number(result.rows[0]?.removed ?? 0);
      } catch (error) {
        /*
         * Lo normal aquí es `lock_not_available`: la función se rinde a los
         * dos segundos en vez de encolarse detrás de otra consulta. No se
         * reintenta en bucle, que sería insistir justo cuando la base está
         * ocupada; se deja para la próxima ejecución. Las filas no se van a
         * ninguna parte.
         */
        complete = false;
        reason = isLockTimeout(error) ? 'bloqueo' : 'error';
        this.logger.warn(
          { err: error instanceof Error ? error.message : error, removed, batches },
          'Purga interrumpida: continúa en la próxima ejecución',
        );
        break;
      }

      if (lote === 0) break;

      removed += lote;
      batches++;

      if (POSITION_PURGE_PAUSE_MS > 0) await pause(POSITION_PURGE_PAUSE_MS);
    }

    /*
     * Los recorridos empacados (03/12/2026): uno por turno, así que son pocas
     * filas y van en una sentencia. Se va el turno entero cuando su última
     * lectura cumple el plazo.
     */
    let turnos = 0;
    try {
      const r = await this.db.execute(
        sql`delete from driver_tracks where hasta < now() - make_interval(days => ${POSITION_RETENTION_DAYS})`,
      );
      turnos = r.rowCount ?? 0;
    } catch (error) {
      complete = false;
      reason ??= 'error';
      this.logger.warn({ err: error instanceof Error ? error.message : error }, 'No se pudieron borrar recorridos empacados vencidos');
    }

    const ms = Date.now() - started;

    if (removed > 0 || turnos > 0) {
      /*
       * Queda constancia en la bitácora: borrar datos personales por
       * retención es una operación sobre datos personales, y tiene que poder
       * demostrarse que se hizo, cuándo y con qué plazo. La bitácora es de
       * solo inserción con hash encadenado, así que esta fila tampoco se
       * puede retocar después.
       */
      await this.audit.record({
        actorName: 'Sistema',
        role: 'system',
        action: 'Borrado por retención',
        entity: 'driver_positions',
        after: {
          filas: removed,
          turnosEmpacados: turnos,
          lotes: batches,
          plazoDias: POSITION_RETENTION_DAYS,
          duracionMs: ms,
          completo: complete,
          motivo: reason ?? null,
        },
      });
    }

    this.logger.log(
      { filas: removed, lotes: batches, ms, completo: complete, motivo: reason },
      removed > 0 ? 'Histórico de GPS purgado' : 'Nada que purgar',
    );

    return { removed, batches, ms, complete, reason };
  }

  async purgeMessages(): Promise<number> {
    const dias = this.env.MESSAGE_RETENTION_DAYS;
    const filas = await purgarMensajes(this.db, dias);
    if (filas > 0) {
      await this.audit.record({
        actorName: 'Sistema',
        role: 'system',
        action: 'Borrado por retención',
        entity: 'driver_messages',
        after: { mensajes: filas, plazoDias: dias },
      });
    }
    this.logger.log({ mensajes: filas, plazoDias: dias }, filas > 0 ? 'Mensajes viejos purgados' : 'Ningún mensaje que purgar');
    return filas;
  }

  async purgeServicio(): Promise<TablasDeServicio> {
    const r = await purgarTablasDeServicio(this.db);
    this.logger.log(r, 'Claves, avisos, sesiones y reportes viejos purgados');
    return r;
  }

  /**
   * Fotos del lugar de recogida, a los 30 días. Son pocas filas por noche
   * —una por carrera con foto— así que van en una sentencia, sin lotes.
   */
  async purgePhotos(): Promise<number> {
    const dias = this.env.PHOTO_RETENTION_DAYS;
    const result = await this.db.execute<{ ride_id: string }>(sql`
      with borradas as (
        delete from ride_photos
         where created_at < now() - make_interval(days => ${dias})
        returning ride_id
      )
      update rides set pickup_photo_at = null
       where id in (select ride_id from borradas)
      returning id as ride_id
    `);
    const filas = result.rows.length;

    if (filas > 0) {
      await this.audit.record({
        actorName: 'Sistema',
        role: 'system',
        action: 'Borrado por retención',
        entity: 'ride_photos',
        after: { fotos: filas, plazoDias: dias },
      });
    }
    this.logger.log({ fotos: filas, plazoDias: dias }, filas > 0 ? 'Fotos del lugar purgadas' : 'Ninguna foto que purgar');
    return filas;
  }
}

/** Días que se conserva un aviso a n8n ya entregado o dado por perdido. */
export const DIAS_DE_AVISOS_ENTREGADOS = 30;

/** Días que se conserva una sesión del panel que ya no sirve: por si hay que revisar desde dónde entraron. */
export const DIAS_DE_SESIONES_VENCIDAS = 30;

/**
 * Días sin abrir la aplicación del cliente tras los que su cuenta se borra
 * (24/12/2026): el nombre y el celular no se guardan para siempre, y una
 * sesión olvidada en un celular viejo deja de servir. Las carreras quedan.
 */
export const DIAS_DE_CUENTA_SIN_USO = 180;

/** Una cancelación cuenta un día y suspende doce horas: pasados dos, ya no dice nada (27/12/2026). */
export const DIAS_DE_CANCELACIONES = 2;

/** Cuántas filas se fueron de cada tabla. */
export interface TablasDeServicio {
  claves: number;
  avisos: number;
  sesiones: number;
  reportes: number;
  cuentas: number;
  cancelaciones: number;
}

/**
 * Las tablas de servicio que nadie limpiaba (02/12/2026).
 *
 * `idempotency_keys` guarda la respuesta de cada pedido —la carrera entera,
 * con el teléfono del cliente— y su plazo dice 24 horas, pero vencida se
 * quedaba para siempre. `outbox_events` guarda cada aviso a n8n, con
 * direcciones y el nombre y la placa del conductor. Lo pendiente no se toca:
 * solo lo entregado y lo muerto, pasados treinta días.
 *
 * Y desde el 16/12/2026 otras dos. `sessions`, con la dirección de internet y
 * el navegador de cada entrada al panel: la vencida o cerrada ya no abre
 * nada, y se va a los treinta días. `report_exports`, con el archivo entero:
 * solo se limpiaba al pedir otro reporte, así que el último se quedaba.
 */
export async function purgarTablasDeServicio(db: Database): Promise<TablasDeServicio> {
  const claves = await db.execute(sql`delete from idempotency_keys where expires_at < now()`);
  const avisos = await db.execute(sql`
    delete from outbox_events
     where status in ('delivered', 'dead')
       and created_at < now() - make_interval(days => ${DIAS_DE_AVISOS_ENTREGADOS})`);
  const sesiones = await db.execute(sql`
    delete from sessions
     where least(expires_at, revoked_at) < now() - make_interval(days => ${DIAS_DE_SESIONES_VENCIDAS})`);
  const reportes = await db.execute(
    sql`delete from report_exports where created_at < now() - make_interval(days => ${DIAS_DE_REPORTES})`,
  );
  // La bloqueada se queda: es la que sostiene el bloqueo de ese celular.
  const cuentas = await db.execute(sql`
    delete from clientes_app c
     where c.bloqueado_en is null
       and greatest(c.creado_en, c.visto_en) < now() - make_interval(days => ${DIAS_DE_CUENTA_SIN_USO})
       and not exists (select 1 from rides r where r.cliente_app_id = c.id and r.created_at > now() - interval '2 days')`);
  const cancelaciones = await db.execute(
    sql`delete from cancelaciones_app where creada_en < now() - make_interval(days => ${DIAS_DE_CANCELACIONES})`,
  );
  return {
    claves: claves.rowCount ?? 0,
    avisos: avisos.rowCount ?? 0,
    sesiones: sesiones.rowCount ?? 0,
    reportes: reportes.rowCount ?? 0,
    cuentas: cuentas.rowCount ?? 0,
    cancelaciones: cancelaciones.rowCount ?? 0,
  };
}

/** Mensajes entre la oficina y los conductores, a los 90 días (02/12/2026). */
export async function purgarMensajes(db: Database, dias: number): Promise<number> {
  const result = await db.execute(sql`delete from driver_messages where created_at < now() - make_interval(days => ${dias})`);
  return result.rowCount ?? 0;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** SQLSTATE 55P03: no se pudo tomar el bloqueo dentro del `lock_timeout`. */
function isLockTimeout(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current === 'object' && 'code' in current && current.code === '55P03') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
