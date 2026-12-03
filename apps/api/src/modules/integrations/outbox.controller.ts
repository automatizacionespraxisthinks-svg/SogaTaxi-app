import { Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { zodBody } from '../../common/zod.pipe';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { OutboxService } from './outbox.service';

const listSchema = z.object({
  status: z.enum(['pending', 'delivering', 'delivered', 'dead']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/**
 * Cola de eventos hacia n8n, vista desde el panel.
 *
 * La cola muerta tiene que ser visible (§7.1): un evento enterrado significa
 * que el agente no confirmó esa carrera al cliente, y eso lo arregla una
 * persona, no un reintento automático más.
 */
@Controller('v1/admin/outbox')
@UseGuards(SessionGuard)
export class OutboxController {
  constructor(private readonly outbox: OutboxService) {}

  // Solo técnicos (17/11/2026): antes bastaba con tener sesión.
  // Los eventos llevan teléfonos y direcciones de clientes.
  @Get()
  @RequierePermiso('sistema.tecnico')
  list(@Query(zodBody(listSchema)) query: z.infer<typeof listSchema>) {
    return this.outbox.list(query.status, query.limit);
  }

  /** Avisos al cliente que no salieron en las últimas 24 h (03/12/2026). */
  @Get('fallidos')
  @RequierePermiso('sistema.tecnico')
  fallidos() {
    return this.outbox.fallidos();
  }

  /** Solo si todavía le sirve al cliente (03/12/2026): ver `avisoReenviable`. */
  @Post(':eventId/retry')
  @RequierePermiso('sistema.tecnico')
  async retry(@Param('eventId', ParseUUIDPipe) eventId: string) {
    await this.outbox.reenviar(eventId);
    return { ok: true };
  }
}
