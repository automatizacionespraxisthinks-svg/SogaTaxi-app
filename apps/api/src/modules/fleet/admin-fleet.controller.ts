import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CAPACIDADES, VEHICLE_TYPES, fechaIsoValida, suspensionSchema, type Suspension } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { FleetService, soloParaOperacion } from './fleet.service';
import { FleetAdminService, type AdminActor } from './fleet-admin.service';

const nuevoConductorSchema = z.object({
  // El código es lo que el conductor teclea cada mañana: corto y numérico.
  code: z.string().trim().min(1).max(10).regex(/^[0-9]+$/, 'El código es numérico'),
  name: z.string().trim().min(3).max(120),
  phone: z.string().trim().regex(/^\+\d{8,15}$/, 'Teléfono en formato E.164, por ejemplo +573001234567'),
  /** La cédula, si se tiene a mano al darlo de alta; se puede completar después. */
  cedula: z.string().trim().regex(/^\d{6,10}$/, 'La cédula son entre 6 y 10 dígitos, sin puntos').optional(),
  /** Los vehículos que podrá manejar (18/11/2026); es lo que manda el panel. */
  vehicleIds: z.array(z.string().uuid()).max(100).optional(),
  /** La forma de antes: una placa que crea el vehículo si no existe. */
  plate: z.string().trim().min(5).max(10).optional(),
  vehicleType: z.enum(VEHICLE_TYPES).optional(),
}).refine((v) => (v.vehicleIds?.length ?? 0) > 0 || Boolean(v.plate), {
  message: 'Elija al menos un vehículo que pueda manejar',
  path: ['vehicleIds'],
});

const vehiculosPermitidosSchema = z.object({
  vehicleIds: z.array(z.string().uuid()).max(100),
  /**
   * Los que tenía al abrir el editor (05/12/2026). Con ellos solo se aplica lo
   * que la oficina cambió, y no se deshace lo que otro guardó mientras tanto
   * (por ejemplo, desde la ficha del vehículo).
   */
  antes: z.array(z.string().uuid()).max(100).optional(),
});

const nuevoVehiculoSchema = z.object({
  plate: z.string().trim().min(5, 'La placa tiene al menos 5 caracteres').max(10),
  internalNumber: z.string().trim().max(10).optional(),
  type: z.enum(VEHICLE_TYPES).default('sedan'),
  capacity: z.number().int().min(1).max(20).optional(),
});

/** `AAAA-MM-DD` que existe de verdad; nula borra la fecha. */
const fecha = z.string().refine(fechaIsoValida, 'Esa fecha no existe: va como AAAA-MM-DD');
/** Valores de campos adicionales, por id del campo. */
const extraSchema = z.record(z.string().uuid(), z.string().max(200));

const cambiosVehiculoSchema = z
  .object({
    plate: z.string().trim().min(5, 'La placa tiene al menos 5 caracteres').max(10).optional(),
    internalNumber: z.string().trim().max(10).nullable().optional(),
    type: z.enum(VEHICLE_TYPES).optional(),
    capacity: z.number().int().min(1).max(20).optional(),
    active: z.boolean().optional(),
    brand: z.string().trim().max(60).nullable().optional(),
    modelYear: z.number().int().min(1980).max(2035).nullable().optional(),
    ownerName: z.string().trim().max(120).nullable().optional(),
    ownerPhone: z.string().trim().regex(/^\+\d{8,15}$/, 'Celular con indicativo: +573001234567').nullable().optional(),
    soatNumber: z.string().trim().max(40).nullable().optional(),
    rtoNumber: z.string().trim().max(40).nullable().optional(),
    fuel: z.string().trim().max(30).nullable().optional(),
    engineNumber: z.string().trim().max(40).nullable().optional(),
    chassisNumber: z.string().trim().max(40).nullable().optional(),
    weightKg: z.number().int().min(300).max(10_000).nullable().optional(),
    registeredOn: fecha.nullable().optional(),
    ownerCedula: z.string().trim().regex(/^\d{6,10}$/, 'La cédula son entre 6 y 10 dígitos, sin puntos').nullable().optional(),
    soatExpiresOn: fecha.nullable().optional(),
    rtoExpiresOn: fecha.nullable().optional(),
    extra: extraSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'No hay nada que cambiar');

/** El rol en un vehículo: el conductor titular o un relevador (04/12/2026). */
const rolEnVehiculoSchema = z.object({ role: z.enum(['conductor', 'relevador']) });

/** Solo lo que cambió (05/12/2026): a quién se quita, a quién se agrega y a quién se le cambia el rol. */
const conConRol = z.array(z.object({ driverId: z.string().uuid(), role: z.enum(['conductor', 'relevador']) })).max(50).default([]);
const conductoresDelVehiculoSchema = z.object({
  quitar: z.array(z.string().uuid()).max(50).default([]),
  agregar: conConRol,
  roles: conConRol,
});

const cambiosSchema = z
  .object({
    /** El código con el que se le conoce (04/12/2026): numérico y sin repetir. */
    code: z.string().trim().min(1).max(10).regex(/^[0-9]+$/, 'El código es numérico').optional(),
    name: z.string().trim().min(3).max(120).optional(),
    phone: z.string().trim().regex(/^\+\d{8,15}$/).optional(),
    active: z.boolean().optional(),
    /** Cuenta con la que el equipo prueba: no cuenta en Reportes sin pruebas. */
    esPrueba: z.boolean().optional(),
    /** Recibe pagos electrónicos: solo a estos les llegan esas carreras. */
    aceptaPagoElectronico: z.boolean().optional(),
    /** Medios de pago que recibe y servicios que presta: la lista completa. */
    capacidades: z.array(z.enum(CAPACIDADES)).max(CAPACIDADES.length).optional(),
    /** Las que tenía al abrir la ficha (05/12/2026): con ellas solo se aplica lo que se marcó o desmarcó. */
    capacidadesAntes: z.array(z.enum(CAPACIDADES)).max(CAPACIDADES.length).optional(),
    cedula: z.string().trim().regex(/^\d{6,10}$/, 'La cédula son entre 6 y 10 dígitos, sin puntos').optional(),
    licenseExpiresOn: fecha.nullable().optional(),
    licenseRestriction: z.string().trim().max(120).nullable().optional(),
    licenseNumber: z.string().trim().max(40).nullable().optional(),
    licenseCategory: z.string().trim().max(10).nullable().optional(),
    address: z.string().trim().max(160).nullable().optional(),
    birthDate: fecha.nullable().optional(),
    emergencyName: z.string().trim().max(120).nullable().optional(),
    emergencyPhone: z.string().trim().regex(/^\+\d{8,15}$/, 'Celular con indicativo: +573001234567').nullable().optional(),
    extra: extraSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'No hay nada que cambiar');

const nuevoCampoExtraSchema = z.object({
  entidad: z.enum(['conductor', 'vehiculo']),
  nombre: z.string().trim().min(2, 'Escriba el nombre del campo').max(40),
  tipo: z.enum(['texto', 'numero', 'fecha']).default('texto'),
});
const cambiosCampoExtraSchema = z
  .object({ nombre: z.string().trim().min(2).max(40).optional(), activo: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'No hay nada que cambiar');

const eliminarSchema = z.object({
  motivo: z.string().trim().min(5, 'Escriba el motivo (al menos 5 letras)').max(300),
  /** El código del conductor, escrito a mano por quien elimina. */
  confirmacion: z.string().trim().min(1, 'Escriba el código del conductor para confirmar').max(10),
});

const eliminarVehiculoSchema = z.object({
  motivo: z.string().trim().min(5, 'Escriba el motivo (al menos 5 letras)').max(300),
  /** La placa del vehículo, escrita a mano por quien elimina. */
  confirmacion: z.string().trim().min(1, 'Escriba la placa del vehículo para confirmar').max(12),
});

function actorDe(request: FastifyRequest): AdminActor {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

/**
 * Flota vista desde el panel: estado y posición en vivo de los 62 taxis, y el
 * mantenimiento de conductores y dispositivos.
 *
 * La lectura la puede hacer cualquier operador —necesita ver la flota para
 * despachar—, pero dar de alta, editar, reiniciar un PIN o revocar un celular
 * son solo de administrador (§8.1). El guardia lo comprueba aquí, del lado del
 * servidor: si estuviera solo en la interfaz, bastaría con saltarse la
 * interfaz.
 */
@Controller('v1/admin/drivers')
@UseGuards(SessionGuard)
export class AdminFleetController {
  constructor(
    private readonly fleet: FleetService,
    private readonly admin: FleetAdminService,
  ) {}

  /**
   * La flota en vivo. La carga también Operación, para el mapa y para asignar
   * a mano, así que no pide `flota.ver`; pero sin ese permiso no lleva los
   * datos propios de Flota —teléfono, licencia, campos adicionales, motivo
   * de suspensión, quién generó el código— (03/12/2026).
   */
  @Get()
  async list(@Req() request: FastifyRequest) {
    const filas = await this.fleet.listWithPositions();
    return request.user!.permissions.includes('flota.ver') ? filas : filas.map(soloParaOperacion);
  }

  /**
   * Qué conductores tienen esta cédula completa; el buscador de Conductores la
   * usa. Pide el mismo permiso que ver la cédula en la ficha.
   */
  @Get('por-cedula')
  @RequierePermiso('conductores.gestionar')
  async porCedula(@Query('c') c?: string) {
    return { ids: await this.admin.idsPorCedula(c ?? '') };
  }

  /**
   * Da de alta un conductor. Devuelve el PIN **una sola vez**: en la base
   * solo queda su hash Argon2, así que si se pierde hay que generar otro.
   */
  @Post()
  @RequierePermiso('conductores.gestionar')
  async create(
    @Req() request: FastifyRequest,
    @Body(zodBody(nuevoConductorSchema)) body: z.infer<typeof nuevoConductorSchema>,
  ) {
    const { id, code, pin } = await this.admin.createDriver(body, actorDe(request));
    return { id, code, pin, aviso: 'Este código no se vuelve a mostrar. Entrégueselo al conductor ahora.' };
  }

  @Patch(':driverId')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async update(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Body(zodBody(cambiosSchema)) body: z.infer<typeof cambiosSchema>,
  ) {
    await this.admin.updateDriver(driverId, body, actorDe(request));
  }

  /**
   * Suspende por unos días (reglamento interno). Reemplaza la suspensión que
   * hubiera; vuelve sola al cumplirse.
   */
  @Post(':driverId/suspension')
  @RequierePermiso('conductores.suspender')
  async suspender(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Body(zodBody(suspensionSchema)) body: Suspension,
  ) {
    const { hasta } = await this.admin.suspender(driverId, body, actorDe(request));
    return { suspendidoHasta: hasta.toISOString() };
  }

  /** Levanta la suspensión antes de que se cumpla. */
  @Delete(':driverId/suspension')
  @RequierePermiso('conductores.suspender')
  @HttpCode(204)
  async levantarSuspension(@Req() request: FastifyRequest, @Param('driverId', ParseUUIDPipe) driverId: string) {
    await this.admin.levantarSuspension(driverId, actorDe(request));
  }

  /** Genera un PIN nuevo y levanta el bloqueo por intentos fallidos. */
  @Post(':driverId/pin')
  @RequierePermiso('conductores.gestionar')
  async resetPin(@Req() request: FastifyRequest, @Param('driverId', ParseUUIDPipe) driverId: string) {
    const { code, pin } = await this.admin.resetPin(driverId, actorDe(request));
    return { code, pin, aviso: 'Este código no se vuelve a mostrar.' };
  }

  /**
   * Los vehículos que puede manejar (18/11/2026). Reemplaza la lista: solo
   * podrá abrir turno o cambiar de carro dentro de ella.
   */
  @Post(':driverId/vehicles')
  @RequierePermiso('conductores.gestionar')
  async fijarVehiculos(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Body(zodBody(vehiculosPermitidosSchema)) body: z.infer<typeof vehiculosPermitidosSchema>,
  ) {
    return this.admin.fijarVehiculos(driverId, body.vehicleIds, actorDe(request), body.antes);
  }

  /**
   * Si es el conductor titular de un vehículo o un relevador (04/12/2026).
   * Un vehículo tiene un solo titular: el que había pasa a relevador.
   */
  @Patch(':driverId/vehicles/:vehicleId')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async rolEnVehiculo(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Param('vehicleId', ParseUUIDPipe) vehicleId: string,
    @Body(zodBody(rolEnVehiculoSchema)) body: z.infer<typeof rolEnVehiculoSchema>,
  ) {
    await this.admin.rolEnVehiculo(driverId, vehicleId, body.role, actorDe(request));
  }

  /**
   * La cédula de un conductor (28/11/2026). No viaja con el listado de la
   * flota, que lo lee cualquier operador cada pocos segundos: se pide aparte,
   * al abrir la ficha, y solo quien puede gestionar conductores.
   */
  @Get(':driverId/cedula')
  @RequierePermiso('conductores.gestionar')
  async cedula(@Req() request: FastifyRequest, @Param('driverId', ParseUUIDPipe) driverId: string) {
    return { cedula: await this.admin.cedulaDe(driverId, actorDe(request)) };
  }

  @Get(':driverId/devices')
  @RequierePermiso('conductores.gestionar')
  async devices(@Param('driverId', ParseUUIDPipe) driverId: string) {
    const rows = await this.admin.listDevices(driverId);
    // La suscripción de push es un secreto del navegador; afuera solo se dice
    // si existe, que es lo único que la oficina necesita saber.
    return rows.map(({ pushSubscription, ...rest }) => ({
      ...rest,
      recibeAvisos: Boolean(pushSubscription),
    }));
  }

  /**
   * Elimina un conductor: baja definitiva y borrado de sus datos personales
   * (ver `FleetAdminService.eliminarDriver`). Pide el motivo y el código del
   * conductor escrito a mano, y queda en la bitácora con quién lo hizo.
   */
  @Post(':driverId/eliminar')
  @RequierePermiso('conductores.eliminar')
  async eliminar(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Body(zodBody(eliminarSchema)) body: z.infer<typeof eliminarSchema>,
  ) {
    return this.admin.eliminarDriver(driverId, body, actorDe(request));
  }

  @Post('devices/:deviceId/revoke')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async revoke(@Req() request: FastifyRequest, @Param('deviceId', ParseUUIDPipe) deviceId: string) {
    await this.admin.revokeDevice(deviceId, actorDe(request));
  }
}

/**
 * Vehículos (18/11/2026): los que se eligen como permitidos de cada
 * conductor. Se dan de alta, se editan y, desde el 06/12/2026, se eliminan:
 * el que ya trabajó se queda para el historial, fuera del panel.
 */
@Controller('v1/admin/vehicles')
@UseGuards(SessionGuard)
export class AdminVehiclesController {
  constructor(private readonly admin: FleetAdminService) {}

  @Get()
  @RequierePermiso('flota.ver')
  list() {
    return this.admin.listVehicles();
  }

  @Post()
  @RequierePermiso('conductores.gestionar')
  crear(
    @Req() request: FastifyRequest,
    @Body(zodBody(nuevoVehiculoSchema)) body: z.infer<typeof nuevoVehiculoSchema>,
  ) {
    return this.admin.crearVehiculo(body, actorDe(request));
  }

  @Patch(':vehicleId')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async editar(
    @Req() request: FastifyRequest,
    @Param('vehicleId', ParseUUIDPipe) vehicleId: string,
    @Body(zodBody(cambiosVehiculoSchema)) body: z.infer<typeof cambiosVehiculoSchema>,
  ) {
    await this.admin.editarVehiculo(vehicleId, body, actorDe(request));
  }

  /**
   * Eliminar el vehículo (06/12/2026): pide el motivo y la placa escrita a
   * mano. Ver `FleetAdminService.eliminarVehiculo`.
   */
  @Post(':vehicleId/eliminar')
  @RequierePermiso('vehiculos.eliminar')
  eliminar(
    @Req() request: FastifyRequest,
    @Param('vehicleId', ParseUUIDPipe) vehicleId: string,
    @Body(zodBody(eliminarVehiculoSchema)) body: z.infer<typeof eliminarVehiculoSchema>,
  ) {
    return this.admin.eliminarVehiculo(vehicleId, body, actorDe(request));
  }

  /**
   * Quiénes manejan el vehículo y con qué rol (05/12/2026). Aplica solo lo
   * que cambió, para no deshacer lo que otro guardó mientras tanto; un solo
   * titular.
   */
  @Patch(':vehicleId/drivers')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async conductores(
    @Req() request: FastifyRequest,
    @Param('vehicleId', ParseUUIDPipe) vehicleId: string,
    @Body(zodBody(conductoresDelVehiculoSchema)) body: z.infer<typeof conductoresDelVehiculoSchema>,
  ) {
    await this.admin.fijarConductoresDelVehiculo(vehicleId, body, actorDe(request));
  }
}

/**
 * Campos adicionales (26/11/2026): los datos que la oficina quiere guardar de
 * los conductores o de los vehículos y que el sistema no trae. Los ve quien
 * ve Flota; crearlos o cambiarlos es de quien gestiona conductores.
 */
@Controller('v1/admin/campos-extra')
@UseGuards(SessionGuard)
export class AdminCamposExtraController {
  constructor(private readonly admin: FleetAdminService) {}

  @Get()
  @RequierePermiso('flota.ver')
  list() {
    return this.admin.listarCamposExtra();
  }

  @Post()
  @RequierePermiso('conductores.gestionar')
  crear(@Req() request: FastifyRequest, @Body(zodBody(nuevoCampoExtraSchema)) body: z.infer<typeof nuevoCampoExtraSchema>) {
    return this.admin.crearCampoExtra(body, actorDe(request));
  }

  @Patch(':campoId')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async cambiar(
    @Req() request: FastifyRequest,
    @Param('campoId', ParseUUIDPipe) campoId: string,
    @Body(zodBody(cambiosCampoExtraSchema)) body: z.infer<typeof cambiosCampoExtraSchema>,
  ) {
    await this.admin.cambiarCampoExtra(campoId, body, actorDe(request));
  }
}
