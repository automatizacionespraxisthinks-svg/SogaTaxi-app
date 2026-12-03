import { Module } from '@nestjs/common';
import { FleetService } from './fleet.service';
import { FleetController } from './fleet.controller';
import { AdminCamposExtraController, AdminFleetController, AdminVehiclesController } from './admin-fleet.controller';
import { FleetAdminService } from './fleet-admin.service';
import { PricingModule } from '../pricing/pricing.module';
import { DocumentosController, DocumentosService } from './documentos';
import { PanelDeDocumentosController, PanelDeDocumentosService } from './documentos-panel';
import { RecorridosController } from './recorridos.controller';
import { RecorridosService } from './recorridos.service';
import { MensajesService } from './mensajes.service';
import { MensajesDelConductorController, MensajesDeLaOficinaController } from './mensajes.controller';
import { PushModule } from '../push/push.module';

/**
 * Flota.
 *
 * Es dueño de conductores, vehículos, estados, posición en vivo y sesiones de
 * turno. Expone al despacho la búsqueda de candidatos por radio y tipo (§4.1).
 */
@Module({
  imports: [PricingModule, PushModule],
  providers: [FleetService, FleetAdminService, DocumentosService, PanelDeDocumentosService, RecorridosService, MensajesService],
  controllers: [FleetController, AdminFleetController, AdminVehiclesController, AdminCamposExtraController, DocumentosController, PanelDeDocumentosController, RecorridosController, MensajesDelConductorController, MensajesDeLaOficinaController],
  exports: [FleetService, FleetAdminService],
})
export class FleetModule {}
