import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { and, eq, inArray, lte, or, isNull, desc, sql } from 'drizzle-orm';
import { AppError } from '../../common/problem';
import { uuidv7 } from 'uuidv7';
import type { OutboxEventType } from '@tax/shared';
import { nextBackoffSeconds } from '@tax/shared';
import { DB, type Database, type Tx } from '../../db/db.module';
import { outboxEvents } from '../../db/schema';
import { loadEnv } from '../../config/env';

export const OUTBOX_QUEUE = 'outbox';
/** Nombre del trabajo de barrido periódico; lo atiende el mismo procesador. */
export const SWEEP_JOB = 'sweep';

/**
 * Los trabajos de entrega no se conservan en Redis al terminar, ni bien ni
 * mal: la verdad del evento está en Postgres. Un trabajo terminado que se
 * quedara retenido bloquearía cualquier `add()` posterior con su mismo `jobId`.
 */
const OPCIONES_DE_ENTREGA = { removeOnComplete: true, removeOnFail: true } as const;

/**
 * Identificador del trabajo de reintento.
 *
 * Sin «:»: BullMQ rechaza los identificadores propios que lo llevan
 * («Custom Id cannot contain :»), y con él el reintento nunca se programaba.
 */
export function retryJobId(eventId: string, attempts: number): string {
  return `${eventId}_r${attempts}`;
}

export interface AvisoFallido {
  eventId: string;
  tipo: string;
  rideId: string | null;
  rideCode: string | null;
  creado: string;
  intentos: number;
  /** `reintentando`: lo sigue intentando solo; `reenviable`: botón; `ya_no_sirve`: en gris. */
  estado: 'reintentando' | 'reenviable' | 'ya_no_sirve';
  quePaso: string;
}

const CARRERA_ABIERTA = ['PENDING', 'NOTIFIED', 'UNASSIGNED', 'ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'SCHEDULED'];

/**
 * Si reenviar el aviso todavía le sirve al cliente: hasta dos horas después,
 * y solo si la carrera sigue en lo que el aviso cuenta. «El taxi llegó» con la
 * carrera ya terminada confunde; «se canceló» o «no hay taxi» sirven igual.
 */
export function avisoReenviable(tipo: string, estadoDeLaCarrera: string | null, creado: Date, ahora = new Date()): boolean {
  if (ahora.getTime() - creado.getTime() > 2 * 3600_000) return false;
  if (tipo === 'ride.cancelled' || tipo === 'ride.no_driver' || tipo === 'ride.completed') return true;
  return estadoDeLaCarrera !== null && CARRERA_ABIERTA.includes(estadoDeLaCarrera);
}

/** El último error del envío, dicho para la oficina. */
export function errorEnPalabras(error: string | null, muerto: boolean): string {
  const e = (error ?? '').toLowerCase();
  let causa = 'No se pudo enviar';
  if (e.includes('n8n_webhook_url')) causa = 'El asistente de WhatsApp no está conectado';
  else if (/http (401|403)/.test(e)) causa = 'El asistente de WhatsApp rechazó el aviso (revisar la clave)';
  else if (/http 5\d\d/.test(e)) causa = 'El asistente de WhatsApp falló al recibirlo';
  else if (/http 4\d\d/.test(e)) causa = 'El asistente de WhatsApp no lo aceptó';
  else if (/timeout|abort|econn|fetch failed|enotfound|socket/.test(e)) causa = 'El asistente de WhatsApp no respondió';
  if (!muerto) return `${causa}. Se sigue intentando solo.`;
  return causa;
}

export interface OutboxJobData {
  eventId: string;
}

export interface EnqueueInput {
  type: OutboxEventType;
  rideId?: string;
  rideCode?: string;
  rideVersion?: number;
  payload: Record<string, unknown>;
}

/**
 * Transactional Outbox (ADR-06).
 *
 * `enqueue` SIEMPRE recibe la transacción que está cambiando el dominio: el
 * evento y el cambio se confirman o se descartan juntos. Esa es toda la
 * garantía de la sección 6 del contexto —el agente nunca promete algo que no
 * ocurrió, y nada de lo que ocurrió se queda sin avisar—, y se pierde entera
 * si alguien llama a esto fuera de una transacción.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    @InjectQueue(OUTBOX_QUEUE) private readonly queue: Queue<OutboxJobData>,
  ) {}

  /** Inserta el evento dentro de la transacción del llamador. */
  async enqueue(tx: Tx, input: EnqueueInput): Promise<string> {
    const eventId = uuidv7();

    await tx.insert(outboxEvents).values({
      eventId,
      type: input.type,
      rideId: input.rideId,
      rideCode: input.rideCode,
      rideVersion: input.rideVersion,
      payload: input.payload,
      status: 'pending',
      nextAttemptAt: new Date(),
      expiresAt: this.venceEn(),
    });

    return eventId;
  }

  private venceEn(): Date {
    return new Date(Date.now() + this.env.OUTBOX_MAX_AGE_MINUTES * 60_000);
  }

  /**
   * Si el aviso ya no sirve (o no serviría dentro de `enMs`). Los eventos de
   * antes de existir el plazo cuentan desde que se crearon.
   */
  vencido(event: { expiresAt: Date | null; createdAt: Date }, enMs = 0): boolean {
    const vence = event.expiresAt?.getTime() ?? event.createdAt.getTime() + this.env.OUTBOX_MAX_AGE_MINUTES * 60_000;
    return vence <= Date.now() + enMs;
  }

  /**
   * Descarta un aviso vencido sin mandarlo: queda en la lista de fallidos del panel.
   *
   * Con condición, como `markDelivered` y `markFailed` (03/12/2026): antes se
   * escribía «dead» sin mirar, y podía pisar un evento que otro trabajador
   * estaba entregando —o ya había entregado—. `reservado` dice que quien
   * llama lo tiene «entregando» (desde `markFailed`); si no, solo se descarta
   * uno pendiente, o «entregando» con el plazo ya vencido.
   */
  async descartarVencido(
    eventId: string,
    attempts: number,
    ultimoError: string | null,
    reservado = false,
  ): Promise<void> {
    const motivo = `Vencido: no se pudo entregar en ${this.env.OUTBOX_MAX_AGE_MINUTES} min y ya no se manda`;
    const resultado: { rowCount?: number | null } | undefined = await this.db
      .update(outboxEvents)
      .set({ status: 'dead', attempts, lastError: ultimoError ? `${motivo} (${ultimoError})` : motivo, nextAttemptAt: null })
      .where(
        and(
          eq(outboxEvents.eventId, eventId),
          reservado
            ? eq(outboxEvents.status, 'delivering')
            : or(
                eq(outboxEvents.status, 'pending'),
                and(eq(outboxEvents.status, 'delivering'), lte(outboxEvents.nextAttemptAt, new Date())),
              ),
        ),
      );
    // Si no cambió ninguna fila, otro lo tiene: no hay nada que lamentar aquí.
    if (resultado?.rowCount === 0) return;
    this.logger.error({ eventId, attempts }, 'Aviso vencido sin entregar: el cliente no lo recibió');
  }

  /**
   * Despierta al relay después de confirmar la transacción.
   *
   * Se llama FUERA del `transaction()`: si se encolara dentro, el trabajador
   * podría leer la fila antes del commit y no encontrarla. Y si este aviso se
   * pierde (proceso caído entre el commit y aquí), el barrido periódico lo
   * recoge igual: el aviso es una optimización, no la garantía.
   */
  async notify(eventIds: string[]): Promise<void> {
    await Promise.all(eventIds.map((eventId) => this.encolarEntrega(eventId)));
  }

  /**
   * Encola la entrega con `jobId = eventId`, quitando antes lo que estorbe.
   *
   * BullMQ ignora en silencio un `add()` cuyo `jobId` ya existe, esté como
   * esté ese trabajo. Uno terminado («failed» o «completed») que siga
   * retenido en Redis tapaba así todos los reencolados del barrido, y el
   * evento se quedaba «pending» sin reintentos hasta que caducaba la
   * retención. Por eso se mira primero: el terminado se quita; el que está
   * esperando, activo o demorado ya hará la entrega y no se duplica.
   *
   * Un fallo aquí no se propaga: la fila sigue en Postgres y el siguiente
   * barrido lo vuelve a intentar.
   */
  private async encolarEntrega(eventId: string): Promise<void> {
    try {
      const previo = await this.queue.getJob(eventId);
      if (previo) {
        const estado = await previo.getState();
        if (estado !== 'failed' && estado !== 'completed') return;
        await previo.remove();
      }
      await this.queue.add('deliver', { eventId }, { jobId: eventId, ...OPCIONES_DE_ENTREGA });
    } catch (error) {
      this.logger.warn(
        { eventId, err: error instanceof Error ? error.message : String(error) },
        'No se pudo encolar la entrega; la recogerá el siguiente barrido',
      );
    }
  }

  /* ------------------------------------------------------- estado del relay */

  async markDelivered(eventId: string): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ status: 'delivered', deliveredAt: new Date(), lastError: null })
      // Solo quien lo tenía reservado: nunca pisa otro estado.
      .where(and(eq(outboxEvents.eventId, eventId), eq(outboxEvents.status, 'delivering')));
  }

  /**
   * Programa el siguiente intento o, si el aviso ya venció, lo descarta.
   * La espera (1 s → 1 min) está en `@tax/shared`.
   */
  async markFailed(
    eventId: string,
    attempts: number,
    error: string,
    event: { expiresAt: Date | null; createdAt: Date },
  ): Promise<'retry' | 'dead'> {
    const delaySeconds = nextBackoffSeconds(attempts + 1);
    // Si el siguiente intento ya caería fuera de plazo, no se programa.
    if (this.vencido(event, delaySeconds * 1000)) {
      await this.descartarVencido(eventId, attempts, error, true);
      return 'dead';
    }

    const nextAttemptAt = new Date(Date.now() + delaySeconds * 1000);

    await this.db
      .update(outboxEvents)
      .set({ status: 'pending', attempts, lastError: error, nextAttemptAt })
      // Un fallo no devuelve a «pendiente» lo que ya quedó entregado.
      .where(and(eq(outboxEvents.eventId, eventId), eq(outboxEvents.status, 'delivering')));

    /*
     * La fila ya quedó «pending» con su `nextAttemptAt`: eso es lo que
     * garantiza el reintento. El trabajo demorado solo lo adelanta, así que si
     * Redis lo rechaza no se relanza —la excepción escaparía del `catch` de la
     * entrega y dejaría el trabajo original como fallido—; lo recoge el barrido.
     */
    try {
      await this.queue.add(
        'deliver',
        { eventId },
        {
          jobId: retryJobId(eventId, attempts),
          delay: delaySeconds * 1000,
          ...OPCIONES_DE_ENTREGA,
        },
      );
    } catch (queueError) {
      this.logger.error(
        {
          eventId,
          attempts,
          err: queueError instanceof Error ? queueError.message : String(queueError),
        },
        'No se pudo programar el reintento en la cola; lo recogerá el barrido',
      );
    }

    return 'retry';
  }

  /**
   * Eventos pendientes cuyo turno ya pasó.
   *
   * Es la red de seguridad frente a reinicios: los avisos de `notify` viven
   * en Redis, pero la verdad está en Postgres. Un barrido periódico vuelve a
   * encolar lo que se quedó atrás, también lo que quedó «entregando» más
   * allá de su plazo porque el proceso se cayó a mitad del envío.
   */
  async claimDue(limit = 50): Promise<string[]> {
    const rows = await this.db
      .select({ eventId: outboxEvents.eventId })
      .from(outboxEvents)
      .where(
        and(
          inArray(outboxEvents.status, ['pending', 'delivering']),
          or(isNull(outboxEvents.nextAttemptAt), lte(outboxEvents.nextAttemptAt, new Date())),
        ),
      )
      .orderBy(outboxEvents.createdAt)
      .limit(limit);

    return rows.map((row) => row.eventId);
  }

  /** Reintento manual desde el panel: el aviso recibe un plazo nuevo. */
  async revive(eventId: string): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null, expiresAt: this.venceEn() })
      .where(eq(outboxEvents.eventId, eventId));

    await this.queue.add('deliver', { eventId }, OPCIONES_DE_ENTREGA);
  }

  /**
   * Avisos al cliente que no salieron, para la lista de Sistema (03/12/2026):
   * las últimas 24 horas, sin las líneas de WhatsApp. Sin datos del cliente:
   * el código de la carrera basta para llegar a él. El error va en palabras.
   * Los de un cliente que pidió borrar sus datos no salen: no hay qué reenviar.
   */
  async fallidos(): Promise<AvisoFallido[]> {
    const filas = await this.db.execute<{
      event_id: string;
      type: string;
      ride_id: string | null;
      ride_code: string | null;
      status: string;
      attempts: number;
      last_error: string | null;
      created_at: Date | string;
      ride_status: string | null;
    }>(sql`
      select o.event_id, o.type, o.ride_id, o.ride_code, o.status, o.attempts, o.last_error, o.created_at,
             r.status as ride_status
        from outbox_events o
        left join rides r on r.id = o.ride_id
       where o.created_at > now() - interval '24 hours'
         and o.type::text like 'ride.%'
         and o.payload ->> 'suprimido' is null
         and (o.status = 'dead' or (o.status in ('pending', 'delivering') and o.attempts > 0))
       order by o.created_at desc
       limit 100
    `);
    return filas.rows.map((f) => {
      const creado = new Date(f.created_at);
      const reenviable = f.status === 'dead' && avisoReenviable(f.type, f.ride_status, creado);
      let quePaso = errorEnPalabras(f.last_error, f.status === 'dead');
      // Por qué ya no se reenvía, con la misma regla de `avisoReenviable`.
      if (f.status === 'dead' && !reenviable) {
        const viejo = Date.now() - creado.getTime() > 2 * 3600_000;
        quePaso = `${quePaso}. Ya no sirve: ${viejo ? 'pasó mucho tiempo' : 'la carrera ya cambió'}.`;
      }
      return {
        eventId: f.event_id,
        tipo: f.type,
        rideId: f.ride_id,
        rideCode: f.ride_code,
        creado: creado.toISOString(),
        intentos: f.attempts,
        estado: f.status === 'dead' ? (reenviable ? 'reenviable' : 'ya_no_sirve') : 'reintentando',
        quePaso,
      };
    });
  }

  /** Reenvío desde el panel: solo si todavía le sirve al cliente. */
  async reenviar(eventId: string): Promise<void> {
    const fila = (await this.fallidos()).find((f) => f.eventId === eventId);
    if (!fila || fila.estado !== 'reenviable') {
      throw new AppError('INVALID_TRANSITION','Ese aviso ya no se puede reenviar: la carrera cambió o pasó demasiado tiempo.');
    }
    await this.revive(eventId);
  }

  async list(status?: 'pending' | 'delivering' | 'delivered' | 'dead', limit = 100) {
    const query = this.db
      .select()
      .from(outboxEvents)
      .orderBy(desc(outboxEvents.createdAt))
      .limit(limit);

    return status ? query.where(eq(outboxEvents.status, status)) : query;
  }
}
