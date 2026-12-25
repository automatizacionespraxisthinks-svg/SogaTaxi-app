import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { conexionDeTrabajador } from '../../redis/redis.module';
import { MAINTENANCE_QUEUE, PURGE_POSITIONS_JOB, RetentionService } from './retention.service';
import { EMPACAR_RECORRIDOS_JOB, EmpaqueService } from './empaque.service';

/**
 * Trabajos de mantenimiento.
 *
 * Concurrencia 1 a propósito: son tareas pesadas para la base y solaparlas
 * sería exactamente el pico que se quiere evitar. Si una noche la purga se
 * alarga, la siguiente espera en vez de sumarse.
 */
@Processor(MAINTENANCE_QUEUE, { concurrency: 1, connection: conexionDeTrabajador() })
export class MaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger(MaintenanceProcessor.name);

  constructor(
    private readonly retention: RetentionService,
    private readonly empaque: EmpaqueService,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    if (job.name === PURGE_POSITIONS_JOB) {
      // Las fotos van en el mismo turno de madrugada: es la misma regla, la
      // de no guardar datos personales más de lo necesario (§9.3).
      //
      // Cada purga por su lado (03/12/2026): si fallaba la de fotos, las de
      // mensajes y claves ya no corrían esa noche. Si alguna falla, las demás
      // siguen y al final el trabajo se marca fallido para que se vea.
      const fallos: string[] = [];
      const intentar = async <T>(nombre: string, purga: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await purga();
        } catch (error) {
          fallos.push(nombre);
          this.logger.error({ err: error, purga: nombre }, 'Falló una purga de la madrugada');
          return undefined;
        }
      };
      const posiciones = await intentar('posiciones', () => this.retention.purgePositions());
      const fotos = await intentar('fotos', () => this.retention.purgePhotos());
      const mensajes = await intentar('mensajes', () => this.retention.purgeMessages());
      const servicio = await intentar('servicio', () => this.retention.purgeServicio());
      if (fallos.length > 0) throw new Error(`Fallaron las purgas: ${fallos.join(', ')}`);
      return { ...posiciones, fotos, mensajes, ...servicio };
    }

    if (job.name === EMPACAR_RECORRIDOS_JOB) return this.empaque.empacarTurnosCerrados();

    this.logger.warn({ name: job.name }, 'Trabajo de mantenimiento desconocido');
    return undefined;
  }
}
