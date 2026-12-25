import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { uuidv7 } from 'uuidv7';
import {
  MOTIVO_DE_SALIDA_LABEL,
  type AjustesTurnos,
  type ColaDetalle,
  type ColaResumen,
  type ColasDelPanel,
  type EventoDeCola,
  type MotivoDeSalidaDeCola,
  type Point,
  type PuestoDeCola,
  type TurnoDelConductor,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { drivers, turnos, turnosEventos } from '../../db/schema';
import { REDIS, alTenerRedis, redisKeys } from '../../redis/redis.module';
import { AppError } from '../../common/problem';
import { loadEnv } from '../../config/env';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AuditService } from '../audit/audit.service';
import { BarriosService } from '../pricing/barrios.service';
import { ZonesService } from '../pricing/zones.service';
import { PushService } from '../push/push.service';
import { Colas, type Cola } from './colas';

/** Lo mínimo que cambia de un `tx` a la base: con cualquiera de los dos se puede escribir. */
type Escribe = Pick<Database, 'insert' | 'update' | 'delete' | 'select' | 'execute'>;

export interface Enturnado {
  driverId: string;
  colaId: string;
  desde: Date;
  /** Salió del barrio o perdió la señal: conserva el puesto, pero no se le llama. */
  fuera: boolean;
}

/** Desde cuándo cuenta «hoy»: las 5 a. m. de Sogamoso. */
const INICIO_DEL_DIA = sql`((date_trunc('day', (now() at time zone 'America/Bogota') - interval '5 hours') + interval '5 hours') at time zone 'America/Bogota')`;

/**
 * Las colas de turnos: quién está enturnado, dónde y en qué puesto (etapa 2;
 * reglas aprobadas el 10 y el 11/12/2026).
 *
 *  - Enturnarse es voluntario y solo estando dentro del barrio, por GPS.
 *  - Un taxi está en una sola cola.
 *  - Quien sale del barrio o pierde la señal conserva el puesto unos minutos
 *    (`esperaFueraMin`); mientras tanto no se le llama y no tiene sanción.
 *  - Quien toma una carrera estando enturnado guarda su puesto por si se la
 *    cancelan: si la cancela el cliente o la oficina, o el cliente no sale,
 *    lo recupera; si la suelta él, vuelve de último.
 *
 * Aquí no se decide a quién se le ofrece una carrera: eso es del despacho.
 * La base manda; Redis solo recuerda en qué cola está cada uno para no
 * consultar la base con cada ubicación que llega.
 */
@Injectable()
export class TurnosService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TurnosService.name);
  private readonly env = loadEnv();
  private lasColas: Colas | null = null;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly barrios: BarriosService,
    private readonly zones: ZonesService,
    private readonly realtime: RealtimeGateway,
    private readonly push: PushService,
    private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await alTenerRedis(this.redis, this.logger, 'en qué cola está cada conductor', () => this.recordarTodos());
  }

  /* ------------------------------------------------------------ las colas */

  colas(): Colas {
    if (!this.lasColas) {
      const delPlano = this.barrios.delPlano();
      const colas = new Colas(this.barrios, delPlano);
      // Sin los límites cargados no se guarda: la próxima vez se intenta otra vez.
      if (delPlano.length === 0) return colas;
      this.lasColas = colas;
    }
    return this.lasColas;
  }

  /** La cola a la que pertenece un punto; null si no cae en ninguna. */
  colaDe(punto: Point): Cola | null {
    return this.colas().colaDe(punto);
  }

  ajustes(): AjustesTurnos {
    return this.zones.ajustesTurnos();
  }

  /** Si hoy se puede estar enturnado: el paso de los turnos encendido. */
  activos(): boolean {
    return this.ajustes().turnos;
  }

  /* ------------------------------------------------------- entrar y salir */

  async entrar(driverId: string): Promise<TurnoDelConductor> {
    if (!this.activos()) {
      throw new AppError('CANNOT_QUEUE', 'Los turnos no están encendidos. Igual recibes servicios por cercanía.');
    }
    const estado = await this.db.execute<{ status: string; suspendido: boolean; en_turno: boolean }>(sql`
      select d.status::text as status,
             (d.suspendido_hasta is not null and d.suspendido_hasta > now()) as suspendido,
             exists (select 1 from driver_shifts s where s.driver_id = d.id and s.ended_at is null) as en_turno
        from drivers d
       where d.id = ${driverId} and d.active
    `);
    const conductor = estado.rows[0];
    if (!conductor?.en_turno) throw new AppError('DRIVER_OFF_SHIFT', 'Para enturnarte primero abre tu turno de trabajo.');
    if (conductor.suspendido) throw new AppError('DRIVER_SUSPENDED', 'Estás suspendido: todavía no te puedes enturnar.');
    if (conductor.status === 'ON_RIDE') throw new AppError('CANNOT_QUEUE', 'Termina tu carrera y después te enturnas.');
    if (conductor.status === 'BUSY') throw new AppError('CANNOT_QUEUE', 'Estás ocupado: toca «Ya estoy libre» y después te enturnas.');
    if (conductor.status !== 'AVAILABLE') throw new AppError('CANNOT_QUEUE', 'Estás en pausa: vuelve a quedar disponible y después te enturnas.');

    const donde = await this.posicionDe(driverId);
    if (!donde) {
      throw new AppError('CANNOT_QUEUE', 'No tenemos tu ubicación de ahora. Revisa el GPS y la señal, y vuelve a intentar.');
    }
    const cola = this.colaDe(donde);
    if (!cola) {
      throw new AppError('CANNOT_QUEUE', 'No estás dentro de un barrio con cola. Igual recibes servicios por cercanía.');
    }

    const cambio = await this.db.transaction(async (tx) => {
      const [actual] = await tx.select().from(turnos).where(eq(turnos.driverId, driverId)).for('update').limit(1);
      if (actual && actual.colaId === cola.id && !actual.rideId) {
        // Ya estaba: si figuraba fuera, acaba de comprobar que volvió.
        if (actual.fueraDesde) {
          await tx.update(turnos).set({ fueraDesde: null, motivoFuera: null, avisadoFuera: false }).where(eq(turnos.driverId, driverId));
        }
        return { anterior: null as string | null, nuevo: false };
      }
      if (actual) {
        await tx.delete(turnos).where(eq(turnos.driverId, driverId));
        if (!actual.rideId) {
          await this.anotar(tx, { driverId, colaId: actual.colaId, tipo: 'salio', detalle: `Se cambió a ${cola.nombre}` });
        }
      }
      // Dos toques a la vez (24/12/2026): el segundo encuentra el puesto ya
      // tomado por el primero, y es lo mismo que «ya estaba».
      const entro = await tx.insert(turnos).values({ driverId, colaId: cola.id }).onConflictDoNothing().returning({ driverId: turnos.driverId });
      if (entro.length === 0) return { anterior: null as string | null, nuevo: false };
      await this.anotar(tx, { driverId, colaId: cola.id, tipo: 'entro' });
      // Quien entra de primero o de segundo ya lo ve en la pantalla: no hace falta avisarle.
      const puesto = await this.puestoEn(tx, driverId, cola.id);
      if (puesto !== null && puesto <= 2) {
        await tx.update(turnos).set({ avisadoPuesto2: true }).where(eq(turnos.driverId, driverId));
      }
      return { anterior: actual && !actual.rideId ? actual.colaId : null, nuevo: true };
    });

    await this.recordar(driverId, cola.id, false);
    if (cambio.nuevo) {
      this.realtime.colasCambiaron([cola.id, ...(cambio.anterior ? [cambio.anterior] : [])]);
      if (cambio.anterior) await this.avisarPuesto2(cambio.anterior);
    }
    return this.paraElConductor(driverId);
  }

  /**
   * Saca a un conductor de su cola. Devuelve la cola de la que salió, o null
   * si no estaba en ninguna. No falla: quien llama (cerrar turno, pausar,
   * el despacho) no puede quedarse a medias por esto.
   */
  async sacar(
    driverId: string,
    motivo: MotivoDeSalidaDeCola,
    opciones: { detalle?: string; actor?: { id?: string; name: string; role: string; ip?: string }; avisar?: boolean } = {},
  ): Promise<string | null> {
    try {
      const [fila] = await this.db.delete(turnos).where(eq(turnos.driverId, driverId)).returning();
      await this.olvidar(driverId);
      if (!fila) return null;
      // Si iba en una carrera tomada desde la cola, ya no estaba en ella: solo se borra la reserva del puesto.
      if (fila.rideId) return null;
      await this.anotar(this.db, {
        driverId,
        colaId: fila.colaId,
        tipo: motivo,
        detalle: opciones.detalle,
        actor: opciones.actor?.name,
      });
      const cola = this.colas().porId(fila.colaId);
      if (opciones.actor) {
        await this.audit
          .record({
            actorId: opciones.actor.id,
            actorName: opciones.actor.name,
            role: opciones.actor.role,
            action: 'Sacó a un conductor de la cola',
            entity: 'turnos',
            entityId: driverId,
            before: { cola: cola?.nombre ?? fila.colaId, desde: fila.desde },
            after: null,
            ip: opciones.actor.ip,
          })
          .catch((error: unknown) => this.logger.warn({ err: error }, 'No se anotó en la bitácora la salida de la cola'));
      }
      if (opciones.avisar !== false && motivo !== 'salio') {
        this.avisarSalida(driverId, motivo, cola?.nombre ?? 'la cola', opciones.detalle);
      }
      this.realtime.turnoCambio(driverId);
      this.realtime.colasCambiaron([fila.colaId]);
      await this.avisarPuesto2(fila.colaId);
      return fila.colaId;
    } catch (error) {
      this.logger.error({ err: error, driverId, motivo }, 'No se pudo sacar al conductor de la cola');
      return null;
    }
  }

  /** Vacía todas las colas: se apagaron los turnos o se volvió al despacho de antes. */
  async vaciar(detalle: string): Promise<number> {
    const filas = await this.db.delete(turnos).returning();
    await this.redis.del(redisKeys.turnos).catch(() => undefined);
    for (const fila of filas) {
      if (fila.rideId) continue;
      await this.anotar(this.db, { driverId: fila.driverId, colaId: fila.colaId, tipo: 'sacado', detalle });
      this.realtime.turnoCambio(fila.driverId);
    }
    if (filas.length) this.realtime.colasCambiaron([...new Set(filas.map((f) => f.colaId))]);
    return filas.length;
  }

  /* ---------------------------------------------- lo que pide el despacho */

  /** Los enturnados de una cola, en orden de puesto. Los que van en carrera no cuentan. */
  async enOrden(colaId: string): Promise<Enturnado[]> {
    const filas = await this.db
      .select()
      .from(turnos)
      .where(and(eq(turnos.colaId, colaId), isNull(turnos.rideId)))
      .orderBy(asc(turnos.desde), asc(turnos.driverId));
    return filas.map((f) => ({ driverId: f.driverId, colaId: f.colaId, desde: f.desde, fuera: f.fueraDesde !== null }));
  }

  /** Todos los enturnados, cola por cola y en orden de puesto. */
  async todos(): Promise<Enturnado[]> {
    const filas = await this.db
      .select()
      .from(turnos)
      .where(isNull(turnos.rideId))
      .orderBy(asc(turnos.colaId), asc(turnos.desde), asc(turnos.driverId));
    return filas.map((f) => ({ driverId: f.driverId, colaId: f.colaId, desde: f.desde, fuera: f.fueraDesde !== null }));
  }

  /**
   * No se sabe si le llegó la oferta: cuenta como falta de señal. Conserva el
   * puesto los minutos de espera y, si no vuelve a reportar, sale.
   */
  async marcarSinSenal(driverId: string): Promise<void> {
    await this.marcarFuera(driverId, 'sin_senal');
  }

  /** Tomó una carrera estando enturnado: sale de la cola, pero se le guarda el puesto. */
  async alTomarCarrera(driverId: string, rideId: string): Promise<void> {
    try {
      const [fila] = await this.db
        .update(turnos)
        .set({ rideId, fueraDesde: null, motivoFuera: null, avisadoFuera: false })
        .where(
          and(
            eq(turnos.driverId, driverId),
            isNull(turnos.rideId),
            // Si se la cancelaron en ese mismo instante, no hay nada que apartar: sigue en su puesto (24/12/2026).
            sql`exists (select 1 from rides r where r.id = ${rideId}::uuid and r.driver_id = ${driverId}::uuid and r.status not in ('COMPLETED', 'CANCELLED'))`,
          ),
        )
        .returning();
      if (!fila) return;
      await this.olvidar(driverId);
      await this.anotar(this.db, { driverId, colaId: fila.colaId, tipo: 'tomo_carrera', rideId });
      this.realtime.turnoCambio(driverId);
      this.realtime.colasCambiaron([fila.colaId]);
      await this.avisarPuesto2(fila.colaId);
    } catch (error) {
      this.logger.error({ err: error, driverId, rideId }, 'No se guardó el puesto del que tomó la carrera');
    }
  }

  /**
   * La carrera que tomó desde la cola se cayó antes de recoger al cliente.
   * `recupera`: la canceló el cliente o la oficina, o el cliente no salió;
   * vuelve a su puesto. Si no, la soltó él: vuelve de último. Si está fuera
   * del barrio, tiene los minutos de espera para volver.
   *
   * `loQuePaso`: ya se le avisó que se la cancelaron (16/12/2026). El puesto
   * va entonces en ese mismo aviso, completado, y no en otro aparte: con Waze
   * delante le llegaban dos seguidos diciendo casi lo mismo.
   */
  async alCaerseLaCarrera(driverId: string, rideId: string, recupera: boolean, loQuePaso?: string): Promise<void> {
    try {
      const [fila] = await this.db
        .select()
        .from(turnos)
        .where(and(eq(turnos.driverId, driverId), eq(turnos.rideId, rideId)))
        .limit(1);
      if (!fila) return;
      // Solo vuelve quien puede recibir carreras: en turno, disponible y sin suspensión.
      const estado = await this.db.execute<{ puede: boolean }>(sql`
        select (d.status = 'AVAILABLE' and d.active
                and (d.suspendido_hasta is null or d.suspendido_hasta <= now())
                and exists (select 1 from driver_shifts s where s.driver_id = d.id and s.ended_at is null)) as puede
          from drivers d where d.id = ${driverId}
      `);
      if (!this.activos() || !estado.rows[0]?.puede) {
        await this.db.delete(turnos).where(and(eq(turnos.driverId, driverId), eq(turnos.rideId, rideId)));
        this.realtime.turnoCambio(driverId);
        return;
      }
      const donde = await this.posicionDe(driverId);
      const dentro = donde ? this.colas().sigueEn(donde, fila.colaId) : false;
      const cola = this.colas().porId(fila.colaId);
      await this.db
        .update(turnos)
        .set({
          rideId: null,
          ...(recupera ? {} : { desde: new Date(), avisadoPuesto2: false }),
          fueraDesde: dentro ? null : new Date(),
          motivoFuera: dentro ? null : donde ? 'fuera_del_barrio' : 'sin_senal',
          avisadoFuera: false,
        })
        .where(and(eq(turnos.driverId, driverId), eq(turnos.rideId, rideId)));
      await this.recordar(driverId, fila.colaId, !dentro);
      await this.anotar(this.db, {
        driverId,
        colaId: fila.colaId,
        tipo: recupera ? 'recupero' : 'cancelo',
        rideId,
        detalle: recupera ? 'Recuperó su puesto' : 'Vuelve de último',
      });
      const minutos = this.ajustes().esperaFueraMin;
      const puesto = recupera
        ? dentro
          ? `Recuperaste tu puesto en ${cola?.nombre ?? 'la cola'}.`
          : `Conservas tu puesto en ${cola?.nombre ?? 'la cola'} si vuelves en ${minutos} minutos.`
        : dentro
          ? `Quedaste de último en ${cola?.nombre ?? 'la cola'}.`
          : `Quedaste de último en ${cola?.nombre ?? 'la cola'}; vuelve en ${minutos} minutos para no salir.`;
      if (loQuePaso) {
        const texto = `${loQuePaso} ${puesto}`;
        this.realtime.avisoAlConductor(driverId, { rideId, titulo: 'Carrera cancelada', texto, soltada: true });
        this.realtime.turnoCambio(driverId);
        void this.push.notifyAviso(driverId, { clave: 'carrera', titulo: 'Carrera cancelada', cuerpo: texto }).catch(() => undefined);
      } else {
        this.realtime.turnoCambio(driverId, { titulo: 'Tu turno', texto: puesto });
        void this.push.notifyAviso(driverId, { clave: 'turno', titulo: 'Tu turno', cuerpo: puesto }).catch(() => undefined);
      }
      this.realtime.colasCambiaron([fila.colaId]);
    } catch (error) {
      this.logger.error({ err: error, driverId, rideId }, 'No se devolvió el puesto tras caerse la carrera');
    }
  }

  /** Recogió al cliente o terminó: el puesto guardado ya no hace falta. */
  async alSeguirLaCarrera(driverId: string, rideId: string): Promise<void> {
    await this.db
      .delete(turnos)
      .where(and(eq(turnos.driverId, driverId), eq(turnos.rideId, rideId)))
      .catch((error: unknown) => this.logger.warn({ err: error, driverId }, 'No se borró el puesto guardado'));
  }

  /* ------------------------------------------------------ con la ubicación */

  /**
   * Con cada ubicación que llega: si está enturnado, se mira si sigue en su
   * cola. Una sola lectura a Redis para quien no está enturnado.
   *
   * Una lectura imprecisa no dice en qué barrio está, pero sí que volvió la
   * señal (24/12/2026): a quien estaba fuera solo por eso le devuelve el puesto.
   */
  async alMoverse(driverId: string, punto: Point, precisa = true): Promise<void> {
    const guardado = await this.redis.hget(redisKeys.turnos, driverId);
    if (!guardado) return;
    const corte = guardado.lastIndexOf('|');
    const colaId = guardado.slice(0, corte);
    const estabaFuera = guardado.slice(corte + 1) === '1';
    if (!precisa) {
      if (estabaFuera) await this.volvio(driverId, colaId, true);
      return;
    }
    const dentro = this.colas().sigueEn(punto, colaId);
    if (dentro && estabaFuera) await this.volvio(driverId, colaId);
    else if (!dentro && !estabaFuera) await this.marcarFuera(driverId, 'fuera_del_barrio');
  }

  private async volvio(driverId: string, colaId: string, soloPorSenal = false): Promise<void> {
    const [fila] = await this.db
      .update(turnos)
      .set({ fueraDesde: null, motivoFuera: null, avisadoFuera: false })
      .where(
        and(
          eq(turnos.driverId, driverId),
          isNull(turnos.rideId),
          ...(soloPorSenal ? [eq(turnos.motivoFuera, 'sin_senal')] : []),
        ),
      )
      .returning({ colaId: turnos.colaId });
    if (!fila) {
      // Está fuera por haber salido de su barrio: una lectura imprecisa no lo devuelve.
      if (soloPorSenal) return;
      await this.olvidar(driverId);
      return;
    }
    await this.recordar(driverId, colaId, false);
    this.realtime.turnoCambio(driverId);
    this.realtime.colasCambiaron([colaId]);
  }

  private async marcarFuera(driverId: string, motivo: 'fuera_del_barrio' | 'sin_senal'): Promise<void> {
    const [fila] = await this.db
      .update(turnos)
      .set({ fueraDesde: new Date(), motivoFuera: motivo, avisadoFuera: false })
      .where(and(eq(turnos.driverId, driverId), isNull(turnos.rideId), isNull(turnos.fueraDesde)))
      .returning({ colaId: turnos.colaId });
    if (!fila) return;
    await this.recordar(driverId, fila.colaId, true);
    if (motivo === 'fuera_del_barrio') {
      const cola = this.colas().porId(fila.colaId)?.nombre ?? 'tu barrio';
      const minutos = this.ajustes().esperaFueraMin;
      this.realtime.turnoCambio(driverId, {
        titulo: 'Saliste de tu barrio',
        texto: `Conservas tu puesto en ${cola} si vuelves en ${minutos} minutos.`,
      });
    } else {
      this.realtime.turnoCambio(driverId);
    }
    this.realtime.colasCambiaron([fila.colaId]);
  }

  /**
   * La pasada de cada pocos segundos:
   *
   *  - quien lleva rato sin reportar ubicación queda «sin señal»;
   *  - a quien está fuera o sin señal se le avisa un minuto antes de perder
   *    el puesto (un iPhone bloqueado no reporta: con abrir la app sigue);
   *  - cumplida la espera, sale de la cola, sin sanción;
   *  - se borran los puestos guardados de carreras que ya no los necesitan.
   */
  async barrer(): Promise<void> {
    const a = this.ajustes();
    const filas = await this.db.select().from(turnos);
    if (filas.length === 0) return;
    if (!this.activos()) {
      // Se apagó el paso de los turnos: las colas no valen.
      await this.vaciar('Se apagaron los turnos');
      return;
    }
    const ahora = Date.now();

    // Con una emergencia abierta nadie pierde el puesto (etapa 4): el reloj de
    // «fuera del barrio» y de «sin señal» se le detiene hasta que se cierre.
    const conEmergencia = new Set(
      (await this.db.select({ id: drivers.id }).from(drivers).where(eq(drivers.enEmergencia, true))).map((d) => d.id),
    );
    if (conEmergencia.size > 0) {
      await this.db
        .update(turnos)
        .set({ fueraDesde: new Date(), avisadoFuera: false })
        .where(and(inArray(turnos.driverId, [...conEmergencia]), isNotNull(turnos.fueraDesde)));
    }
    const enCola = filas.filter((f) => !f.rideId && !conEmergencia.has(f.driverId));
    if (enCola.length > 0) {
      const lectura = this.redis.pipeline();
      for (const f of enCola) lectura.hget(redisKeys.driverMeta(f.driverId), 'at');
      const edades = (await lectura.exec()) ?? [];
      for (const [i, f] of enCola.entries()) {
        const at = Number(edades[i]?.[1] ?? 0);
        const sinSenal = !at || ahora - at > this.env.TURNOS_SIN_SENAL_SEG * 1000;
        if (sinSenal && !f.fueraDesde) {
          await this.marcarFuera(f.driverId, 'sin_senal');
          continue;
        }
        if (!f.fueraDesde) continue;
        const lleva = ahora - f.fueraDesde.getTime();
        const tope = a.esperaFueraMin * 60_000;
        if (lleva >= tope) {
          await this.sacar(f.driverId, f.motivoFuera === 'sin_senal' ? 'sin_senal' : 'fuera_del_barrio');
        } else if (!f.avisadoFuera && lleva >= tope - 60_000) {
          await this.db.update(turnos).set({ avisadoFuera: true }).where(eq(turnos.driverId, f.driverId));
          const cola = this.colas().porId(f.colaId)?.nombre ?? 'la cola';
          const cuerpo =
            f.motivoFuera === 'sin_senal'
              ? `No nos llega tu ubicación. Abre la aplicación para no perder tu puesto en ${cola}.`
              : `Estás fuera de ${cola}. Vuelve en un minuto para no perder tu puesto.`;
          this.realtime.turnoCambio(f.driverId, { titulo: 'Vas a perder tu puesto', texto: cuerpo });
          void this.push.notifyAviso(f.driverId, { clave: 'turno', titulo: 'Vas a perder tu puesto', cuerpo }).catch(() => undefined);
        }
      }
    }

    /*
     * Puestos guardados que ya no sirven: la carrera siguió, terminó o es de
     * otro. Si se cayó (cancelada o de vuelta a buscar), quien devuelve el
     * puesto es `alCaerseLaCarrera`, que corre justo después de la
     * cancelación: aquí se espera un rato desde el último cambio de la
     * carrera (auditoría del 12/12/2026). Antes el barrido podía pasar en ese
     * instante, borrar la fila y el conductor perdía el puesto que le tocaba
     * recuperar. Pasado el rato, se borra por si aquel paso nunca llegó.
     */
    await this.db.execute(sql`
      delete from turnos t
       where t.ride_id is not null
         and not exists (
           select 1 from rides r
            where r.id = t.ride_id and r.driver_id = t.driver_id and r.status in ('ASSIGNED', 'DRIVER_ARRIVED')
         )
         and (
           exists (select 1 from rides r where r.id = t.ride_id and r.status in ('IN_PROGRESS', 'COMPLETED'))
           or not exists (
             select 1 from ride_status_history h
              where h.ride_id = t.ride_id and h.at > now() - interval '2 minutes'
           )
         )
    `);
    // Y los de quien ya no puede recibir carreras (cerró turno, pausa, suspensión) sin pasar por aquí.
    const colgados = await this.db.execute<{ driver_id: string }>(sql`
      select t.driver_id from turnos t join drivers d on d.id = t.driver_id
       where t.ride_id is null
         and (d.status <> 'AVAILABLE' or not d.active
              or not exists (select 1 from driver_shifts s where s.driver_id = d.id and s.ended_at is null))
    `);
    for (const { driver_id: driverId } of colgados.rows) await this.sacar(driverId, 'cerro_turno', { avisar: false });
  }

  /* --------------------------------------------------------- lo que se ve */

  async paraElConductor(driverId: string): Promise<TurnoDelConductor> {
    const activos = this.activos();
    const colas = await this.resumenDeColas();
    const donde = activos ? await this.posicionDe(driverId) : null;
    const aqui = donde ? this.colaDe(donde) : null;
    const [fila] = await this.db.select().from(turnos).where(and(eq(turnos.driverId, driverId), isNull(turnos.rideId))).limit(1);
    let turno: TurnoDelConductor['turno'] = null;
    if (fila) {
      const orden = await this.enOrden(fila.colaId);
      const puesto = orden.findIndex((e) => e.driverId === driverId) + 1;
      turno = {
        colaId: fila.colaId,
        cola: this.colas().porId(fila.colaId)?.nombre ?? fila.colaId,
        puesto,
        de: orden.length,
        desde: fila.desde.toISOString(),
        conservaHasta: fila.fueraDesde
          ? new Date(fila.fueraDesde.getTime() + this.ajustes().esperaFueraMin * 60_000).toISOString()
          : null,
      };
    }
    const a = this.ajustes();
    return {
      activos,
      aqui: aqui ? { id: aqui.id, nombre: aqui.nombre } : null,
      ubicado: donde !== null,
      turno,
      colas,
      esperaFueraMin: a.esperaFueraMin,
      sancionMin: a.sancionMin,
    };
  }

  /**
   * Lo que la oferta le dice al conductor además de la dirección (etapa 3):
   * el barrio del cliente, si el punto es aproximado, y si le llega por su
   * turno (y qué pierde si no la acepta) o por cercanía conservando el puesto.
   */
  async paraLaOferta(
    driverId: string,
    ride: { pickupLat: number | null; pickupLng: number | null; pickupSource: string | null; pickupNivel: string | null },
    deTurno: string | null,
  ): Promise<{
    porTurnos: true;
    barrio: string | null;
    aproximado: boolean;
    turno?: { cola: string; puesto: number; sancionMin: number };
    conservaPuesto?: boolean;
  }> {
    const sinUbicar = ride.pickupSource === 'sin_ubicar' || ride.pickupNivel === 'en_duda' || ride.pickupLat === null || ride.pickupLng === null;
    const barrio = sinUbicar ? null : (this.colaDe({ lat: ride.pickupLat!, lng: ride.pickupLng! })?.nombre ?? null);
    const aproximado = sinUbicar || ride.pickupNivel === 'aproximada';
    if (deTurno) {
      const orden = await this.enOrden(deTurno).catch(() => []);
      const puesto = Math.max(1, orden.findIndex((e) => e.driverId === driverId) + 1);
      return { porTurnos: true, barrio, aproximado, turno: { cola: this.colas().porId(deTurno)?.nombre ?? deTurno, puesto, sancionMin: this.ajustes().sancionMin } };
    }
    const enturnado = await this.redis.hexists(redisKeys.turnos, driverId).catch(() => 0);
    return { porTurnos: true, barrio, aproximado, conservaPuesto: enturnado === 1 };
  }

  /** Cada cola con cuántos hay y cuántas carreras han salido hoy. Sin nombres de nadie. */
  async resumenDeColas(): Promise<ColaResumen[]> {
    const [enCola, servicios] = await Promise.all([
      this.db.execute<{ cola_id: string; n: number }>(
        sql`select cola_id, count(*)::int as n from turnos where ride_id is null group by cola_id`,
      ),
      this.db.execute<{ cola_id: string; n: number }>(sql`
        select cola_id, count(*)::int as n from rides
         where cola_id is not null and assigned_at is not null and created_at >= ${INICIO_DEL_DIA}
         group by cola_id
      `),
    ]);
    const cuantos = new Map(enCola.rows.map((r) => [r.cola_id, r.n]));
    const hoy = new Map(servicios.rows.map((r) => [r.cola_id, r.n]));
    return this.colas()
      .todas()
      .map((c) => ({ id: c.id, nombre: c.nombre, tipo: c.tipo, enCola: cuantos.get(c.id) ?? 0, serviciosHoy: hoy.get(c.id) ?? 0 }));
  }

  async paraElPanel(): Promise<ColasDelPanel> {
    const a = this.ajustes();
    const colas = await this.resumenDeColas();
    const [libres, suspendidos] = await Promise.all([
      this.db.execute<{ n: number }>(sql`
        select count(*)::int as n from drivers d
         where d.status = 'AVAILABLE' and d.active
           and exists (select 1 from driver_shifts s where s.driver_id = d.id and s.ended_at is null)
           and not exists (select 1 from turnos t where t.driver_id = d.id and t.ride_id is null)
      `),
      this.db.execute<{ id: string; code: string; name: string; movil: string | null; motivo: string; hasta: Date }>(sql`
        select d.id, d.code, d.name, d.motivo_suspension as motivo, d.suspendido_hasta as hasta,
               (select v.internal_number from driver_shifts s join vehicles v on v.id = s.vehicle_id
                 where s.driver_id = d.id and s.ended_at is null limit 1) as movil
          from drivers d
         where d.suspendido_hasta > now() and d.motivo_suspension like ${`${MOTIVO_DE_SANCION_POR_TURNO}%`}
         order by d.suspendido_hasta
      `),
    ]);
    return {
      activos: a.turnos,
      enturnados: colas.reduce((n, c) => n + c.enCola, 0),
      libresSinEnturnarse: libres.rows[0]?.n ?? 0,
      suspendidos: suspendidos.rows.map((s) => ({
        driverId: s.id,
        codigo: s.code,
        conductor: s.name,
        movil: s.movil,
        motivo: s.motivo.replace(/^Automática:\s*/, ''),
        hasta: new Date(s.hasta).toISOString(),
      })),
      colas,
    };
  }

  /** Una cola por dentro, para la oficina: quién ocupa cada puesto y lo que pasó hoy. */
  async detalle(colaId: string): Promise<ColaDetalle> {
    const cola = this.colas().porId(colaId);
    if (!cola) throw new AppError('NOT_FOUND', 'Esa cola no existe');
    const resumen = (await this.resumenDeColas()).find((c) => c.id === colaId)!;
    const espera = this.ajustes().esperaFueraMin * 60_000;
    const filas = await this.db.execute<{
      driver_id: string;
      code: string;
      name: string;
      movil: string | null;
      placa: string | null;
      desde: Date;
      fuera_desde: Date | null;
      motivo_fuera: string | null;
      con_oferta: boolean;
    }>(sql`
      select t.driver_id, d.code, d.name, t.desde, t.fuera_desde, t.motivo_fuera,
             v.internal_number as movil, v.plate as placa,
             exists (select 1 from ride_offers o
                      where o.driver_id = t.driver_id and o.response = 'pending'
                        and o.revoked_at is null and o.expires_at > now()) as con_oferta
        from turnos t
        join drivers d on d.id = t.driver_id
        left join driver_shifts s on s.driver_id = d.id and s.ended_at is null
        left join vehicles v on v.id = s.vehicle_id
       where t.cola_id = ${colaId} and t.ride_id is null
       order by t.desde, t.driver_id
    `);
    const puestos: PuestoDeCola[] = filas.rows.map((f, i) => ({
      puesto: i + 1,
      driverId: f.driver_id,
      codigo: f.code,
      conductor: f.name,
      movil: f.movil,
      placa: f.placa,
      desde: new Date(f.desde).toISOString(),
      estado: f.fuera_desde ? (f.motivo_fuera === 'sin_senal' ? 'sin_senal' : 'fuera') : f.con_oferta ? 'con_oferta' : 'esperando',
      conservaHasta: f.fuera_desde ? new Date(new Date(f.fuera_desde).getTime() + espera).toISOString() : null,
    }));
    const eventos = await this.db.execute<{
      id: string;
      at: Date;
      driver_id: string;
      code: string;
      name: string;
      movil: string | null;
      tipo: EventoDeCola['tipo'];
      detalle: string | null;
      actor: string | null;
    }>(sql`
      select e.id, e.at, e.driver_id, d.code, d.name, e.tipo, e.detalle, e.actor,
             (select v.internal_number from driver_shifts s join vehicles v on v.id = s.vehicle_id
               where s.driver_id = d.id and s.started_at <= e.at
               order by s.started_at desc limit 1) as movil
        from turnos_eventos e join drivers d on d.id = e.driver_id
       where e.cola_id = ${colaId} and e.at >= ${INICIO_DEL_DIA}
       order by e.at desc
       limit 100
    `);
    return {
      ...resumen,
      puestos,
      hoy: eventos.rows.map((e) => ({
        id: e.id,
        at: new Date(e.at).toISOString(),
        driverId: e.driver_id,
        codigo: e.code,
        conductor: e.name,
        movil: e.movil,
        tipo: e.tipo,
        detalle: e.detalle,
        actor: e.actor,
      })),
    };
  }

  /** Si ahora mismo le está sonando una oferta. */
  async tieneOfertaViva(driverId: string): Promise<boolean> {
    const r = await this.db.execute<{ hay: boolean }>(sql`
      select exists (select 1 from ride_offers o
                      where o.driver_id = ${driverId} and o.response = 'pending'
                        and o.revoked_at is null and o.expires_at > now()) as hay
    `);
    return r.rows[0]?.hay === true;
  }

  /* ------------------------------------------------------------ por dentro */

  private async puestoEn(tx: Escribe, driverId: string, colaId: string): Promise<number | null> {
    const filas = await tx
      .select({ driverId: turnos.driverId })
      .from(turnos)
      .where(and(eq(turnos.colaId, colaId), isNull(turnos.rideId)))
      .orderBy(asc(turnos.desde), asc(turnos.driverId));
    const i = filas.findIndex((f) => f.driverId === driverId);
    return i < 0 ? null : i + 1;
  }

  /** Al que acaba de quedar de segundo se le avisa, una vez. */
  private async avisarPuesto2(colaId: string): Promise<void> {
    try {
      const [segundo] = await this.db
        .select()
        .from(turnos)
        .where(and(eq(turnos.colaId, colaId), isNull(turnos.rideId)))
        .orderBy(asc(turnos.desde), asc(turnos.driverId))
        .offset(1)
        .limit(1);
      if (!segundo || segundo.avisadoPuesto2) return;
      await this.db.update(turnos).set({ avisadoPuesto2: true }).where(eq(turnos.driverId, segundo.driverId));
      const cola = this.colas().porId(colaId)?.nombre ?? 'tu cola';
      const cuerpo = `Vas de segundo en ${cola}. Prepárate: el próximo servicio puede ser tuyo.`;
      this.realtime.turnoCambio(segundo.driverId, { titulo: 'Puesto 2', texto: cuerpo });
      void this.push.notifyAviso(segundo.driverId, { clave: 'turno', titulo: 'Puesto 2', cuerpo }).catch(() => undefined);
    } catch (error) {
      this.logger.warn({ err: error, colaId }, 'No se avisó al del puesto 2');
    }
  }

  private avisarSalida(driverId: string, motivo: MotivoDeSalidaDeCola, cola: string, detalle?: string): void {
    const porQue: Partial<Record<MotivoDeSalidaDeCola, string>> = {
      no_acepto: `No aceptaste tu turno en ${cola} y saliste de la cola.${detalle ? ` ${detalle}` : ''}`,
      fuera_del_barrio: `Saliste de ${cola} y perdiste tu puesto. Para volver, enturnate de nuevo estando en el barrio.`,
      sin_senal: `No nos llegó tu ubicación y perdiste tu puesto en ${cola}. Revisa la señal y enturnate de nuevo.`,
      sacado: `La oficina te sacó de la cola de ${cola}. No tienes sanción.`,
      pausa: `Saliste de la cola de ${cola} porque estás en pausa.`,
    };
    const cuerpo = porQue[motivo];
    if (!cuerpo) return;
    const titulo = MOTIVO_DE_SALIDA_LABEL[motivo];
    this.realtime.turnoCambio(driverId, { titulo, texto: cuerpo });
    void this.push.notifyAviso(driverId, { clave: 'turno', titulo, cuerpo }).catch(() => undefined);
  }

  private async anotar(
    tx: Escribe,
    evento: { driverId: string; colaId: string; tipo: EventoDeCola['tipo']; detalle?: string | null; rideId?: string; actor?: string },
  ): Promise<void> {
    await tx.insert(turnosEventos).values({
      id: uuidv7(),
      driverId: evento.driverId,
      colaId: evento.colaId,
      tipo: evento.tipo,
      detalle: evento.detalle ?? null,
      rideId: evento.rideId ?? null,
      actor: evento.actor ?? null,
    });
  }

  /** La última ubicación, si es de ahora: con una vieja no se sabe dónde está. */
  private async posicionDe(driverId: string): Promise<Point | null> {
    const [lat, lng, at] = await this.redis.hmget(redisKeys.driverMeta(driverId), 'lat', 'lng', 'at');
    if (!lat || !lng || !at) return null;
    if (Date.now() - Number(at) > this.env.TURNOS_SIN_SENAL_SEG * 1000) return null;
    const punto = { lat: Number(lat), lng: Number(lng) };
    return Number.isFinite(punto.lat) && Number.isFinite(punto.lng) ? punto : null;
  }

  private async recordar(driverId: string, colaId: string, fuera: boolean): Promise<void> {
    await this.redis.hset(redisKeys.turnos, driverId, `${colaId}|${fuera ? 1 : 0}`).catch(() => undefined);
  }

  private async olvidar(driverId: string): Promise<void> {
    await this.redis.hdel(redisKeys.turnos, driverId).catch(() => undefined);
  }

  /** Reconstruye lo que Redis recuerda a partir de la base (al arrancar). */
  private async recordarTodos(): Promise<void> {
    const filas = await this.db.select().from(turnos).where(isNull(turnos.rideId));
    const escritura = this.redis.multi().del(redisKeys.turnos);
    for (const f of filas) escritura.hset(redisKeys.turnos, f.driverId, `${f.colaId}|${f.fueraDesde ? 1 : 0}`);
    await escritura.exec();
  }
}

/** Con esto empieza el motivo de la sanción por no aceptar el turno. */
export const MOTIVO_DE_SANCION_POR_TURNO = 'Automática: no aceptó su turno';
