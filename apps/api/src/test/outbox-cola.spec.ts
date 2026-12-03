import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/env', () => ({
  loadEnv: () => ({
    OUTBOX_MAX_AGE_MINUTES: 30,
    N8N_WEBHOOK_URL: 'http://n8n.invalid/webhook',
    N8N_WEBHOOK_SECRET: 'secreto-de-prueba',
  }),
}));

import { nextBackoffSeconds } from '@tax/shared';
import { OutboxService, SWEEP_JOB, retryJobId } from '../modules/integrations/outbox.service';
import { OutboxProcessor } from '../modules/integrations/outbox.processor';

/**
 * La cola de entregas hacia n8n, del lado de Redis.
 *
 * La garantía del outbox está en Postgres, pero quien mueve los reintentos es
 * BullMQ, y BullMQ tiene dos silencios que ya costaron un día de eventos
 * parados: rechaza los `jobId` con «:» y hace como que encola cuando el
 * `jobId` ya existe, aunque ese trabajo esté terminado. Estas pruebas fijan
 * que el reintento usa un identificador válido y que el barrido quita el
 * trabajo terminado antes de volver a encolar.
 */

const EVENTO = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

type Estado = 'failed' | 'completed' | 'waiting' | 'active' | 'delayed';

interface Añadido {
  name: string;
  data: { eventId: string };
  opts: { jobId?: string; delay?: number; removeOnComplete?: unknown; removeOnFail?: unknown };
}

/** Una cola de mentira que se porta como BullMQ en lo que aquí importa. */
function colaFalsa(existentes: Record<string, Estado> = {}) {
  const trabajos = new Map<string, Estado>(Object.entries(existentes));
  const añadidos: Añadido[] = [];
  const quitados: string[] = [];
  const orden: string[] = [];

  const queue = {
    getJob: vi.fn(async (id: string) => {
      const estado = trabajos.get(id);
      if (!estado) return undefined;
      return {
        getState: async () => estado,
        remove: async () => {
          trabajos.delete(id);
          quitados.push(id);
          orden.push(`remove:${id}`);
        },
      };
    }),
    add: vi.fn(async (name: string, data: { eventId: string }, opts: Añadido['opts'] = {}) => {
      // Igual que BullMQ 6: el «:» se rechaza y el duplicado se ignora.
      if (opts.jobId?.includes(':')) throw new Error('Custom Id cannot contain :');
      orden.push(`add:${opts.jobId ?? '(sin id)'}`);
      if (opts.jobId && trabajos.has(opts.jobId)) return;
      if (opts.jobId) trabajos.set(opts.jobId, opts.delay ? 'delayed' : 'waiting');
      añadidos.push({ name, data, opts });
    }),
  };

  return { queue, trabajos, añadidos, quitados, orden };
}

/** Una base que acepta cualquier `update().set().where()` y anota lo escrito. */
function baseFalsa(filas: Record<string, unknown>[] = []) {
  const escrito: Record<string, unknown>[] = [];
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => filas }) }) }),
    update: () => ({
      set: (valores: Record<string, unknown>) => {
        escrito.push(valores);
        return { where: async () => undefined };
      },
    }),
  };
  return { db, escrito };
}

function servicio(existentes: Record<string, Estado> = {}, filas: Record<string, unknown>[] = []) {
  const cola = colaFalsa(existentes);
  const base = baseFalsa(filas);
  const outbox = new OutboxService(base.db as never, cola.queue as never);
  return { outbox, ...cola, ...base };
}

/** Un aviso recién creado: le quedan los 30 minutos de plazo. */
const reciente = () => ({ createdAt: new Date(), expiresAt: new Date(Date.now() + 30 * 60_000) });

describe('la cola del outbox', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  describe('el reintento', () => {
    it('usa un jobId sin «:», que BullMQ rechazaría', () => {
      for (const intento of [1, 2, 9]) {
        expect(retryJobId(EVENTO, intento)).not.toContain(':');
      }
      expect(retryJobId(EVENTO, 1)).not.toBe(retryJobId(EVENTO, 2));
      expect(retryJobId(EVENTO, 1)).not.toBe(EVENTO);
    });

    it('queda programado con su demora y sin retenerse al terminar', async () => {
      const { outbox, añadidos, escrito } = servicio();

      await expect(outbox.markFailed(EVENTO, 1, 'HTTP 500', reciente())).resolves.toBe('retry');

      expect(añadidos).toHaveLength(1);
      const { opts, data } = añadidos[0]!;
      expect(data).toEqual({ eventId: EVENTO });
      expect(opts.jobId).toBe(retryJobId(EVENTO, 1));
      expect(opts.jobId).not.toContain(':');
      // Tras el primer fallo, el segundo intento: 2 s.
      expect(opts.delay).toBe(2000);
      expect(opts.removeOnComplete).toBe(true);
      expect(opts.removeOnFail).toBe(true);
      expect(escrito[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 500' });
      expect(escrito[0]!.nextAttemptAt).toBeInstanceOf(Date);
    });

    it('si la cola lo rechaza no revienta: la fila ya quedó pendiente', async () => {
      const { outbox, queue, escrito } = servicio();
      queue.add.mockRejectedValueOnce(new Error('Redis caído'));

      await expect(outbox.markFailed(EVENTO, 2, 'HTTP 502', reciente())).resolves.toBe('retry');
      expect(escrito[0]).toMatchObject({ status: 'pending', attempts: 2 });
    });

    it('si el siguiente intento caería fuera de plazo, descarta el aviso y no programa nada más', async () => {
      const { outbox, añadidos, escrito } = servicio();
      const casiVencido = { createdAt: new Date(Date.now() - 30 * 60_000), expiresAt: new Date(Date.now() + 500) };

      // El cuarto intento iría a los 4 s: el aviso vence antes.
      await expect(outbox.markFailed(EVENTO, 3, 'HTTP 500', casiVencido)).resolves.toBe('dead');

      expect(añadidos).toHaveLength(0);
      expect(escrito[0]).toMatchObject({ status: 'dead', attempts: 3, nextAttemptAt: null });
      expect(String(escrito[0]!.lastError)).toMatch(/^Vencido.*\(HTTP 500\)$/);
    });

    it('mientras el aviso sirva, sigue intentando aunque lleve muchos intentos', async () => {
      const { outbox, añadidos } = servicio();
      await expect(outbox.markFailed(EVENTO, 25, 'HTTP 502', reciente())).resolves.toBe('retry');
      // Nunca espera más de un minuto: cuando n8n vuelve, el aviso sale enseguida.
      expect(añadidos[0]!.opts.delay).toBe(60_000);
    });

    it('la espera sube 1, 2, 4… segundos y se queda en un minuto', () => {
      expect([1, 2, 3, 4, 5, 6, 7, 8, 30].map(nextBackoffSeconds)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    });

    it('un aviso vencido no se manda: se descarta sin llamar a n8n', async () => {
      const viejo = {
        eventId: EVENTO,
        status: 'pending',
        attempts: 0,
        lastError: null,
        expiresAt: null,
        // De antes de existir el plazo: cuenta desde que se creó, hace dos horas.
        createdAt: new Date(Date.now() - 2 * 3600_000),
      };
      const s = servicio({}, [viejo]);
      const envio = vi.spyOn(globalThis, 'fetch');
      const procesador = new OutboxProcessor(s.db as never, s.outbox);

      await procesador.process({ name: 'deliver', data: { eventId: EVENTO } } as never);

      expect(envio).not.toHaveBeenCalled();
      expect(s.escrito).toHaveLength(1);
      expect(s.escrito[0]).toMatchObject({ status: 'dead', nextAttemptAt: null });
      envio.mockRestore();
    });
  });

  describe('el barrido', () => {
    async function barrer(existentes: Record<string, Estado>) {
      const s = servicio(existentes);
      vi.spyOn(s.outbox, 'claimDue').mockResolvedValue([EVENTO]);
      const procesador = new OutboxProcessor(s.db as never, s.outbox);
      await procesador.process({ name: SWEEP_JOB, data: {} } as never);
      return s;
    }

    it.each(['failed', 'completed'] as const)(
      'quita un trabajo %s retenido antes de reencolar',
      async (estado) => {
        const { quitados, añadidos, orden } = await barrer({ [EVENTO]: estado });

        expect(quitados).toEqual([EVENTO]);
        expect(orden).toEqual([`remove:${EVENTO}`, `add:${EVENTO}`]);
        expect(añadidos).toHaveLength(1);
        expect(añadidos[0]!.opts).toMatchObject({
          jobId: EVENTO,
          removeOnComplete: true,
          removeOnFail: true,
        });
      },
    );

    it.each(['waiting', 'active', 'delayed'] as const)(
      'no reencola si ya hay un trabajo %s para el evento',
      async (estado) => {
        const { quitados, queue } = await barrer({ [EVENTO]: estado });

        expect(quitados).toEqual([]);
        expect(queue.add).not.toHaveBeenCalled();
      },
    );

    it('encola sin más cuando no hay trabajo previo', async () => {
      const { añadidos, quitados } = await barrer({});

      expect(quitados).toEqual([]);
      expect(añadidos.map((a) => a.opts.jobId)).toEqual([EVENTO]);
    });

    it('un evento que no se puede encolar no impide encolar los demás', async () => {
      const s = servicio();
      const otro = '0193a1b2-c3d4-7e5f-8a9b-ffffffffffff';
      s.queue.getJob.mockRejectedValueOnce(new Error('Redis caído'));

      await expect(s.outbox.notify([EVENTO, otro])).resolves.toBeUndefined();
      expect(s.añadidos.map((a) => a.opts.jobId)).toEqual([otro]);
    });
  });
});
