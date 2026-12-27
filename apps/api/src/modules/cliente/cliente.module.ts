import { Module } from '@nestjs/common';
import { FleetModule } from '../fleet/fleet.module';
import { PricingModule } from '../pricing/pricing.module';
import { PushModule } from '../push/push.module';
import { RidesModule } from '../rides/rides.module';
import { AvisosAlClienteService } from './avisos-al-cliente.service';
import { ClienteController, ClientePublicoController, ClientesAppController } from './cliente.controller';
import { ClienteGuard } from './cliente.guard';
import { ClienteService } from './cliente.service';
import { SuspensionDelClienteService } from './suspension-del-cliente.service';

/** La aplicación del cliente (15/12/2026). */
@Module({
  imports: [RidesModule, FleetModule, PricingModule, PushModule],
  providers: [ClienteService, ClienteGuard, AvisosAlClienteService, SuspensionDelClienteService],
  controllers: [ClientePublicoController, ClienteController, ClientesAppController],
})
export class ClienteModule {}
