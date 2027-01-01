import { createHmac } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import {
  CELULAR_DE_MUESTRA,
  HORAS_DE_SUSPENSION_DEL_CLIENTE,
  MAX_CANCELACIONES_DEL_CLIENTE,
  VENTANA_DE_CANCELACIONES_H,
  cancelacionCuenta,
  cuandoPuedePedir,
  type AntesDeCancelar,
} from '@tax/shared';
import { loadEnv } from '../../config/env';
import { DB, type Database } from '../../db/db.module';
import { cancelacionesApp, clientesApp, rides } from '../../db/schema';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

/** El teléfono y el número que escribió: con cualquiera de los dos se le reconoce. */
export interface QuienPide {
  instalacion: string;
  celular: string;
}

/**
 * El freno a quien pide taxis y los cancela por molestar (27/12/2026).
 *
 * Escucha las carreras por donde pasan todas, así que cuenta igual si canceló
 * él o si el conductor marcó que no salió. No toca la carrera: solo decide si
 * esa persona puede pedir la siguiente por la aplicación.
 */
@Injectable()
export class SuspensionDelClienteService implements OnModuleInit {
  private readonly logger = new Logger(SuspensionDelClienteService.name);
  private readonly secreto = loadEnv().SESSION_SECRET;

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly realtime: RealtimeGateway,
  ) {}

  onModuleInit(): void {
    this.realtime.observarCarreras((ride) => {
      if (ride.status === 'CANCELLED') void this.anotar(ride.id);
    });
  }

  /**
   * Le cuenta esa cancelación, si se le debe contar, y lo suspende al llegar
   * al máximo. Repetirla no suma. Nunca falla: la carrera ya quedó cancelada.
   */
  async anotar(rideId: string): Promise<void> {
    try {
      const [v] = await this.db
        .select({
          code: rides.code,
          por: rides.cancelledBy,
          motivo: rides.cancelCode,
          pedidoEn: rides.createdAt,
          llegoEn: rides.arrivedAt,
          cerradoEn: rides.finishedAt,
          instalacion: clientesApp.instalacion,
          celular: clientesApp.celular,
        })
        .from(rides)
        .innerJoin(clientesApp, eq(clientesApp.id, rides.clienteAppId))
        .where(and(eq(rides.id, rideId), eq(rides.status, 'CANCELLED')))
        .limit(1);
      if (!v || !cancelacionCuenta({ ...v, code: v.motivo, cerradoEn: v.cerradoEn ?? new Date() })) return;

      const hasta = await this.db.transaction(async (tx) => {
        // De a una: dos cancelaciones a la vez contarían cada una sin ver la
        // otra. Solo las de este celular (31/12/2026): con un cerrojo para
        // todos, en hora pico hacían fila clientes que no tienen que ver, cada
        // uno con una conexión ocupada. Siempre en el mismo orden, para que
        // dos que comparten solo una de las dos claves no se traben.
        for (const de of [v.instalacion, this.huella(v.celular)].map(String).sort()) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cancelaciones_app:${de}`}, 0))`);
        }
        const nueva = await tx
          .insert(cancelacionesApp)
          .values({ id: uuidv7(), instalacion: v.instalacion, huella: this.huella(v.celular), pedidoEn: v.pedidoEn })
          .onConflictDoNothing()
          .returning({ id: cancelacionesApp.id });
        if (nueva.length === 0) return null;
        const pendientes = this.pendientes(v);
        const [van] = await tx.select({ n: sql<number>`count(*)::int` }).from(cancelacionesApp).where(pendientes);
        if ((van?.n ?? 0) < MAX_CANCELACIONES_DEL_CLIENTE) return null;
        const fin = new Date(Date.now() + HORAS_DE_SUSPENSION_DEL_CLIENTE * 3600_000);
        // Las que lo suspendieron ya no cuentan para la siguiente: al volver, empieza de cero.
        await tx.update(cancelacionesApp).set({ suspendidoHasta: fin }).where(pendientes);
        return fin;
      });
      if (!hasta) return;
      this.realtime.alertOffice({
        kind: 'cliente_suspendido',
        rideId,
        code: v.code,
        message: `El cliente de la carrera ${v.code} canceló ${MAX_CANCELACIONES_DEL_CLIENTE} taxis seguidos, o no salió cuando llegaron. Quedó suspendido en la aplicación: podrá pedir de nuevo ${cuandoPuedePedir(hasta)}`,
      });
    } catch (error) {
      this.logger.error({ err: error, rideId }, 'No se pudo contar la cancelación del cliente');
    }
  }

  /** Hasta cuándo no puede pedir; nulo si sí puede. */
  async hasta(quien: QuienPide): Promise<Date | null> {
    if (quien.celular === CELULAR_DE_MUESTRA) return null;
    const [fila] = await this.db
      .select({ hasta: sql<string | null>`max(${cancelacionesApp.suspendidoHasta})` })
      .from(cancelacionesApp)
      .where(and(this.suyas(quien), gt(cancelacionesApp.suspendidoHasta, sql`now()`)));
    return fila?.hasta ? new Date(fila.hasta) : null;
  }

  /** Lo que le pasaría si cancela ahora esa carrera. */
  async antesDeCancelar(quien: QuienPide, viaje: { pedidoEn: Date; llegoEn: Date | null }): Promise<AntesDeCancelar> {
    const filas = await this.db.select({ pedidoEn: cancelacionesApp.pedidoEn }).from(cancelacionesApp).where(this.pendientes(quien));
    return {
      lleva: filas.length,
      cuenta:
        cancelacionCuenta({ ...viaje, por: 'customer', code: null, cerradoEn: new Date() }) &&
        // Otro taxi del mismo pedido ya se contó.
        !filas.some((f) => f.pedidoEn.getTime() === viaje.pedidoEn.getTime()),
    };
  }

  /** La oficina le quita la suspensión: puede pedir ya, y la cuenta empieza de cero. */
  async quitar(quien: QuienPide, tx: Database): Promise<void> {
    await tx.update(cancelacionesApp).set({ suspendidoHasta: new Date() }).where(this.suyas(quien));
  }

  private suyas(quien: QuienPide) {
    return or(eq(cancelacionesApp.instalacion, quien.instalacion), eq(cancelacionesApp.huella, this.huella(quien.celular)));
  }

  /** Las del último día que todavía no le han costado una suspensión. */
  private pendientes(quien: QuienPide) {
    return and(
      this.suyas(quien),
      isNull(cancelacionesApp.suspendidoHasta),
      sql`${cancelacionesApp.creadaEn} > now() - make_interval(hours => ${VENTANA_DE_CANCELACIONES_H})`,
    );
  }

  private huella(celular: string): string {
    return createHmac('sha256', this.secreto).update(`celular:${celular}`).digest('base64url');
  }
}
