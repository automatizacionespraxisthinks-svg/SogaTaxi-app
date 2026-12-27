import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Put,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  MEDIOS_DE_PAGO_ACEPTADOS,
  RIDE_STATUSES,
  SERVICIOS,
  VEHICLE_TYPES,
  cambiarReservaSchema,
  crearCarreraOficinaSchema,
  pointSchema,
  telefonoColombiano,
  type MedioDePago,
  type RideStatus,
  MAX_CARRERAS_ACTIVAS,
} from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { IdempotencyInterceptor } from '../../common/idempotency.interceptor';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { LINEA_OFICINA, RidesService, type Actor } from './rides.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { FotosService } from './fotos.service';

const ubicarSchema = z.object({ text: z.string().trim().min(3).max(200) });
const direccionDePuntoSchema = z.object({ point: pointSchema });
const vistaDelDespachoSchema = z.object({
  point: pointSchema,
  nivel: z.enum(['exacta', 'verificada', 'confiable', 'aproximada', 'en_duda']).nullish(),
  vehicleType: z.enum(VEHICLE_TYPES).optional(),
  medioPago: z.enum(MEDIOS_DE_PAGO_ACEPTADOS).nullish(),
  servicio: z.enum(SERVICIOS).nullish(),
});

const clienteSchema = z.object({
  telefono: z
    .string()
    .trim()
    .transform((v) => telefonoColombiano(v))
    .refine((v) => /^\+\d{8,15}$/.test(v), 'Escriba el celular completo'),
});

/** La nota de la oficina sobre un cliente. Vacía, la borra. */
const notaSchema = clienteSchema.extend({
  nota: z.string().trim().max(500, 'La nota no puede pasar de 500 caracteres'),
});

const listQuerySchema = z.object({
  status: z
    .string()
    .optional()
    .transform((value) =>
      value
        ?.split(',')
        .filter((s): s is RideStatus => RIDE_STATUSES.includes(s as RideStatus)),
    ),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  /** Días de Sogamoso, `AAAA-MM-DD`, los dos incluidos. */
  desde: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    // Que exista: «2027-02-30» llegaba a Postgres y respondía un error 500.
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Esa fecha no existe').optional(),
  hasta: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    // Que exista: «2027-02-30» llegaba a Postgres y respondía un error 500.
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Esa fecha no existe').optional(),
  q: z.string().trim().max(80).optional(),
  /** Solo las que registró esta persona de la oficina. */
  creadaPor: z.string().uuid().optional(),
  /** Sin los teléfonos ni los conductores marcados como de prueba. */
  sinPruebas: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

const cancelSchema = z.object({ reason: z.string().min(3, 'El motivo es obligatorio').max(300) });
const finalizarSchema = z.object({
  motivo: z.string().trim().min(3, 'Diga por qué la finaliza la oficina').max(300),
  /** El taxi que la operadora tenía en pantalla al confirmar. */
  driverId: z.string().uuid().nullish(),
  /** El estado que la operadora veía: si el conductor avanzó mientras tanto, no se termina. */
  estado: z.enum(['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS']).nullish(),
});
const assignSchema = z.object({ driverId: z.string().uuid() });
/**
 * El medio de pago nuevo: el exacto (`medioPago`) o, de un cliente sin
 * actualizar, la marca de antes (`pagoElectronico`).
 */
const pagoSchema = z
  .object({
    pagoElectronico: z.boolean().optional(),
    medioPago: z.enum(MEDIOS_DE_PAGO_ACEPTADOS).optional(),
  })
  .refine((v) => v.medioPago !== undefined || v.pagoElectronico !== undefined, 'Falta el medio de pago');
const medioDe = (body: { pagoElectronico?: boolean; medioPago?: MedioDePago }): MedioDePago =>
  body.medioPago ?? (body.pagoElectronico ? 'electronico' : 'efectivo');

/**
 * Carreras vistas desde el panel de oficina.
 *
 * Mismos casos de uso que el contrato de n8n, pero autenticados con la sesión
 * de la oficina en vez de la clave de API, y con el actor marcado como
 * `operator`: la máquina de estados permite a un operador cosas que al agente
 * no —reasignar, relanzar— y la bitácora tiene que distinguir quién fue.
 */
@Controller('v1/admin/rides')
@UseGuards(SessionGuard)
export class AdminRidesController {
  constructor(
    private readonly rides: RidesService,
    private readonly dispatch: DispatchService,
    private readonly fotos: FotosService,
  ) {}

  /**
   * Una carrera registrada por la oficina (24/11/2026): el cliente llamó o
   * llegó en persona. Pasa por la misma creación que las de WhatsApp
   * —dirección resuelta con el catálogo o el geocodificador, municipio,
   * cupo por teléfono, bitácora— y se despacha por oleadas: el conductor la
   * recibe y la acepta igual que cualquier otra. Queda con la línea
   * «Oficina» y con la operadora como actor.
   */
  @Post()
  @RequierePermiso('carreras.crear')
  // Si se pierde la respuesta y la operadora repite (03/12/2026), no sale
  // una segunda carrera: el panel manda la misma clave con el mismo pedido.
  @UseInterceptors(IdempotencyInterceptor)
  crear(
    @Req() request: FastifyRequest,
    @Body(zodBody(crearCarreraOficinaSchema)) body: z.infer<typeof crearCarreraOficinaSchema>,
  ) {
    // `otroTaxi`: el cliente ya tiene una carrera y pide uno más. La carrera
    // nueva se numera después de las que tiene, que es lo que le permite
    // convivir con ellas; sin eso, la base rechaza la segunda.
    const { otroTaxi, reserva, movil, ...pedido } = body;
    // Escoger el móvil es despachar: pide el mismo permiso que asignarla.
    if (movil && !request.user?.permissions.includes('carreras.despachar')) {
      throw new AppError('FORBIDDEN', 'Su rol no puede escoger el móvil de una carrera');
    }
    return this.rides.create(
      { ...pedido, numeroEnPedido: otroTaxi ? Math.min(otroTaxi + 1, MAX_CARRERAS_ACTIVAS) : 1, line: LINEA_OFICINA },
      operator(request),
      // Reserva (02/12/2026): queda guardada y se lanza sola a su hora.
      reserva ? { reserva: { para: new Date(reserva.para), anticipacionMin: reserva.anticipacionMin } } : { movil },
    );
  }

  /**
   * Dónde queda la dirección que la operadora está escribiendo, para que el
   * mapa de «Nueva carrera» la muestre con los taxis del sector antes de
   * crear nada. `null` si Google no la ubica: no es un error, la carrera se
   * puede crear igual.
   */
  @Post('ubicar')
  @HttpCode(200)
  @RequierePermiso('carreras.crear')
  async ubicar(@Body(zodBody(ubicarSchema)) body: z.infer<typeof ubicarSchema>) {
    return { hallada: await this.rides.ubicarParaLaOficina(body.text) };
  }

  /**
   * Qué dirección tiene el punto que la operadora marcó en el mapa, para
   * llenar el campo vacío de «Nueva carrera» (30/11/2026). `direccion` nula
   * si el mapa no tiene una calle ahí: no es un error.
   */
  @Post('direccion-de-punto')
  @HttpCode(200)
  @RequierePermiso('carreras.crear')
  direccionDePunto(@Body(zodBody(direccionDePuntoSchema)) body: z.infer<typeof direccionDePuntoSchema>) {
    return this.rides.direccionParaLaOficina(body.point);
  }

  /**
   * A quién le va a llegar la carrera en ese punto si se crea ahora
   * (14/12/2026): el orden del despacho por turnos, sin ofrecer nada. Para
   * el cuadro negro del mapa de «Nueva carrera».
   */
  @Post('vista-del-despacho')
  @HttpCode(200)
  @RequierePermiso('carreras.crear')
  vistaDelDespacho(@Body(zodBody(vistaDelDespachoSchema)) body: z.infer<typeof vistaDelDespachoSchema>) {
    return this.dispatch.vistaPrevia(body.point, body);
  }

  /** El cliente que llama, por su celular: nombre y últimas recogidas. */
  @Post('cliente')
  @HttpCode(200)
  @RequierePermiso('carreras.crear')
  async cliente(@Body(zodBody(clienteSchema)) body: z.infer<typeof clienteSchema>) {
    return { cliente: await this.rides.clienteParaLaOficina(body.telefono) };
  }

  /** Guarda la nota de la oficina sobre ese cliente; no hace falta crearle una carrera. */
  @Put('cliente/nota')
  @RequierePermiso('carreras.crear')
  guardarNota(@Req() request: FastifyRequest, @Body(zodBody(notaSchema)) body: z.infer<typeof notaSchema>) {
    return this.rides.guardarNotaDelCliente(body.telefono, body.nota, operator(request));
  }

  @Get()
  list(@Query(zodBody(listQuerySchema)) query: z.infer<typeof listQuerySchema>) {
    return this.rides.list(query.status, query.limit, { desde: query.desde, hasta: query.hasta, q: query.q, creadaPor: query.creadaPor, sinPruebas: query.sinPruebas });
  }

  @Get(':rideId')
  async detail(@Param('rideId', ParseUUIDPipe) rideId: string) {
    // La nota del cliente solo aquí: la API pública comparte `detail`.
    const [carrera, notaDelCliente] = await Promise.all([
      this.rides.detail(rideId),
      this.rides.notaDelClienteDeLaCarrera(rideId),
    ]);
    return { ...carrera, notaDelCliente };
  }

  /** La foto del lugar, para la ficha de la carrera. */
  @Get(':rideId/photo')
  async photo(@Param('rideId', ParseUUIDPipe) rideId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const foto = await this.fotos.leer(rideId);
    if (!foto) throw new AppError('NOT_FOUND', 'Esta carrera no tiene foto');
    void reply.header('content-type', foto.mimeType).header('cache-control', 'private, no-store');
    return foto.content;
  }

  /** Efectivo o pago electrónico; con la carrera buscando o asignada, ver `RidesService.cambiarMedioDePago` (03/12/2026). */
  @Patch(':rideId/payment')
  @RequierePermiso('carreras.corregir')
  cambiarMedioDePago(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(pagoSchema)) body: z.infer<typeof pagoSchema>,
  ) {
    return this.rides.cambiarMedioDePago(rideId, medioDe(body), operator(request));
  }

  @Post(':rideId/cancel')
  @RequierePermiso('carreras.cancelar')
  cancel(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.rides.cancel(rideId, body.reason, operator(request));
  }

  /** Finaliza una carrera en curso que el conductor no pudo cerrar (03/12/2026). */
  @Post(':rideId/finalizar')
  @RequierePermiso('carreras.cancelar')
  finalizar(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(finalizarSchema)) body: z.infer<typeof finalizarSchema>,
  ) {
    return this.rides.finalizarPorLaOficina(rideId, body.motivo.trim(), operator(request), body.driverId ?? undefined, body.estado ?? undefined);
  }

  /** Cambia la hora de una reserva que todavía no se ha lanzado. */
  @Patch(':rideId/reserva')
  @RequierePermiso('carreras.crear')
  cambiarReserva(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(cambiarReservaSchema)) body: z.infer<typeof cambiarReservaSchema>,
  ) {
    return this.rides.cambiarReserva(
      rideId,
      { para: new Date(body.para), anticipacionMin: body.anticipacionMin },
      operator(request),
    );
  }

  /** «Buscar taxi ya»: lanza la reserva sin esperar a su hora. */
  @Post(':rideId/reserva/lanzar')
  @HttpCode(200)
  @RequierePermiso('carreras.despachar')
  lanzarReserva(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    return this.rides.lanzarReserva(rideId, operator(request));
  }

  /** Relanzar el despacho desde la oleada 1 (§5.3). */
  @Post(':rideId/redispatch')
  @RequierePermiso('carreras.despachar')
  async redispatch(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    await this.dispatch.redispatch(rideId, operator(request));
    return { ok: true };
  }

  /** Asignación manual a un conductor concreto (RF-41). */
  @Post(':rideId/assign')
  @RequierePermiso('carreras.despachar')
  assign(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(assignSchema)) body: z.infer<typeof assignSchema>,
  ) {
    return this.dispatch.assignManually(rideId, body.driverId, operator(request));
  }
}

function operator(request: FastifyRequest): Actor {
  const user = request.user;
  if (!user) throw new AppError('UNAUTHORIZED', 'Sin usuario en la petición');
  return { kind: 'operator', name: user.name, id: user.id, role: user.role, ip: request.ip };
}
