import { Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../common/problem';
import { DriverGuard, RequierePermiso, SessionGuard } from '../identity/guards';
import { TurnosService } from './turnos.service';

/**
 * Los turnos, para la aplicación del conductor (etapa 2, 11/12/2026): ve su
 * puesto y cuántos hay en cada cola, sin nombres; se enturna estando dentro
 * del barrio y sale cuando quiera.
 */
@Controller('v1/driver/turno')
@UseGuards(DriverGuard)
export class TurnosDelConductorController {
  constructor(private readonly turnos: TurnosService) {}

  @Get()
  ver(@Req() request: FastifyRequest) {
    return this.turnos.paraElConductor(conductorDe(request).id);
  }

  /** Enturnarse en la cola del sitio donde está parado: la elige el GPS, no él. */
  @Post('entrar')
  entrar(@Req() request: FastifyRequest) {
    return this.turnos.entrar(conductorDe(request).id);
  }

  @Post('salir')
  async salir(@Req() request: FastifyRequest) {
    const { id } = conductorDe(request);
    await this.turnos.sacar(id, 'salio');
    return this.turnos.paraElConductor(id);
  }
}

/**
 * Las colas, para la oficina: quién ocupa cada puesto y lo que pasó hoy. La
 * oficina no mueve puestos; solo puede sacar a alguien, sin sanción y con
 * registro de quién lo hizo.
 */
@Controller('v1/admin/colas')
@UseGuards(SessionGuard)
export class TurnosDeLaOficinaController {
  constructor(private readonly turnos: TurnosService) {}

  @Get()
  @RequierePermiso('zonas.ver')
  resumen() {
    return this.turnos.paraElPanel();
  }

  @Get(':colaId')
  @RequierePermiso('zonas.ver')
  detalle(@Param('colaId') colaId: string) {
    return this.turnos.detalle(colaId);
  }

  @Post('conductores/:driverId/sacar')
  @RequierePermiso('carreras.despachar')
  async sacar(@Req() request: FastifyRequest, @Param('driverId', ParseUUIDPipe) driverId: string) {
    const user = request.user!;
    if (await this.turnos.tieneOfertaViva(driverId)) {
      throw new AppError('DRIVER_BUSY', 'Le está sonando una oferta: espere a que la responda.');
    }
    const cola = await this.turnos.sacar(driverId, 'sacado', {
      actor: { id: user.id, name: user.name, role: user.role, ip: request.ip },
    });
    if (!cola) throw new AppError('NOT_FOUND', 'Ese conductor ya no está en ninguna cola.');
    return this.turnos.detalle(cola);
  }
}

function conductorDe(request: FastifyRequest) {
  if (!request.driver) throw new AppError('UNAUTHORIZED', 'Sin conductor en la petición');
  return request.driver;
}
