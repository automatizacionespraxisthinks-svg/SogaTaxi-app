import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { idsDeMensajesSchema, mensajeATodosSchema, mensajeDeLaOficinaSchema, mensajeDelConductorSchema } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { DriverGuard, RequierePermiso, SessionGuard } from '../identity/guards';
import type { AdminActor } from './fleet-admin.service';
import { MensajesService } from './mensajes.service';

function conductorDe(request: FastifyRequest) {
  if (!request.driver) throw new AppError('UNAUTHORIZED', 'Sin conductor en la petición');
  return request.driver;
}

function actorDe(request: FastifyRequest): AdminActor {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

/**
 * Los mensajes desde la aplicación del conductor (02/12/2026). El conductor
 * es siempre el de la credencial: ninguna ruta recibe un id de conductor.
 */
@Controller('v1/driver/messages')
@UseGuards(DriverGuard)
export class MensajesDelConductorController {
  constructor(private readonly mensajes: MensajesService) {}

  @Get()
  lista(@Req() request: FastifyRequest) {
    return this.mensajes.paraElConductor(conductorDe(request).id);
  }

  @Post()
  enviar(@Req() request: FastifyRequest, @Body(zodBody(mensajeDelConductorSchema)) body: z.infer<typeof mensajeDelConductorSchema>) {
    return this.mensajes.delConductor(conductorDe(request).id, body);
  }

  /** La aplicación los recibió. */
  @Post('recibidos')
  recibidos(@Req() request: FastifyRequest, @Body(zodBody(idsDeMensajesSchema)) body: z.infer<typeof idsDeMensajesSchema>) {
    return this.mensajes.confirmar(conductorDe(request).id, body.ids, false);
  }

  /** Se mostraron en pantalla. */
  @Post('leidos')
  leidos(@Req() request: FastifyRequest, @Body(zodBody(idsDeMensajesSchema)) body: z.infer<typeof idsDeMensajesSchema>) {
    return this.mensajes.confirmar(conductorDe(request).id, body.ids, true);
  }
}

/** Los mensajes y las novedades de turno desde el panel (02/12/2026). */
@Controller('v1/admin')
@UseGuards(SessionGuard)
export class MensajesDeLaOficinaController {
  constructor(private readonly mensajes: MensajesService) {}

  /** Inicios y cierres de turno: lo ve quien entra al panel, como la flota. */
  @Get('turnos/novedades')
  novedades() {
    return this.mensajes.novedadesDeTurno();
  }

  @Get('mensajes')
  @RequierePermiso('mensajes.conductores')
  conversaciones() {
    return this.mensajes.conversaciones();
  }

  /** A cuántos llegaría un mensaje a varios, y los envíos anteriores con cuántos lo leyeron. */
  @Get('mensajes/a-todos')
  @RequierePermiso('mensajes.conductores')
  difusiones() {
    return this.mensajes.difusiones();
  }

  @Post('mensajes/a-todos')
  @RequierePermiso('mensajes.conductores')
  aTodos(@Req() request: FastifyRequest, @Body(zodBody(mensajeATodosSchema)) body: z.infer<typeof mensajeATodosSchema>) {
    return this.mensajes.aTodos(body, actorDe(request));
  }

  @Get('mensajes/:driverId')
  @RequierePermiso('mensajes.conductores')
  conversacion(@Param('driverId', ParseUUIDPipe) driverId: string) {
    return this.mensajes.conversacion(driverId);
  }

  @Post('mensajes/:driverId')
  @RequierePermiso('mensajes.conductores')
  enviar(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Body(zodBody(mensajeDeLaOficinaSchema)) body: z.infer<typeof mensajeDeLaOficinaSchema>,
  ) {
    return this.mensajes.deLaOficina(driverId, body, actorDe(request));
  }

  @Post('mensajes/:driverId/leidos')
  @RequierePermiso('mensajes.conductores')
  leidos(@Param('driverId', ParseUUIDPipe) driverId: string) {
    return this.mensajes.leidaPorLaOficina(driverId);
  }
}
