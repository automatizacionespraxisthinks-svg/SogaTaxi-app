import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MOTIVOS_DEL_CLIENTE, pedidoDelClienteSchema, pointSchema, registroDelClienteSchema } from '@tax/shared';
import { IdempotencyInterceptor } from '../../common/idempotency.interceptor';
import { zodBody } from '../../common/zod.pipe';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { subscriptionSchema } from '../push/push.controller';
import { ClienteGuard } from './cliente.guard';
import { ClienteService } from './cliente.service';

const buscarSchema = z.object({ texto: z.string().trim().min(3).max(120) });
const puntoSchema = z.object({ punto: pointSchema });
const cancelarSchema = z.object({ motivo: z.enum(MOTIVOS_DEL_CLIENTE) });
const viajesSchema = z.object({ vivos: z.enum(['1']).optional() });
const bloqueoSchema = z.object({ bloqueado: z.boolean() });

/** El registro y el viaje compartido: lo único que se abre sin sesión. */
@Controller('v1/cliente')
export class ClientePublicoController {
  constructor(private readonly clientes: ClienteService) {}

  @Post('registro')
  registrar(@Req() request: FastifyRequest, @Body(zodBody(registroDelClienteSchema)) body: z.output<typeof registroDelClienteSchema>) {
    return this.clientes.registrar(body, request.ip);
  }

  @Get('compartido/:enlace')
  compartido(@Param('enlace') enlace: string) {
    return this.clientes.compartido(enlace);
  }
}

/** La aplicación del cliente, con su sesión (15/12/2026). */
@Controller('v1/cliente')
@UseGuards(ClienteGuard)
export class ClienteController {
  constructor(private readonly clientes: ClienteService) {}

  @Get('cuenta')
  cuenta(@Req() request: FastifyRequest) {
    return this.clientes.cuenta(request.cliente!);
  }

  @Delete('cuenta')
  @HttpCode(204)
  borrar(@Req() request: FastifyRequest) {
    return this.clientes.borrarCuenta(request.cliente!);
  }

  @Post('salir')
  @HttpCode(204)
  salir(@Req() request: FastifyRequest) {
    return this.clientes.cerrarSesion(request.cliente!.id);
  }

  /** Va por POST: lo que escribe es una dirección y no debe quedar en la URL. */
  @Post('buscar')
  @HttpCode(200)
  async buscar(@Req() request: FastifyRequest, @Body(zodBody(buscarSchema)) body: z.infer<typeof buscarSchema>) {
    return { lugares: await this.clientes.buscar(request.cliente!, body.texto, request.ip) };
  }

  @Post('direccion')
  @HttpCode(200)
  direccion(@Req() request: FastifyRequest, @Body(zodBody(puntoSchema)) body: z.infer<typeof puntoSchema>) {
    return this.clientes.direccionDe(request.cliente!, body.punto, request.ip);
  }

  @Get('viajes')
  async viajes(@Req() request: FastifyRequest, @Query(zodBody(viajesSchema)) query: z.infer<typeof viajesSchema>) {
    return { viajes: await this.clientes.viajes(request.cliente!, query.vivos === '1') };
  }

  /** Con la clave de idempotencia, perder la respuesta y repetir no manda dos taxis. */
  @Post('viajes')
  @UseInterceptors(IdempotencyInterceptor)
  async pedir(@Req() request: FastifyRequest, @Body(zodBody(pedidoDelClienteSchema)) body: z.output<typeof pedidoDelClienteSchema>) {
    return { viajes: await this.clientes.pedir(request.cliente!, body, request.ip) };
  }

  @Post('viajes/:rideId/cancelar')
  @HttpCode(200)
  async cancelar(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(cancelarSchema)) body: z.infer<typeof cancelarSchema>,
  ) {
    return { viajes: await this.clientes.cancelar(request.cliente!, rideId, body.motivo, request.ip) };
  }

  @Get('viajes/:rideId/cancelacion')
  antesDeCancelar(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    return this.clientes.antesDeCancelar(request.cliente!, rideId);
  }

  @Put('avisos')
  @HttpCode(204)
  avisos(@Req() request: FastifyRequest, @Body(zodBody(subscriptionSchema)) body: z.infer<typeof subscriptionSchema>) {
    return this.clientes.guardarAvisos(request.cliente!.id, body);
  }
}

/** Desde la ficha de una carrera pedida por la aplicación: bloquear ese celular. */
@Controller('v1/admin/clientes-app')
@UseGuards(SessionGuard)
export class ClientesAppController {
  constructor(private readonly clientes: ClienteService) {}

  @Get(':id')
  @RequierePermiso('clientes.marcar')
  estado(@Param('id', ParseUUIDPipe) id: string) {
    return this.clientes.estaBloqueado(id);
  }

  @Put(':id/bloqueo')
  @RequierePermiso('clientes.marcar')
  bloquear(
    @Req() request: FastifyRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zodBody(bloqueoSchema)) body: z.infer<typeof bloqueoSchema>,
  ) {
    const user = request.user!;
    return this.clientes.bloquear(id, body.bloqueado, { kind: 'operator', id: user.id, name: user.name, role: user.role, ip: request.ip });
  }

  @Delete(':id/suspension')
  @HttpCode(204)
  @RequierePermiso('clientes.marcar')
  quitarSuspension(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    const user = request.user!;
    return this.clientes.quitarSuspension(id, { kind: 'operator', id: user.id, name: user.name, role: user.role, ip: request.ip });
  }
}
