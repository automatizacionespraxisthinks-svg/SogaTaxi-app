import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../common/problem';
import { DriverGuard, SessionGuard } from '../identity/guards';
import { EmergenciasService } from './emergencias.service';

const aviso = z.object({
  /** La marca del teléfono para no repetir la alerta al reintentar. */
  clave: z.string().min(8).max(80).optional(),
  point: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  /** Hace cuánto la oprimió, si estuvo sin señal. */
  haceSeg: z.number().int().min(0).max(86_400).optional(),
});

const cierre = z.object({
  resultado: z.enum(['real', 'sin_querer']),
  nota: z.string().trim().min(1).max(1000),
});

/**
 * La campana, para la aplicación del conductor (etapa 4). La ruta y la
 * respuesta no dicen «emergencia»: lo que viaja por la red y lo que se ve en
 * el teléfono es un aviso más.
 */
@Controller('v1/driver/avisos')
@UseGuards(DriverGuard)
export class CampanaDelConductorController {
  constructor(private readonly emergencias: EmergenciasService) {}

  @Post('campana')
  @HttpCode(204)
  async campana(@Req() request: FastifyRequest, @Body() body: unknown): Promise<void> {
    if (!request.driver) throw new AppError('UNAUTHORIZED', 'Sin conductor en la petición');
    const datos = aviso.safeParse(body ?? {});
    // Un cuerpo mal armado no puede dejar a nadie sin ayuda: se activa igual.
    const limpio = datos.success ? datos.data : {};
    await this.emergencias.activar(request.driver.id, { clave: limpio.clave, punto: limpio.point, haceSeg: limpio.haceSeg });
  }
}

/**
 * Las emergencias, para la oficina. Las ve y las atiende cualquiera con
 * sesión en el panel, sin permiso aparte: no puede pasar que suene y quien
 * esté de turno no la pueda abrir.
 */
@Controller('v1/admin/emergencias')
@UseGuards(SessionGuard)
export class EmergenciasDeLaOficinaController {
  constructor(private readonly emergencias: EmergenciasService) {}

  @Get()
  abiertas() {
    return this.emergencias.abiertas();
  }

  @Post(':id/atender')
  atender(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.emergencias.atender(id, actorDe(request));
  }

  @Post(':id/cerrar')
  @HttpCode(204)
  async cerrar(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown): Promise<void> {
    const datos = cierre.safeParse(body);
    if (!datos.success) throw new AppError('VALIDATION_FAILED', 'Diga qué pasó y cuéntelo en pocas palabras.');
    await this.emergencias.cerrar(id, actorDe(request), datos.data.resultado, datos.data.nota);
  }
}

function actorDe(request: FastifyRequest) {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}
