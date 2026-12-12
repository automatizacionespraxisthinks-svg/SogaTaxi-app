import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  AUTO_RELAUNCH_JOB,
  AVISO_REENVIO_JOB,
  DISPATCH_QUEUE,
  DispatchService,
  EXPIRE_UNASSIGNED_JOB,
  WAVE_TIMEOUT_JOB,
  type AutoRelaunchJob,
  type AvisoReenvioJob,
  type WaveTimeoutJob,
} from './dispatch.service';
import { BARRIDO_DE_TURNOS_JOB, DespachoPorTurnosService, PASO_DE_TURNOS_JOB, type PasoDeTurnosJob } from './despacho-por-turnos.service';
import { TurnosService } from '../fleet/turnos.service';

/**
 * Temporizadores de oleada.
 *
 * Están en BullMQ y no en memoria precisamente para que sobrevivan a un
 * reinicio del contenedor: si el proceso cae con una oleada en vuelo, al
 * levantar se vence igual y la carrera sigue su camino (§5, process manager
 * con temporizadores persistentes).
 */
@Processor(DISPATCH_QUEUE, { concurrency: 8 })
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(
    private readonly dispatch: DispatchService,
    private readonly porTurnos: DespachoPorTurnosService,
    private readonly turnos: TurnosService,
  ) {
    super();
  }

  async process(job: Job<WaveTimeoutJob | AutoRelaunchJob | AvisoReenvioJob | PasoDeTurnosJob>): Promise<void> {
    if (job.name === PASO_DE_TURNOS_JOB) {
      const { rideId, intento, paso } = job.data as PasoDeTurnosJob;
      try {
        await this.porTurnos.vencer(rideId, intento, paso);
      } catch (error) {
        // No se reintenta: el barrido de cada minuto retoma la búsqueda que se quede quieta.
        this.logger.error({ err: error, rideId, paso }, 'Falló un paso del despacho por turnos');
      }
      return;
    }

    if (job.name === BARRIDO_DE_TURNOS_JOB) {
      await this.turnos.barrer().catch((error: unknown) => this.logger.warn({ err: error }, 'Falló la pasada de las colas'));
      return;
    }

    if (job.name === AVISO_REENVIO_JOB) {
      const { rideId, wave, intento } = job.data as AvisoReenvioJob;
      try {
        await this.dispatch.reenviarAvisos(rideId, wave, intento);
      } catch (error) {
        this.logger.warn({ err: error, rideId }, 'Falló el reenvío de avisos');
      }
      return;
    }

    if (job.name === AUTO_RELAUNCH_JOB) {
      const { rideId, intento } = job.data as AutoRelaunchJob;
      try {
        await this.dispatch.autoRelaunch(rideId, intento);
      } catch (error) {
        // Si falla, la carrera sigue sin asignar y el barrido la vuelve a
        // relanzar (o la cierra, con BUSCAR_HASTA_CANCELAR apagado).
        this.logger.error({ err: error, rideId }, 'Fallo el relanzamiento automático');
      }
      return;
    }

    if (job.name === EXPIRE_UNASSIGNED_JOB) {
      // Una pasada a la vez (03/12/2026): ver `conCerrojoDelBarrido`.
      await this.dispatch.conCerrojoDelBarrido(() => this.barrido());
      return;
    }

    if (job.name !== WAVE_TIMEOUT_JOB) return;

    const { rideId, wave, intento } = job.data as WaveTimeoutJob;
    try {
      await this.dispatch.expireWave(rideId, wave, intento);
    } catch (error) {
      // Se registra y se deja caer: reintentar un vencimiento ya procesado
      // podría saltarse una oleada.
      this.logger.error({ err: error, rideId, wave }, 'Fallo al vencer la oleada');
    }
  }

  /** El barrido de cada minuto. */
  private async barrido(): Promise<void> {
    // Lo primero: las reservas a las que ya les llegó la hora (02/12/2026).
    await this.dispatch
      .lanzarReservas()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló el lanzamiento de reservas'));
    await this.dispatch
      .avisarReservasSinTaxi()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló el aviso de reservas sin taxi'));
    await this.dispatch
      .expireStaleUnassigned()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló el cierre de carreras sin asignar'));
    // Los que ya cumplieron la sanción automática vuelven solos (03/12/2026).
    // Va antes del cierre por falta de ubicación: así la pausa de la sanción
    // queda cerrada y el silencio se cuenta desde ahí, no desde la sanción.
    await this.dispatch
      .reactivarSancionesCumplidas()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló la reactivación de sancionados'));
    // En la misma pasada de cada minuto: los turnos que se quedaron
    // abiertos sin enviar ubicación (30/11/2026).
    await this.dispatch
      .cerrarTurnosSinUbicacion()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló el cierre de turnos sin ubicación'));
    // Y los que quedaron «en carrera» sin carrera (02/12/2026).
    await this.dispatch
      .liberarEnCarreraSinCarrera()
      .catch((error: unknown) => this.logger.warn({ err: error }, 'Falló la liberación de conductores colgados'));
  }
}
