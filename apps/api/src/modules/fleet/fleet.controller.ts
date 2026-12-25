import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pointSchema } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { DriverGuard } from '../identity/guards';
import { IdentityService } from '../identity/identity.service';
import { AuditService } from '../audit/audit.service';
import { FleetService } from './fleet.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

const positionSchema = z.object({
  // 0,0 no es una posición: es lo que entrega un GPS que todavía no tiene
  // señal (02/12/2026). Antes se aceptaba, mandaba el taxi al golfo de Guinea
  // y renovaba su «última ubicación», así que ni el panel lo marcaba sin
  // señal ni se le cerraba el turno por inactividad. Se rechaza sin tocar nada.
  point: pointSchema.refine((p) => !(p.lat === 0 && p.lng === 0), { message: 'Posición 0,0 no válida' }),
  accuracyMeters: z.number().int().min(0).max(5000).optional(),
  // Lo que mide el GPS del teléfono (15/12/2026), solo para orientar el carro
  // del mapa. Un valor raro se ignora: no puede costar la posición.
  speedMps: z.number().min(0).max(100).optional().catch(undefined),
  headingDegrees: z.number().min(0).max(360).optional().catch(undefined),
  rideId: z.string().uuid().optional(),
});

const shiftSchema = z.object({ plate: z.string().min(5).max(10) });

const pantallaSchema = z.object({ visible: z.boolean() });

/** Endpoints de la PWA del conductor sobre su turno y su posición. */
@Controller('v1/driver')
@UseGuards(DriverGuard)
export class FleetController {
  constructor(
    private readonly fleet: FleetService,
    private readonly realtime: RealtimeGateway,
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
  ) {}

  @Post('shift/open')
  async openShift(
    @Req() request: FastifyRequest,
    @Body(zodBody(shiftSchema)) body: z.infer<typeof shiftSchema>,
  ) {
    const driver = requireDriver(request);
    const turno = await this.anotarSiNoPermitido(request, body.plate, () => this.fleet.openShift(driver.id, body.plate));
    await this.anotar(request, `Abrió turno en el móvil ${turno.plate}`, { movil: turno.plate });
    return turno;
  }

  /**
   * Los vehículos que puede manejar, para que la PWA los ofrezca al abrir
   * turno o cambiar de carro en vez de hacerle escribir la placa.
   */
  @Get('vehicles')
  async vehiculos(@Req() request: FastifyRequest) {
    return this.fleet.vehiculosPermitidos(requireDriver(request).id);
  }

  /**
   * Cambiar de carro: el mismo conductor pasa a otro móvil sin volver a
   * entrar. Cierra el turno del carro de antes y abre el del nuevo en una
   * sola llamada (17/11/2026).
   */
  @Post('shift/switch')
  async switchVehicle(
    @Req() request: FastifyRequest,
    @Body(zodBody(shiftSchema)) body: z.infer<typeof shiftSchema>,
  ) {
    const driver = requireDriver(request);
    const antes = await this.fleet.placaDelTurno(driver.id);
    const turno = await this.anotarSiNoPermitido(request, body.plate, () =>
      this.fleet.switchVehicle(driver.id, body.plate),
    );
    await this.anotar(
      request,
      antes ? `Cambió de carro: del móvil ${antes} al ${turno.plate}` : `Cambió de carro: al móvil ${turno.plate}`,
      { antes, movil: turno.plate },
    );
    return turno;
  }

  /**
   * Cambiar de conductor: quien entrega el celular sale de él. Se cierra su
   * turno y su sesión en este teléfono, y el que llega entra con su propio
   * código y PIN (17/11/2026).
   */
  @Post('logout')
  async logout(@Req() request: FastifyRequest) {
    const driver = requireDriver(request);
    const placa = await this.fleet.placaDelTurno(driver.id);
    await this.fleet.salirDelCelular(driver.id);
    await this.identity.revocarDispositivo(driver.deviceId);
    await this.realtime.cerrarSesionDe(driver.id, driver.deviceId, 'Saliste de este celular.').catch(() => undefined);
    await this.anotar(
      request,
      placa
        ? `Cerró turno en el móvil ${placa} y salió del celular (cambio de conductor)`
        : 'Salió del celular (cambio de conductor)',
      { movil: placa },
    );
    return { ok: true };
  }

  /**
   * La bitácora del conductor (17/11/2026): entrar, abrir y cerrar turno,
   * cambiar de carro y de conductor. La placa va dentro del texto porque la
   * página de Auditoría muestra la acción y el código, nada más.
   */
  private async anotar(request: FastifyRequest, action: string, after?: Record<string, unknown>): Promise<void> {
    const driver = requireDriver(request);
    await this.audit.record({
      actorId: driver.id,
      actorName: driver.name,
      role: 'conductor',
      action,
      entity: 'drivers',
      entityId: driver.code,
      after: after ?? null,
      ip: request.ip,
    });
  }

  /**
   * Un intento con un vehículo no permitido queda en la bitácora antes de
   * devolver el error (18/11/2026): es justo el caso que esta regla vigila, y
   * la oficina tiene que poder ver quién lo intentó y con qué placa.
   */
  private async anotarSiNoPermitido<T>(request: FastifyRequest, plate: string, abrir: () => Promise<T>): Promise<T> {
    try {
      return await abrir();
    } catch (error) {
      if (error instanceof AppError && error.code === 'VEHICLE_NOT_ALLOWED') {
        const movil = plate.trim().toUpperCase();
        await this.anotar(request, `Intentó tomar el móvil ${movil}, que no tiene permitido`, { movil });
      }
      throw error;
    }
  }

  @Post('shift/close')
  async closeShift(@Req() request: FastifyRequest) {
    const driver = requireDriver(request);
    // Con una carrera tomada el turno no se cierra (17/11/2026): el conductor
    // quedaba fuera de turno con el cliente esperando, y al terminar volvía a
    // «disponible» sin turno.
    if (await this.fleet.tieneCarreraActiva(driver.id)) {
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cerrar el turno.');
    }
    const placa = await this.fleet.placaDelTurno(driver.id);
    // Tomó una carrera entre la comprobación de arriba y el cierre.
    if (!(await this.fleet.closeShift(driver.id, undefined, 'conductor'))) {
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cerrar el turno.');
    }
    // Cerrar sin turno abierto (un reintento de la cola) no se anota dos veces.
    if (placa) await this.anotar(request, `Cerró turno en el móvil ${placa}`, { movil: placa });
    return { ok: true };
  }

  /**
   * Pausa del turno: el conductor sigue en turno pero deja de recibir
   * ofertas. Es una ruta propia y no un `PATCH` del turno porque el conductor
   * no elige un estado, pulsa un botón; y porque así la cola de la PWA la
   * puede reenviar tal cual cuando vuelve la señal.
   */
  @Post('shift/pause')
  async pauseShift(@Req() request: FastifyRequest) {
    await this.fleet.pauseShift(requireDriver(request).id);
    return { ok: true };
  }

  /**
   * «Ocupado» (15/12/2026): lleva un pasajero que consiguió por su cuenta. Deja
   * de recibir carreras igual que en pausa, pero la oficina lo ve trabajando.
   * Se sale con `shift/resume`, igual que de la pausa.
   */
  @Post('shift/ocupado')
  async marcarOcupado(@Req() request: FastifyRequest) {
    await this.fleet.marcarOcupado(requireDriver(request).id);
    return { ok: true };
  }

  @Post('shift/resume')
  async resumeShift(@Req() request: FastifyRequest) {
    await this.fleet.resumeShift(requireDriver(request).id);
    return { ok: true };
  }

  /**
   * Posición del conductor. Es con diferencia el endpoint más llamado de la
   * API —62 taxis cada `POSITION_REPORT_*`, que por defecto son dos
   * segundos: unas 31 peticiones por segundo—, así que no escribe en
   * Postgres en cada llamada: Redis guarda la última, el socket la reparte
   * al panel al instante y el muestreo decide cuándo persistir (§6).
   */
  /** Los taxis conectados, para el mapa del conductor (12/12/2026). Se pide cada 10 s con el mapa abierto. */
  @Get('mapa')
  async mapa(@Req() request: FastifyRequest) {
    return this.fleet.mapaDeTaxis(requireDriver(request).id);
  }

  @Post('position')
  async position(
    @Req() request: FastifyRequest,
    @Body(zodBody(positionSchema)) body: z.infer<typeof positionSchema>,
  ) {
    const driver = requireDriver(request);
    const { rumbo } = await this.fleet.recordPosition(driver.id, body.point, {
      rideId: body.rideId,
      accuracyMeters: body.accuracyMeters,
      speedMps: body.speedMps,
      headingDegrees: body.headingDegrees,
    });
    this.realtime.driverMoved(driver.id, body.point.lat, body.point.lng, rumbo);
    return { ok: true };
  }

  /**
   * La PWA salió de la pantalla o volvió a ella (04/12/2026): el panel dice
   * «App en segundo plano» en vez de «Sin señal de GPS». Ver
   * `FleetService.marcarPantalla`.
   */
  @Post('pantalla')
  async pantalla(
    @Req() request: FastifyRequest,
    @Body(zodBody(pantallaSchema)) body: z.infer<typeof pantallaSchema>,
  ) {
    await this.fleet.marcarPantalla(requireDriver(request).id, body.visible);
    return { ok: true };
  }
}

function requireDriver(request: FastifyRequest) {
  if (!request.driver) throw new AppError('UNAUTHORIZED', 'Sin conductor en la petición');
  return request.driver;
}
