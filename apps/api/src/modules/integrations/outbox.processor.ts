import { Inject, Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { conexionDeTrabajador } from '../../redis/redis.module';
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { DB, type Database } from '../../db/db.module';
import { outboxEvents } from '../../db/schema';
import { loadEnv } from '../../config/env';
import { signWebhook } from '../../common/crypto';
import { OUTBOX_QUEUE, SWEEP_JOB, OutboxService, type OutboxJobData } from './outbox.service';

/** Si una entrega no termina en este tiempo, el barrido la vuelve a intentar. */
const PLAZO_DE_ENTREGA_MS = 2 * 60_000;

/**
 * Relay del outbox hacia n8n (§7.1).
 *
 * Entrega al menos una vez, con cabeceras firmadas. El receptor deduplica por
 * `X-Tax-Event-Id` y descarta eventos con `ride_version` menor a la procesada,
 * así que repetir una entrega es inofensivo y perderla no lo sería.
 *
 * Doce a la vez (31/12/2026; eran cuatro). n8n contesta cuando el mensaje ya
 * salió por WhatsApp, uno o varios segundos después: de a cuatro, en una hora
 * pico «su taxi va en camino» llegaba con más de medio minuto de atraso. Son
 * llamadas de espera, no de cálculo.
 */

@Processor(OUTBOX_QUEUE, { concurrency: 12, connection: conexionDeTrabajador() })
export class OutboxProcessor extends WorkerHost {
  private readonly logger = new Logger(OutboxProcessor.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly outbox: OutboxService,
  ) {
    super();
  }

  /**
   * Un solo trabajador atiende la cola, así que ramifica por nombre de
   * trabajo: dos `@Processor` sobre la misma cola competirían por los mismos
   * mensajes y cada uno recibiría la mitad de los del otro tipo.
   */
  async process(job: Job<OutboxJobData>): Promise<void> {
    if (job.name === SWEEP_JOB) {
      await this.sweep();
      return;
    }
    await this.deliver(job.data.eventId);
  }

  /**
   * Red de seguridad frente a reinicios: vuelve a encolar lo que quedó
   * pendiente en Postgres y cuyo turno ya pasó.
   */
  private async sweep(): Promise<void> {
    const due = await this.outbox.claimDue(50);
    if (due.length === 0) return;
    this.logger.debug({ count: due.length }, 'Reencolando eventos pendientes');
    await this.outbox.notify(due);
  }

  private async deliver(eventId: string): Promise<void> {
    const [event] = await this.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.eventId, eventId))
      .limit(1);

    if (!event) return;
    if (event.status === 'delivered' || event.status === 'dead') return;

    // Un aviso que llega tarde confunde al cliente: pasado su plazo no se manda.
    if (this.outbox.vencido(event)) {
      await this.outbox.descartarVencido(eventId, event.attempts, event.lastError);
      return;
    }

    if (!this.env.N8N_WEBHOOK_URL || !this.env.N8N_WEBHOOK_SECRET) {
      // Sin destino configurado no se entierra el evento: queda pendiente
      // para cuando exista, en vez de perderse en silencio.
      this.logger.warn({ eventId }, 'Sin N8N_WEBHOOK_URL: el evento queda en cola');
      return;
    }

    /*
     * «Entregando» con un plazo (17/11/2026). Si el proceso se cae justo
     * aquí —un despliegue, falta de memoria—, el evento se quedaba en
     * «delivering» para siempre: el barrido solo recogía los pendientes. Con
     * el plazo, pasados dos minutos el barrido lo vuelve a tomar. n8n
     * descarta los repetidos por `eventId`, así que reentregar no duplica.
     */
    /*
     * Y reservado con condición (03/12/2026): el reintento demorado y el
     * barrido podían tomar el mismo evento a la vez y mandarlo dos veces, o
     * devolver a «pendiente» uno que el otro ya había entregado. Solo lo toma
     * quien lo encuentra pendiente y en su turno (con un segundo de margen
     * por el reloj de la cola), o «entregando» con el plazo vencido.
     */
    const ahora = Date.now();
    const reservado = await this.db
      .update(outboxEvents)
      .set({ status: 'delivering', nextAttemptAt: new Date(ahora + PLAZO_DE_ENTREGA_MS) })
      .where(
        and(
          eq(outboxEvents.eventId, eventId),
          or(
            and(
              eq(outboxEvents.status, 'pending'),
              or(isNull(outboxEvents.nextAttemptAt), lte(outboxEvents.nextAttemptAt, new Date(ahora + 1_000))),
            ),
            and(eq(outboxEvents.status, 'delivering'), lte(outboxEvents.nextAttemptAt, new Date(ahora))),
          ),
        ),
      )
      .returning({ eventId: outboxEvents.eventId });
    if (reservado.length === 0) return;

    const body = JSON.stringify({
      eventId: event.eventId,
      type: event.type,
      rideId: event.rideId,
      rideCode: event.rideCode,
      rideVersion: event.rideVersion,
      occurredAt: event.createdAt.toISOString(),
      data: event.payload,
    });

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const attempts = event.attempts + 1;

    try {
      // Tiempo límite: un n8n colgado no puede bloquear a un trabajador.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);

      const response = await fetch(this.env.N8N_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tax-event-id': event.eventId,
          'x-tax-timestamp': timestamp,
          'x-tax-signature': signWebhook(this.env.N8N_WEBHOOK_SECRET, timestamp, body),
        },
        body,
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status} ${detail.slice(0, 200)}`);
      }

      await this.outbox.markDelivered(eventId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const outcome = await this.outbox.markFailed(eventId, attempts, message, event);

      // No se relanza: el reintento ya está programado en la base y en la
      // cola. Dejar que BullMQ reintentara además duplicaría los envíos.
      this.logger.warn({ eventId, attempts, outcome, err: message }, 'Entrega fallida');
    }
  }
}
