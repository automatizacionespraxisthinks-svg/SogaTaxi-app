import { Module, forwardRef } from '@nestjs/common';
import { RidesService } from './rides.service';
import { DireccionesAprendidasService } from './direcciones-aprendidas';
import { DireccionesConProblemasService } from './direcciones-con-problemas';
import { DireccionesFijadasService } from './direcciones-fijadas';
import { AdminDireccionesController } from './admin-direcciones.controller';
import { FotosService } from './fotos.service';
import { TitularesService } from './titulares.service';
import { RidesController } from './rides.controller';
import { DriverRidesController } from './driver-rides.controller';
import { PricingModule } from '../pricing/pricing.module';
import { FleetModule } from '../fleet/fleet.module';
import { AdminRidesController } from './admin-rides.controller';
import { AdminCustomersController } from './admin-customers.controller';
import { CustomersController } from './customers.controller';
import { PushModule } from '../push/push.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { DispatchModule } from '../dispatch/dispatch.module';

/**
 * Carreras.
 *
 * Es dueño del ciclo de vida, la edición de dirección y el historial de
 * estados, y expone `POST /v1/rides` más los comandos de estado (§4.1).
 */
@Module({
  imports: [PricingModule, FleetModule, IntegrationsModule, PushModule, forwardRef(() => DispatchModule)],
  providers: [RidesService, FotosService, TitularesService, DireccionesAprendidasService, DireccionesConProblemasService, DireccionesFijadasService],
  controllers: [RidesController, CustomersController, DriverRidesController, AdminRidesController, AdminCustomersController, AdminDireccionesController],
  exports: [RidesService],
})
export class RidesModule {}
