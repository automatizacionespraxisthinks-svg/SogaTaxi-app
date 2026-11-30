import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { filtrosDeOperadorasSchema, type FiltrosDeOperadoras } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { OperadorasService } from './operadoras.service';

/**
 * La sección Operadoras. Lleva su propio permiso (`operadoras.ver`): es el
 * trabajo de cada persona, y no todo el que abre Reportes tiene por qué verlo.
 */
@Controller('v1/reports/operadoras')
@UseGuards(SessionGuard)
@RequierePermiso('operadoras.ver')
export class OperadorasController {
  constructor(
    private readonly operadoras: OperadorasService,
    private readonly realtime: RealtimeGateway,
  ) {}

  @Get()
  async tablero(@Req() request: FastifyRequest, @Query(zodBody(filtrosDeOperadorasSchema)) filtros: FiltrosDeOperadoras) {
    const [tablero, enLinea] = await Promise.all([this.operadoras.tablero(filtros), this.realtime.oficinaEnLinea()]);
    // Quien pregunta está en línea aunque su socket todavía se esté conectando.
    if (request.user) enLinea.add(request.user.id);
    // Quién tiene el panel abierto ahora: no depende del periodo.
    for (const operadora of tablero.operadoras) operadora.enLinea = enLinea.has(operadora.id);
    return tablero;
  }

  @Get(':id/carreras')
  carreras(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(zodBody(filtrosDeOperadorasSchema)) filtros: FiltrosDeOperadoras,
  ) {
    return this.operadoras.carreras(id, filtros);
  }
}
