import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodBody } from '../../common/zod.pipe';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import type { AdminActor } from './fleet-admin.service';
import { RecorridosService } from './recorridos.service';

const turnosSchema = z.object({
  /** Día de Sogamoso, `AAAA-MM-DD`. */
  fecha: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Esa fecha no existe'),
});

const ubicarSchema = z.object({ q: z.string().trim().min(1).max(20) });

function actorDe(request: FastifyRequest): AdminActor {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

/**
 * Rastreo desde el panel (02/12/2026). Los turnos con sus servicios los ve
 * quien entra al panel —es lo que ya se ve en Carreras y en el mapa—; los
 * recorridos (de una carrera, de un turno y de un día) piden `recorridos.ver`.
 * «Ubicar un móvil» pide su propio permiso, `moviles.ubicar`, y cada consulta
 * queda en la auditoría, esté o no en turno (decisión del 03/12/2026).
 */
@Controller('v1/admin/recorridos')
@UseGuards(SessionGuard)
export class RecorridosController {
  constructor(private readonly recorridos: RecorridosService) {}

  /** Dónde está un móvil, por número interno, placa o código del conductor. */
  @Get('ubicar')
  @RequierePermiso('moviles.ubicar')
  ubicar(@Req() request: FastifyRequest, @Query(zodBody(ubicarSchema)) query: z.infer<typeof ubicarSchema>) {
    return this.recorridos.ubicar(query.q, actorDe(request));
  }

  /** Los turnos de un conductor en un día, con sus servicios. */
  @Get('conductores/:driverId/turnos')
  turnos(
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Query(zodBody(turnosSchema)) query: z.infer<typeof turnosSchema>,
  ) {
    return this.recorridos.turnosDelDia(driverId, query.fecha);
  }

  /** El recorrido de todos los turnos de ese día, en un solo mapa. */
  @Get('conductores/:driverId/dia')
  @RequierePermiso('recorridos.ver')
  dia(
    @Req() request: FastifyRequest,
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Query(zodBody(turnosSchema)) query: z.infer<typeof turnosSchema>,
  ) {
    return this.recorridos.recorridoDelDia(driverId, query.fecha, actorDe(request));
  }

  @Get('turnos/:shiftId')
  @RequierePermiso('recorridos.ver')
  turno(@Req() request: FastifyRequest, @Param('shiftId', ParseUUIDPipe) shiftId: string) {
    return this.recorridos.recorridoDelTurno(shiftId, actorDe(request));
  }

  @Get('carreras/:rideId')
  @RequierePermiso('recorridos.ver')
  carrera(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    return this.recorridos.recorridoDeLaCarrera(rideId, actorDe(request));
  }
}
