import { Body, Controller, Delete, Get, Inject, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  MOTORES_DE_DESPACHO,
  ROL_ADMINISTRADOR,
  ajustesDespachoSchema,
  cambiosLugarSchema,
  cambiosZonaSchema,
  nuevaZonaSchema,
  nuevoLugarSchema,
  type AjustesDespacho,
  type CambiosLugar,
  type CambiosZona,
  type NuevaZona,
  type NuevoLugar,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { places } from '../../db/schema';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { ZonesService } from './zones.service';
import { CatalogoService, type ActorDelPanel } from './catalogo.service';

const motorSchema = z.object({ motor: z.enum(MOTORES_DE_DESPACHO) });

function actorDe(request: FastifyRequest): ActorDelPanel {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

/**
 * Zonas y lugares para el panel, con la sesión de la oficina.
 *
 * Crear una zona o cambiar sus oleadas cambia cómo se despacha, así que es
 * de administrador, como dar de alta un conductor (§8.1). Los lugares los
 * puede agregar cualquiera de la oficina: son lo que va aprendiendo de cómo
 * hablan los clientes.
 */
@Controller('v1/admin')
@UseGuards(SessionGuard)
export class AdminPricingController {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly zonesService: ZonesService,
    private readonly catalogo: CatalogoService,
  ) {}

  @Post('zones')
  @RequierePermiso('zonas.gestionar')
  createZone(@Req() request: FastifyRequest, @Body(zodBody(nuevaZonaSchema)) body: NuevaZona) {
    return this.catalogo.crearZona(body, actorDe(request));
  }

  @Patch('zones/:zoneId')
  @RequierePermiso('zonas.gestionar')
  updateZone(
    @Req() request: FastifyRequest,
    @Param('zoneId', ParseUUIDPipe) zoneId: string,
    @Body(zodBody(cambiosZonaSchema)) body: CambiosZona,
  ) {
    return this.catalogo.cambiarZona(zoneId, body, actorDe(request));
  }

  /** Quita una zona; las carreras que ya tuvo siguen en los reportes. */
  @Delete('zones/:zoneId')
  @RequierePermiso('zonas.gestionar')
  removeZone(@Req() request: FastifyRequest, @Param('zoneId', ParseUUIDPipe) zoneId: string) {
    return this.catalogo.quitarZona(zoneId, actorDe(request));
  }

  @Post('places')
  @RequierePermiso('lugares.gestionar')
  createPlace(@Req() request: FastifyRequest, @Body(zodBody(nuevoLugarSchema)) body: NuevoLugar) {
    return this.catalogo.crearLugar(body, actorDe(request));
  }

  @Patch('places/:placeId')
  @RequierePermiso('lugares.gestionar')
  updatePlace(
    @Req() request: FastifyRequest,
    @Param('placeId', ParseUUIDPipe) placeId: string,
    @Body(zodBody(cambiosLugarSchema)) body: CambiosLugar,
  ) {
    return this.catalogo.cambiarLugar(placeId, body, actorDe(request));
  }

  @Get('zones')
  listZones() {
    return this.zonesService.all().map((zone) => ({
      id: zone.id,
      name: zone.name,
      kind: zone.kind,
      tortuosity: zone.tortuosity,
      waves: zone.waves,
      polygon: zone.polygon,
      esReferencia: zone.esReferencia,
    }));
  }

  /** Los ajustes del despacho de toda la ciudad, para la tarjeta del panel. */
  @Get('dispatch')
  @RequierePermiso('zonas.ver')
  dispatchSettings() {
    return this.zonesService.ajustesDespacho();
  }

  /**
   * Cambiarlos cambia a quién se le avisa cada carrera: es de quien gestiona
   * zonas, como antes lo eran las oleadas de cada zona.
   */
  @Patch('dispatch')
  @RequierePermiso('zonas.gestionar')
  updateDispatchSettings(
    @Req() request: FastifyRequest,
    @Body(zodBody(ajustesDespachoSchema)) body: AjustesDespacho,
  ) {
    return this.catalogo.cambiarAjustesDespacho(body, actorDe(request));
  }

  /**
   * El regreso de emergencia: volver al despacho de rondas, o prender el de
   * turnos. Solo el administrador (aprobado el 11/12/2026).
   */
  @Patch('dispatch/motor')
  @RequierePermiso('zonas.gestionar')
  cambiarMotor(@Req() request: FastifyRequest, @Body(zodBody(motorSchema)) body: z.infer<typeof motorSchema>) {
    if (request.user!.role !== ROL_ADMINISTRADOR) {
      throw new AppError('FORBIDDEN', 'Solo el administrador puede cambiar con qué se despacha.');
    }
    return this.catalogo.cambiarMotor(body.motor, actorDe(request));
  }

  /** Catálogo de lugares, ordenado por uso: los más resueltos arriba. */
  @Get('places')
  listPlaces() {
    return this.db
      .select()
      .from(places)
      .where(eq(places.active, true))
      .orderBy(desc(places.uses));
  }
}
