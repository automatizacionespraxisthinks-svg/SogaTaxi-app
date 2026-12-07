import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { zodBody } from '../../common/zod.pipe';
import { ApiKeyGuard, Scopes } from '../identity/api-key.guard';
import { TitularesService } from './titulares.service';

/** El teléfono tal como lo manda n8n al crear la carrera: «+573001112233». */
const conocidoSchema = z.object({
  telefono: z
    .string()
    .trim()
    .refine((v) => /^\+\d{8,15}$/.test(v), 'Teléfono en formato internacional, por ejemplo +573001112233'),
});

/**
 * Clientes vistos desde las integraciones (n8n). Responde si un teléfono ya
 * es cliente (19/11/2026) y, desde el 07/12/2026, qué taxis tiene vivos o
 * recién cerrados: lo mismo que n8n ya podía leer carrera por carrera en
 * `/v1/rides/:id`, pero sin depender de la lista que guarda el flujo. No sale
 * el nombre ni ningún otro dato del cliente.
 */
@Controller('v1/customers')
@UseGuards(ApiKeyGuard)
export class CustomersController {
  constructor(private readonly titulares: TitularesService) {}

  /** `{ conocido, activas, cerradas }`: si ya pidió algún taxi y cuáles tiene ahora. */
  @Get('conocido')
  @Scopes('rides:read')
  async conocido(@Query(zodBody(conocidoSchema)) query: z.infer<typeof conocidoSchema>) {
    const [conocido, viajes] = await Promise.all([this.titulares.conocido(query.telefono), this.titulares.viajesDe(query.telefono)]);
    return { conocido, ...viajes };
  }
}
