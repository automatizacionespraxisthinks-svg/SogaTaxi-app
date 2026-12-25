import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Emergencia, Point, ResultadoDeEmergencia } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { driverShifts, drivers, emergencias, rides, vehicles } from '../../db/schema';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { AppError } from '../../common/problem';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AuditService } from '../audit/audit.service';
import { BarriosService } from '../pricing/barrios.service';
import type { AdminActor } from './fleet-admin.service';

/**
 * La campana de emergencia (etapa 4, 11/12/2026).
 *
 * Reglas aprobadas:
 *  - Al conductor no se le dice nada: ni la respuesta ni ningún aviso nombran
 *    la emergencia. Un asaltante puede estar mirando el teléfono.
 *  - La oficina la ve en cualquier pantalla del panel y suena hasta que
 *    alguien la atiende.
 *  - Mientras esté abierta, el conductor no recibe servicios, no pierde su
 *    puesto en la cola y no se le sanciona.
 *  - Solo la cierra la oficina, diciendo qué pasó.
 *  - Nada de esto detiene una carrera: si la bitácora o el aviso fallan, la
 *    alerta queda igual guardada.
 */

type Fila = typeof emergencias.$inferSelect;

/** Las carreras que el conductor lleva encima. */
const CARRERA_VIVA = ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'] as const;

@Injectable()
export class EmergenciasService {
  private readonly logger = new Logger(EmergenciasService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly barrios: BarriosService,
    private readonly realtime: RealtimeGateway,
    private readonly audit: AuditService,
  ) {}

  /**
   * El conductor dejó oprimida la campana. Si ya tiene una abierta no se abre
   * otra: sin señal el teléfono reintenta, y puede oprimirla varias veces.
   */
  async activar(driverId: string, datos: { clave?: string; punto?: Point; haceSeg?: number }): Promise<void> {
    const abierta = await this.abiertaDe(driverId);
    if (abierta) return;
    // El teléfono reintenta con la misma clave hasta saber que llegó (24/12/2026):
    // si la oficina ya la cerró, el reintento no abre otra.
    const clave = datos.clave?.slice(0, 80);
    if (clave) {
      const [ya] = await this.db
        .select({ id: emergencias.id })
        .from(emergencias)
        .where(and(eq(emergencias.driverId, driverId), eq(emergencias.claveDelTelefono, clave)))
        .limit(1);
      if (ya) return;
    }

    const [turno] = await this.db
      .select({ vehicleId: driverShifts.vehicleId })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    const [carrera] = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(and(eq(rides.driverId, driverId), inArray(rides.status, [...CARRERA_VIVA])))
      .limit(1);
    const punto = datos.punto ?? (await this.ultimaUbicacion(driverId))?.punto ?? null;
    const haceSeg = Math.max(0, Math.min(datos.haceSeg ?? 0, 24 * 3600));

    const id = uuidv7();
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(emergencias).values({
          id,
          driverId,
          vehicleId: turno?.vehicleId ?? null,
          rideId: carrera?.id ?? null,
          lat: punto?.lat ?? null,
          lng: punto?.lng ?? null,
          claveDelTelefono: clave ?? null,
          oprimidaAt: new Date(Date.now() - haceSeg * 1000),
        });
        await tx.update(drivers).set({ enEmergencia: true, updatedAt: new Date() }).where(eq(drivers.id, driverId));
      });
    } catch (error) {
      // Dos avisos a la vez: el índice deja pasar uno solo, y con ese basta.
      if (await this.abiertaDe(driverId)) return;
      throw error;
    }

    this.realtime.emergenciasCambiaron(true);
    await this.audit
      .record({
        actorId: driverId,
        actorName: 'Conductor',
        role: 'driver',
        action: 'Oprimió la campana de emergencia',
        entity: 'emergencias',
        entityId: id,
        before: null,
        after: { carrera: carrera?.id ?? null, conUbicacion: punto !== null, demoraSeg: haceSeg },
      })
      .catch((error: unknown) => this.logger.warn({ err: error }, 'No se anotó la emergencia en la bitácora'));
  }

  /** Lo que el teléfono necesita saber: si su aviso ya llegó y sigue abierto. */
  async tieneAbierta(driverId: string): Promise<boolean> {
    return (await this.abiertaDe(driverId)) !== null;
  }

  /** Las abiertas, primero la más vieja, con todo lo que la oficina necesita ver. */
  async abiertas(): Promise<Emergencia[]> {
    const filas = await this.db.select().from(emergencias).where(isNull(emergencias.cerradaAt)).orderBy(asc(emergencias.createdAt));
    return Promise.all(filas.map((f) => this.paraLaOficina(f)));
  }

  /** Alguien de la oficina se hace cargo: deja de sonar para todos. */
  async atender(id: string, actor: AdminActor): Promise<Emergencia> {
    const [fila] = await this.db
      .update(emergencias)
      .set({ atendidaPorId: actor.id ?? null, atendidaPor: actor.name, atendidaAt: new Date() })
      .where(and(eq(emergencias.id, id), isNull(emergencias.cerradaAt), isNull(emergencias.atendidaAt)))
      .returning();
    if (!fila) {
      const actual = await this.una(id);
      if (!actual || actual.cerradaAt) throw new AppError('NOT_FOUND', 'Esa emergencia ya está cerrada.');
      // Otra persona la tomó primero: se le muestra quién, sin error.
      return this.paraLaOficina(actual);
    }
    this.realtime.emergenciasCambiaron(false);
    await this.anotar(actor, 'Atendió una emergencia', id, null, { conductor: fila.driverId });
    return this.paraLaOficina(fila);
  }

  /** Cerrarla, diciendo qué pasó. El conductor vuelve a recibir servicios. */
  async cerrar(id: string, actor: AdminActor, resultado: ResultadoDeEmergencia, nota: string): Promise<void> {
    const texto = nota.trim();
    if (!texto) throw new AppError('VALIDATION_FAILED', 'Cuente en pocas palabras qué pasó.');
    const fila = await this.db.transaction(async (tx) => {
      const [cerrada] = await tx
        .update(emergencias)
        .set({
          cerradaPorId: actor.id ?? null,
          cerradaPor: actor.name,
          cerradaAt: new Date(),
          resultado,
          nota: texto.slice(0, 1000),
          // Quien la cierra sin haberla atendido también queda como quien la atendió.
          atendidaPor: sql`coalesce(${emergencias.atendidaPor}, ${actor.name})`,
          atendidaAt: sql`coalesce(${emergencias.atendidaAt}, now())`,
        })
        .where(and(eq(emergencias.id, id), isNull(emergencias.cerradaAt)))
        .returning();
      if (!cerrada) return null;
      await tx.update(drivers).set({ enEmergencia: false, updatedAt: new Date() }).where(eq(drivers.id, cerrada.driverId));
      return cerrada;
    });
    if (!fila) throw new AppError('NOT_FOUND', 'Esa emergencia ya está cerrada.');
    this.realtime.emergenciasCambiaron(false);
    // Sin texto: al teléfono solo se le dice que vuelva a preguntar cómo está.
    this.realtime.turnoCambio(fila.driverId);
    await this.anotar(actor, 'Cerró una emergencia', id, null, { conductor: fila.driverId, resultado, nota: texto.slice(0, 1000) });
  }

  /* ---------------------------------------------------------------- */

  private async abiertaDe(driverId: string): Promise<Fila | null> {
    const [fila] = await this.db
      .select()
      .from(emergencias)
      .where(and(eq(emergencias.driverId, driverId), isNull(emergencias.cerradaAt)))
      .limit(1);
    return fila ?? null;
  }

  private async una(id: string): Promise<Fila | null> {
    const [fila] = await this.db.select().from(emergencias).where(eq(emergencias.id, id)).limit(1);
    return fila ?? null;
  }

  private async ultimaUbicacion(driverId: string): Promise<{ punto: Point; at: string | null } | null> {
    const [lat, lng, at] = await this.redis.hmget(redisKeys.driverMeta(driverId), 'lat', 'lng', 'at');
    if (!lat || !lng) return null;
    const punto = { lat: Number(lat), lng: Number(lng) };
    if (!Number.isFinite(punto.lat) || !Number.isFinite(punto.lng)) return null;
    const cuando = at && Number.isFinite(Number(at)) ? new Date(Number(at)).toISOString() : null;
    return { punto, at: cuando };
  }

  private async paraLaOficina(fila: Fila): Promise<Emergencia> {
    const [conductor] = await this.db
      .select({ id: drivers.id, nombre: drivers.name, codigo: drivers.code, telefono: drivers.phone })
      .from(drivers)
      .where(eq(drivers.id, fila.driverId))
      .limit(1);
    // El carro de ahora, si sigue en turno; si no, el que llevaba al oprimirla.
    const [turno] = await this.db
      .select({ vehicleId: driverShifts.vehicleId })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, fila.driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    const vehicleId = turno?.vehicleId ?? fila.vehicleId;
    const [carro] = vehicleId
      ? await this.db
          .select({ placa: vehicles.plate, numero: vehicles.internalNumber, marca: vehicles.brand, modelo: vehicles.modelYear })
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1)
      : [];
    // La carrera de ahora; si ya no lleva ninguna, la que llevaba al oprimirla.
    const [viva] = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(and(eq(rides.driverId, fila.driverId), inArray(rides.status, [...CARRERA_VIVA])))
      .limit(1);
    const rideId = viva?.id ?? fila.rideId;
    const [carrera] = rideId
      ? await this.db
          .select({ id: rides.id, codigo: rides.code, estado: rides.status, aBordoDesde: rides.startedAt, hacia: rides.dropoffText })
          .from(rides)
          .where(eq(rides.id, rideId))
          .limit(1)
      : [];
    const viva2 = await this.ultimaUbicacion(fila.driverId);
    const origen = fila.lat !== null && fila.lng !== null ? { lat: fila.lat, lng: fila.lng } : null;
    const donde = viva2?.punto ?? origen;
    return {
      id: fila.id,
      desde: fila.oprimidaAt.toISOString(),
      atendidaPor: fila.atendidaPor,
      atendidaAt: fila.atendidaAt?.toISOString() ?? null,
      conductor: {
        id: fila.driverId,
        nombre: conductor?.nombre ?? 'Conductor',
        codigo: conductor?.codigo ?? '',
        telefono: conductor?.telefono ?? null,
      },
      movil: carro?.numero?.trim() || conductor?.codigo || '',
      placa: carro?.placa ?? null,
      carro: [carro?.marca, carro?.modelo].filter(Boolean).join(' ') || null,
      carrera: carrera
        ? {
            id: carrera.id,
            codigo: carrera.codigo,
            estado: carrera.estado,
            aBordoDesde: carrera.aBordoDesde?.toISOString() ?? null,
            hacia: carrera.hacia,
          }
        : null,
      ubicacion: donde
        ? { lat: donde.lat, lng: donde.lng, at: viva2 ? viva2.at : fila.oprimidaAt.toISOString(), barrio: this.barrios.barrioDe(donde) }
        : null,
      origen,
    };
  }

  private async anotar(actor: AdminActor, action: string, id: string, before: Record<string, unknown> | null, after: Record<string, unknown>): Promise<void> {
    await this.audit
      .record({ actorId: actor.id, actorName: actor.name, role: actor.role, action, entity: 'emergencias', entityId: id, before, after, ip: actor.ip })
      .catch((error: unknown) => this.logger.warn({ err: error }, 'No se anotó la emergencia en la bitácora'));
  }
}
