import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { LoggerModule } from 'nestjs-pino';
import { loadEnv } from './config/env';
import { DbModule } from './db/db.module';
import { RedisModule } from './redis/redis.module';
import { RealtimeModule } from './realtime/realtime.module';
import { IdentityModule } from './modules/identity/identity.module';
import { AuditModule } from './modules/audit/audit.module';
import { PricingModule } from './modules/pricing/pricing.module';
import { FleetModule } from './modules/fleet/fleet.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { RidesModule } from './modules/rides/rides.module';
import { DispatchModule } from './modules/dispatch/dispatch.module';
import { ReportsModule } from './modules/reports/reports.module';
import { PushModule } from './modules/push/push.module';
import { ClienteModule } from './modules/cliente/cliente.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { AppConductorController } from './app-conductor.controller';
import { StatusController } from './status.controller';
import { SystemController } from './system.controller';

const env = loadEnv();

/**
 * Monolito modular (ADR-01).
 *
 * Ocho módulos de dominio con fronteras estrictas: cada uno expone una
 * interfaz pública y ninguno lee las tablas de otro (§4). La API, las tareas
 * en segundo plano y el socket corren en este mismo proceso porque separarlos
 * en tres contenedores triplicaría la memoria base para una carga de cinco
 * posiciones por segundo.
 */
@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        // Un identificador por carrera que sigue el flujo desde el webhook de
        // n8n hasta la aceptación (§10.4). Solo si parece un identificador
        // (24/12/2026): lo escribe quien llama, y un texto cualquiera
        // ensuciaba el registro con que se investiga un incidente.
        genReqId: (req) => {
          const suyo = req.headers['x-tax-event-id'];
          return typeof suyo === 'string' && /^[\w-]{8,64}$/.test(suyo) ? suyo : randomUUID();
        },
        /*
         * Lo que no se anota. La ubicación llega cada dos segundos por
         * conductor: con trescientos en turno eran unas 150 líneas por segundo
         * y varios gigas al día en el disco que comparte con la base. Un
         * error inesperado en esas rutas sí queda: lo anota el filtro de errores.
         */
        autoLogging: {
          ignore: (req) => {
            const ruta = (req.url ?? '').split('?')[0];
            return ruta === '/v1/driver/position' || ruta === '/health' || ruta === '/ready';
          },
        },
        /*
         * Una línea corta por petición. Sin esto cada una llevaba todas las
         * cabeceras (1,4 KB) y la dirección completa, con lo que viaja después
         * del «?»: el teléfono del cliente en `/v1/customers/conocido`.
         */
        serializers: {
          req: (req: { id?: unknown; method?: string; url?: string }) => ({
            id: req.id,
            method: req.method,
            url: (req.url ?? '').split('?')[0],
          }),
          res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
        },
        redact: {
          // Nunca salen a los logs: Dokploy los recoge y Sentry los recibe.
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-api-key"]',
            'req.body.pin',
            'req.body.password',
            'req.body.customerPhone',
            'res.headers["set-cookie"]',
          ],
          censor: '[redactado]',
        },
      },
    }),

    BullModule.forRoot({
      connection: { url: env.REDIS_URL },
      // Prefijo propio de BullMQ: el usuario ACL de Redis solo puede escribir
      // bajo `tax:` (ADR-05). No se usa el `keyPrefix` de ioredis porque
      // BullMQ construye sus claves con scripts Lua.
      prefix: 'tax:bull',
      defaultJobOptions: {
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 24 * 3600 },
      },
    }),

    DbModule,
    RedisModule,
    IdentityModule,
    AuditModule,
    RealtimeModule,
    PushModule,
    MaintenanceModule,

    PricingModule,
    FleetModule,
    IntegrationsModule,
    RidesModule,
    DispatchModule,
    ReportsModule,
    ClienteModule,
  ],
  controllers: [StatusController, SystemController, AppConductorController],
})
export class AppModule {}
