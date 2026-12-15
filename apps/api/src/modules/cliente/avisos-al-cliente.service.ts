import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { etapaDelViaje } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { clientesApp, drivers, rides, vehicles } from '../../db/schema';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { PushService } from '../push/push.service';

const SEIS_HORAS = 6 * 3600;

/**
 * Los avisos al celular del cliente con la aplicación cerrada (15/12/2026):
 * taxi asignado, taxi en la puerta, cambio de taxi y cierre. Escucha los
 * cambios de carrera por donde pasan todos (`RealtimeGateway.rideChanged`) y
 * nunca los frena: si un aviso falla, la carrera sigue igual.
 */
@Injectable()
export class AvisosAlClienteService implements OnModuleInit {
  private readonly logger = new Logger(AvisosAlClienteService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly realtime: RealtimeGateway,
    private readonly push: PushService,
  ) {}

  onModuleInit(): void {
    this.realtime.observarCarreras((ride) => {
      void this.avisar(ride.id).catch((error) => this.logger.warn({ err: error, rideId: ride.id }, 'No se pudo avisar al cliente'));
    });
  }

  private async avisar(rideId: string): Promise<void> {
    if (!this.push.isEnabled) return;
    // Se lee de la base, no del evento: puede haber cambiado otra vez.
    const [v] = await this.db
      .select({
        status: rides.status,
        cancelCode: rides.cancelCode,
        cancelledBy: rides.cancelledBy,
        driverId: rides.driverId,
        conductor: drivers.name,
        movil: vehicles.internalNumber,
        placa: vehicles.plate,
        clienteId: clientesApp.id,
        suscripcion: clientesApp.pushSubscription,
      })
      .from(rides)
      .innerJoin(clientesApp, and(eq(clientesApp.id, rides.clienteAppId), isNull(clientesApp.cerradoEn)))
      .leftJoin(drivers, eq(drivers.id, rides.driverId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId))
      .where(eq(rides.id, rideId))
      .limit(1);
    if (!v?.suscripcion) return;

    const carro = [v.movil ? `Móvil ${v.movil}` : null, v.placa].filter(Boolean).join(' · ');
    const conTaxi = redisKeys.clienteAvisado(rideId, 'con-taxi');
    let aviso: { titulo: string; cuerpo: string };
    switch (etapaDelViaje(v.status, v.cancelCode)) {
      case 'en_camino':
        if (!(await this.primeraVez(rideId, `camino:${v.driverId}`))) return;
        await this.redis.set(conTaxi, '1', 'EX', SEIS_HORAS);
        aviso = { titulo: 'Su taxi va en camino', cuerpo: [carro, v.conductor].filter(Boolean).join(' · ') };
        break;
      case 'llego':
        if (!(await this.primeraVez(rideId, `llego:${v.driverId}`))) return;
        aviso = { titulo: 'Su taxi ya llegó', cuerpo: `${carro}. Lo está esperando.` };
        break;
      case 'buscando':
        // Solo si ya tenía taxi: el conductor no pudo llegar y se busca otro.
        if ((await this.redis.del(conTaxi)) === 0) return;
        aviso = { titulo: 'Le estamos buscando otro taxi', cuerpo: 'El conductor no pudo llegar. Le avisamos cuando otro acepte.' };
        break;
      case 'sin_taxi':
        if (!(await this.primeraVez(rideId, 'cierre'))) return;
        aviso = { titulo: 'No encontramos un taxi disponible', cuerpo: 'Toque aquí para buscar de nuevo.' };
        break;
      case 'cancelado':
        if (v.cancelledBy === 'customer' || !(await this.primeraVez(rideId, 'cierre'))) return;
        aviso = { titulo: 'Su viaje fue cancelado', cuerpo: 'Toque aquí para pedir otro taxi.' };
        break;
      default:
        return;
    }
    const resultado = await this.push.avisarSuscripcion(v.suscripcion, { clave: rideId, ...aviso });
    if (resultado === 'caducada') {
      await this.db.update(clientesApp).set({ pushSubscription: null }).where(eq(clientesApp.id, v.clienteId));
    }
  }

  private async primeraVez(rideId: string, que: string): Promise<boolean> {
    return (await this.redis.set(redisKeys.clienteAvisado(rideId, que), '1', 'EX', SEIS_HORAS, 'NX')) === 'OK';
  }
}
