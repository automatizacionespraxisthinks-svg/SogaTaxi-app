import { ZONA_HORARIA_LOCAL, conductorPuede, porQueNoPuede, resumenDeExigencias, sancionPorCancelar } from '@tax/shared';

/** «3:45 p. m.», en hora de Sogamoso. */
const horaLocal = (cuando: Date) =>
  new Intl.DateTimeFormat('es-CO', { timeZone: ZONA_HORARIA_LOCAL, hour: 'numeric', minute: '2-digit' }).format(cuando);
import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { DB, type Database, type Tx } from '../../db/db.module';
import { AuditService } from '../audit/audit.service';
import { driverPositions, driverShifts, drivers, rideDriverCancellations, rideOffers, rideStatusHistory, rides, vehicles } from '../../db/schema';
import { AppError } from '../../common/problem';
import { isUniqueViolation } from '../../common/pg-errors';
import { OutboxService } from '../integrations/outbox.service';
import { FleetService } from '../fleet/fleet.service';
import { ZonesService } from '../pricing/zones.service';
import { RidesService, type Actor } from '../rides/rides.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { PushService, type EstadoAviso } from '../push/push.service';
import { loadEnv } from '../../config/env';
import { REDIS, redisKeys } from '../../redis/redis.module';
import type { Redis } from 'ioredis';
import { OLEADA_A_TODOS, TODOS_EN_EL_RANGO, finDeSuspension, sigueSuspendido, type Oleada, type WaveLogEntry } from '@tax/shared';

export const DISPATCH_QUEUE = 'dispatch';
export const WAVE_TIMEOUT_JOB = 'wave-timeout';
/** Relanzar sola una carrera que agotó las oleadas (19/11/2026). */
export const AUTO_RELAUNCH_JOB = 'auto-relaunch';
/** Barrido periódico de carreras que se quedaron sin asignar. */
export const EXPIRE_UNASSIGNED_JOB = 'expire-unassigned';

export interface AutoRelaunchJob {
  rideId: string;
  /** El intento que se agotó: si la oficina ya la relanzó, no se repite. */
  intento: number;
}

/** Por qué la cerró el sistema; viaja a n8n en `ride.cancelled.cierre`. */
/** Reenviar los avisos que el teléfono no confirmó (21/11/2026). */
export const AVISO_REENVIO_JOB = 'aviso-reenvio';
export interface AvisoReenvioJob {
  rideId: string;
  wave: Oleada;
  intento: number;
}

export const CIERRE_SIN_CONDUCTOR = 'sin_conductor';
export const CIERRE_POR_INACTIVIDAD = 'caducada';

export interface WaveTimeoutJob {
  rideId: string;
  wave: Oleada;
  /**
   * El lanzamiento que lo programo. Si la oficina relanza la carrera, el
   * temporizador de un intento anterior no debe escalar el nuevo.
   */
  intento?: number;
}

export const SYSTEM: Actor = { kind: 'system', name: 'Despacho', role: 'sistema' };

/**
 * Lo que una oferta vale de más sobre el fin de su oleada.
 *
 * Al vencer la oleada, sus ofertas se alargan a la siguiente. Si vencieran
 * en el mismo instante en que corre el temporizador, un conductor que acepta
 * justo entonces recibiría «la oferta venció» de una carrera que sigue
 * abierta para él, y la PWA soltaría la oferta un momento antes de que le
 * llegue el plazo nuevo. Con el margen, el plazo nuevo llega antes.
 */
const MARGEN_OFERTA_MS = 5_000;

/**
 * Motor de despacho por oleadas (§5.2).
 *
 * Es un process manager: tres oleadas con radios y tiempos crecientes, con
 * temporizadores que sobreviven a un reinicio porque viven en BullMQ sobre
 * Redis, no en `setTimeout` dentro del proceso.
 *
 * La pieza crítica es `accept`: la exclusividad la decide la base de datos en
 * una sola sentencia, nunca la aplicación comparando en memoria.
 */
/**
 * El índice parcial `one_active_ride_per_driver` es el respaldo estructural de
 * §5.1: si el conductor ya tiene una carrera activa —una que se quedó colgada
 * tras una caída, por ejemplo—, la base rechaza la asignación aunque la
 * sentencia condicional sí hubiera encontrado esta carrera en Notificada.
 * Sin esta traducción, el conductor recibe un 500 opaco en mitad de la calle
 * en vez de saber que debe cerrar la carrera anterior.
 */
function traducirConductorOcupado(error: unknown): never {
  if (isUniqueViolation(error, 'one_active_ride_per_driver')) {
    throw new AppError('DRIVER_BUSY', 'Ya tienes una carrera activa. Termínala o llama a la oficina.');
  }
  throw error;
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    @InjectQueue(DISPATCH_QUEUE) private readonly queue: Queue<WaveTimeoutJob | AutoRelaunchJob>,
    private readonly fleet: FleetService,
    private readonly zones: ZonesService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeGateway,
    private readonly push: PushService,
    @Inject(forwardRef(() => RidesService))
    private readonly ridesService: RidesService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /* ----------------------------------------------------------- oleadas */

  /**
   * Lanza una oleada: busca candidatos en el radio de la zona, les crea una
   * oferta y programa el vencimiento.
   *
   * Si no hay nadie, no espera al temporizador: escala de inmediato, porque
   * esperar 45 segundos a nadie es tiempo regalado.
   */
  async startWave(rideId: string, wave: Oleada): Promise<void> {
    const ride = await this.ridesService.byId(rideId);

    // Una carrera sin asignar solo vuelve al despacho por `redispatch`, que
    // hace la transicion en nombre de quien relanza. Si se llegara aqui
    // directamente, el sistema no tiene permiso para sacarla de ahi.
    if (ride.status !== 'PENDING' && ride.status !== 'NOTIFIED') {
      this.logger.debug({ rideId, status: ride.status }, 'La carrera ya no admite oleadas');
      return;
    }

    // La zona no hace falta: el despacho es por cercanía, con los mismos
    // ajustes para toda la ciudad (ver `ZonesService.ajustesDespacho`).
    if (!ride.pickupLat || !ride.pickupLng) {
      throw new AppError('MISSING_LOCATION', 'La carrera no tiene punto de recogida');
    }

    /*
     * La oleada 1 abre un intento nuevo: al crear la carrera, y en cada
     * «Relanzar» de la oficina. Las demas siguen dentro del intento en curso.
     * Se incrementa en la propia sentencia para que dos relanzamientos
     * simultaneos no acaben con el mismo numero.
     */
    let intento = ride.intentoDespacho;
    if (wave === 1) {
      const [fila] = await this.db
        .update(rides)
        .set({ intentoDespacho: sql`${rides.intentoDespacho} + 1` })
        .where(eq(rides.id, rideId))
        .returning({ intento: rides.intentoDespacho });
      intento = fila!.intento;
    }

    const pickup = { lat: ride.pickupLat, lng: ride.pickupLng };
    // La cuarta ronda es «los más cercanos que haya»: no había nadie dentro
    // del tope. Ver `Oleada` en @tax/shared.
    const masCercanos = wave === OLEADA_A_TODOS;
    const ajustes = this.zones.ajustesDespacho();
    // La cuarta usa el tiempo de la tercera: no tiene configuración propia.
    const config = this.zones.waveConfig(masCercanos ? 3 : wave);
    // Tope de seguridad para todas las rondas: de quien lleva más que esto
    // sin reportar posición no se sabe dónde está.
    const topeDePosicionSeg = ajustes.posicionMaximaMin * 60;

    let candidates;

    /*
     * Los nuevos de esta oleada son quienes todavía no la recibieron en este
     * intento: los de oleadas anteriores ya la tienen, porque las oleadas
     * suman (ver `vivas` más abajo). Entre intentos sí se repite: si la
     * oficina relanza, es justo para volver a probar con quien no contestó.
     * Quien la rechazó queda fuera siempre: un «no» a esta carrera sigue
     * valiendo si se relanza.
     */
    const alreadyOffered = await this.db
      .select({ driverId: rideOffers.driverId })
      .from(rideOffers)
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          or(eq(rideOffers.intento, intento), eq(rideOffers.response, 'rejected')),
        ),
      );
    // Quien la soltó por fuerza mayor tampoco la vuelve a recibir (21/11/2026).
    const laSoltaron = await this.db
      .select({ driverId: rideDriverCancellations.driverId })
      .from(rideDriverCancellations)
      .where(eq(rideDriverCancellations.rideId, rideId));
    const excluidos = [...alreadyOffered, ...laSoltaron].map((row) => row.driverId);

    if (masCercanos) {
      /*
       * Sin tope de ronda, pero no a cualquiera (26/11/2026):
       *
       *  - solo a los que están a una distancia parecida a la del más
       *    cercano —hasta `margenKm` más lejos que él—: con los tres más
       *    cercanos a 3, 4 y 12 km, el de 12 podía aceptar primero y cruzar
       *    la ciudad;
       *  - y en cada reintento el margen y el cupo crecen. Antes, si los
       *    tres más cercanos no contestaban, cada reintento volvía a avisar
       *    a los mismos tres y el cuarto nunca se enteraba.
       */
      const vuelta = (ride.waveLog ?? []).filter((e) => e.wave === OLEADA_A_TODOS).length + 1;
      const disponibles = await this.fleet.findCandidates(
        pickup,
        ajustes.lejanos.hastaKm,
        ride.vehicleType,
        TODOS_EN_EL_RANGO,
        excluidos,
        { medioPago: ride.medioPago, servicio: ride.servicio },
        topeDePosicionSeg,
      );
      const porDistancia = [...disponibles].sort((a, b) => a.distanceKm - b.distanceKm);
      const tope = (porDistancia[0]?.distanceKm ?? 0) + ajustes.lejanos.margenKm * vuelta;
      candidates = porDistancia
        .filter((c) => c.distanceKm <= tope)
        .slice(0, ajustes.lejanos.candidatos * vuelta);
    } else {
      candidates = await this.fleet.findCandidates(
        pickup,
        config.radiusKm,
        ride.vehicleType,
        config.candidates,
        excluidos,
        // Solo entre los que reciben ese medio de pago y prestan ese servicio.
        { medioPago: ride.medioPago, servicio: ride.servicio },
        // La ronda 1 es para quien está de verdad a pocas cuadras: quien
        // lleva demasiado sin reportar posición entra desde la 2. En las
        // demás vale el tope de seguridad.
        wave === 1 ? Math.min(this.env.POSITION_OLEADA1_MAX_AGE_SECONDS, topeDePosicionSeg) : topeDePosicionSeg,
      );
    }

    /*
     * Las oleadas suman, no reemplazan (decisión de la empresa, 3/11/2026).
     *
     * Quien recibió la carrera en una oleada anterior y no contestó la sigue
     * teniendo en esta: con dos candidatos en la oleada 1 y tres en la 2, la
     * oleada 2 son cinco. Antes la oferta vencía con su oleada y el conductor
     * que tardó en sacar el teléfono se quedaba sin ella aunque nadie más la
     * hubiera tomado. Las ofertas solo vencen de verdad al agotarse todas las
     * oleadas, en `escalate`.
     */
    const vivas =
      wave === 1
        ? []
        : await this.db
            .select({
              id: rideOffers.id,
              driverId: rideOffers.driverId,
              distanceKm: rideOffers.distanceKm,
              etaMinutes: rideOffers.etaMinutes,
            })
            .from(rideOffers)
            .where(
              and(
                eq(rideOffers.rideId, rideId),
                eq(rideOffers.intento, intento),
                eq(rideOffers.response, 'pending'),
                isNull(rideOffers.revokedAt),
              ),
            );

    // Sin nuevos y sin nadie esperando, no hay a quién darle tiempo.
    if (candidates.length === 0 && vivas.length === 0) {
      this.logger.log({ rideId, wave }, 'Oleada sin candidatos: se escala de inmediato');
      await this.registrarOleada(rideId, {
        wave,
        intento,
        startedAt: new Date().toISOString(),
        expiresAt: null,
        radiusKm: masCercanos ? null : config.radiusKm,
        candidates: 0,
        ...(masCercanos ? { masCercanos: true } : {}),
      });
      // Directo, sin el cerrojo de `escalate`: o es la oleada 1 de un
      // intento nuevo, o ya se está dentro del paso que lo tomó.
      await this.escalarReservado(rideId, wave);
      return;
    }

    const expiresAt = new Date(Date.now() + config.timeoutSeconds * 1000);
    // La oferta vale unos segundos más que la oleada: ver `MARGEN_OFERTA_MS`.
    const ofertaVence = new Date(expiresAt.getTime() + MARGEN_OFERTA_MS);

    /*
     * El temporizador va ANTES que las ofertas, no despues.
     *
     * Si la cola falla al final, la carrera ya esta Notificada, los
     * conductores ya recibieron el aviso y nadie la va a vencer nunca: se
     * queda colgada para siempre sin pasar a «sin asignar». Programandolo
     * primero, si la cola falla, la oleada falla entera y el error sube.
     *
     * El identificador fijo evita dos temporizadores para la misma oleada si
     * `startWave` se llamara dos veces, y lleva el intento para que el de un
     * relanzamiento no choque con el del anterior. Va SIN dos puntos: BullMQ
     * 6 rechaza un identificador propio con «:» salvo que tenga exactamente
     * tres partes. El formato anterior, `<id>:wave:<n>`, las tenia por pura
     * casualidad; al anadirle el intento paso a cuatro y BullMQ lo rechazo.
     */
    await this.queue.add(
      WAVE_TIMEOUT_JOB,
      { rideId, wave, intento },
      {
        jobId: `${rideId}_i${intento}_w${wave}`,
        delay: config.timeoutSeconds * 1000,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

    // El id de cada oferta se conoce antes de guardarla: viaja en el aviso
    // para que el teléfono confirme que le llegó (ver PushService).
    const idOferta = new Map(candidates.map((candidate) => [candidate.driverId, uuidv7()]));
    if (candidates.length > 0) {
      await this.db.insert(rideOffers).values(
        candidates.map((candidate) => ({
          id: idOferta.get(candidate.driverId)!,
          rideId,
          driverId: candidate.driverId,
          wave,
          intento,
          distanceKm: candidate.distanceKm,
          etaMinutes: candidate.etaMinutes,
          expiresAt: ofertaVence,
          response: 'pending' as const,
        })),
      );
    }

    // Las de antes siguen: se les alarga el plazo hasta el fin de esta oleada.
    if (vivas.length > 0) {
      await this.db
        .update(rideOffers)
        .set({ expiresAt: ofertaVence })
        .where(
          and(
            inArray(
              rideOffers.id,
              vivas.map((v) => v.id),
            ),
            eq(rideOffers.response, 'pending'),
          ),
        );
    }

    // La primera oleada es la que mueve la carrera a Notificada; las
    // siguientes solo cambian el número de oleada.
    const retirarLasNuevas = async () => {
      if (candidates.length === 0) return;
      await this.db
        .update(rideOffers)
        .set({ response: 'revoked', revokedAt: new Date() })
        .where(and(inArray(rideOffers.id, [...idOferta.values()]), eq(rideOffers.response, 'pending')));
    };
    if (ride.status !== 'NOTIFIED') {
      try {
        await this.ridesService.transition(rideId, 'NOTIFIED', SYSTEM, {
          note: `Oleada ${wave}`,
          patch: { wave },
        });
      } catch (error) {
        // La cancelaron o la asignaron a mano mientras salía la oleada.
        await retirarLasNuevas();
        throw error;
      }
    } else {
      /*
       * Solo si sigue Notificada (25/11/2026). Entre leer la carrera arriba y
       * llegar aquí, alguien pudo aceptarla: entonces las ofertas recién
       * creadas sobran, se retiran y no se avisa a nadie.
       */
      const sigue = await this.db
        .update(rides)
        .set({ wave })
        .where(and(eq(rides.id, rideId), eq(rides.status, 'NOTIFIED')))
        .returning({ id: rides.id });
      if (sigue.length === 0) {
        await retirarLasNuevas();
        this.logger.log({ rideId, wave }, 'La carrera se asignó mientras se lanzaba la oleada');
        return;
      }
    }

    await this.registrarOleada(rideId, {
      wave,
      intento,
      startedAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      radiusKm: masCercanos ? null : config.radiusKm,
      candidates: candidates.length,
      ...(masCercanos ? { masCercanos: true } : {}),
      ...(wave === 1 ? {} : { arrastrados: vivas.length }),
    });

    const zoneName = ride.zoneId ? this.zones.byId(ride.zoneId)?.name : undefined;
    // Desde el segundo intento la carrera ya dio una vuelta sin conductor.
    const urgente = intento >= 2;
    const esperandoMin = Math.round((Date.now() - new Date(ride.createdAt).getTime()) / 60000);
    const oferta = (c: { distanceKm: number; etaMinutes: number; offerId?: string }) => ({
      rideId,
      urgente,
      ...(c.offerId ? { offerId: c.offerId, firma: this.push.firmaAcuse(c.offerId) } : {}),
      code: ride.code,
      pickupText: ride.pickupText,
      pickupReference: ride.pickupReference,
      pagoElectronico: ride.pagoElectronico,
      medioPago: ride.medioPago,
      servicio: ride.servicio,
      passengers: ride.passengers,
      distanceKm: c.distanceKm,
      etaMinutes: c.etaMinutes,
      expiresAt: ofertaVence.toISOString(),
      wave,
    });

    /*
     * A los que ya la tenían, solo por el socket: la PWA abierta alarga la
     * cuenta atrás en vez de soltar la oferta. Sin push: su aviso de la
     * oleada anterior sigue en la pantalla bloqueada —es `requireInteraction`
     * y no se cierra solo— y al tocarlo la PWA pregunta por la oferta viva.
     * Un aviso por oleada a la misma persona sería ruido.
     */
    for (const viva of vivas) {
      this.realtime.offerToDriver(viva.driverId, oferta({ ...viva, offerId: viva.id }));
    }

    for (const candidate of candidates) {
      const offerId = idOferta.get(candidate.driverId)!;
      this.realtime.offerToDriver(candidate.driverId, oferta({ ...candidate, offerId }));

      /*
       * El push va además del socket, no en su lugar: con la aplicación
       * abierta el socket ya entregó y el aviso solo confirma; con el
       * teléfono bloqueado es lo único que llega. Enviarlo no puede frenar
       * la oleada, así que no se espera.
       */
      void this.avisar(candidate.driverId, offerId, {
        rideId,
        code: ride.code,
        zona: zoneName,
        venceEn: ofertaVence,
        urgente,
        esperandoMin,
      });
    }

    // A los que no confirmen que les llegó, se les vuelve a mandar una vez.
    if (candidates.length > 0 && this.env.AVISO_REENVIO_SEG > 0) {
      await this.queue
        .add(
          AVISO_REENVIO_JOB,
          { rideId, wave, intento },
          {
            jobId: `${rideId}_i${intento}_w${wave}_reaviso`,
            delay: this.env.AVISO_REENVIO_SEG * 1000,
            removeOnComplete: true,
            removeOnFail: true,
          },
        )
        .catch((error: unknown) => this.logger.warn({ err: error, rideId }, 'No se programó el reenvío de avisos'));
    }

    this.logger.log(
      { rideId, wave, candidatos: candidates.length, arrastrados: vivas.length, radioKm: config.radiusKm },
      'Oleada lanzada',
    );
  }

  /**
   * Manda el aviso de una oferta y anota qué pasó (21/11/2026). Nunca frena
   * la oleada: si algo falla, queda dicho en la oferta y en el registro.
   */
  private async avisar(
    driverId: string,
    offerId: string,
    datos: Omit<Parameters<PushService['notifyOffer']>[1], 'offerId'>,
    reenvio = false,
  ): Promise<void> {
    // Antes del push: es la foto del momento en que salió por el socket.
    const conectado = await this.realtime.conductorConectado(driverId);
    let estado: EstadoAviso | 'solo_app';
    try {
      estado = await this.push.notifyOffer(driverId, { ...datos, offerId });
    } catch (error) {
      this.logger.warn({ err: error, driverId }, 'Aviso no entregado');
      estado = 'fallido';
    }
    /*
     * El aviso web no salió, pero la aplicación estaba conectada y la oferta
     * le salió por ahí (30/11/2026). Es lo normal en la aplicación de Android,
     * que no usa avisos web: el panel la marcaba «Sin avisos activos» en rojo
     * a un conductor al que le estaba sonando. «Sin dispositivo» queda para
     * cuando de verdad no había por dónde: ni aplicación conectada ni avisos.
     */
    if (estado !== 'enviado' && conectado) estado = 'solo_app';
    if (estado !== 'enviado' && estado !== 'solo_app') {
      this.logger.warn({ driverId, rideId: datos.rideId, estado }, 'El aviso de la oferta no salió');
    }
    await this.db
      .update(rideOffers)
      .set({ aviso: reenvio && estado === 'enviado' ? 'reenviado' : estado, avisoEnviadoAt: new Date() })
      .where(eq(rideOffers.id, offerId))
      .catch((error: unknown) => this.logger.warn({ err: error, offerId }, 'No se anotó el aviso'));
  }

  /**
   * Reenvío de avisos sin confirmar (21/11/2026).
   *
   * A los AVISO_REENVIO_SEG de lanzar una oleada, las ofertas de esa oleada
   * que siguen vivas y cuyo teléfono no confirmó el aviso se vuelven a
   * mandar, una sola vez. Cubre el aviso que el servicio de push aceptó pero
   * el teléfono no recibió (reposo profundo, red caída un momento).
   */
  async reenviarAvisos(rideId: string, wave: Oleada, intento: number): Promise<number> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'NOTIFIED' || ride.intentoDespacho !== intento) return 0;

    const sinConfirmar = await this.db
      .select({ id: rideOffers.id, driverId: rideOffers.driverId, expiresAt: rideOffers.expiresAt })
      .from(rideOffers)
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.intento, intento),
          eq(rideOffers.wave, wave),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
          isNull(rideOffers.recibidaAt),
          gt(rideOffers.expiresAt, new Date()),
        ),
      );
    const zona = ride.zoneId ? this.zones.byId(ride.zoneId)?.name : undefined;
    const esperandoMin = Math.round((Date.now() - new Date(ride.createdAt).getTime()) / 60000);
    await Promise.all(
      sinConfirmar.map((o) =>
        this.avisar(
          o.driverId,
          o.id,
          { rideId, code: ride.code, zona, venceEn: o.expiresAt, urgente: intento >= 2, esperandoMin },
          true,
        ),
      ),
    );
    if (sinConfirmar.length) this.logger.log({ rideId, wave, reenviados: sinConfirmar.length }, 'Avisos sin confirmar reenviados');
    return sinConfirmar.length;
  }

  /**
   * Anota la oleada en la carrera y se la cuenta al panel en vivo.
   *
   * Se anade al final del arreglo en la propia sentencia, sin leer antes:
   * dos oleadas no corren a la vez sobre la misma carrera, pero si alguna
   * vez lo hicieran, una lectura-y-escritura perderia una de las dos.
   */
  private async registrarOleada(rideId: string, entrada: WaveLogEntry): Promise<void> {
    await this.db
      .update(rides)
      .set({ waveLog: sql`${rides.waveLog} || ${JSON.stringify([entrada])}::jsonb` })
      .where(eq(rides.id, rideId));

    this.realtime.rideWave(rideId, entrada);
  }

  /**
   * Relanzar el despacho de una carrera sin asignar (§5.3).
   *
   * La maquina de estados solo deja que un OPERADOR saque una carrera de
   * «sin asignar»: es el quien decide volver a intentarlo, y asi tiene que
   * quedar en la bitacora. Antes se relanzaba llamando a `startWave`, que
   * hace las transiciones en nombre del sistema, y la maquina la rechazaba.
   * Relanzar no funciono nunca cuando encontraba a alguien: si no habia
   * nadie en el radio, pasaba en silencio; si lo habia, daba error.
   *
   * Si el relanzamiento no encuentra a nadie, la carrera vuelve sola a «sin
   * asignar» por el camino de siempre, y la bitacora cuenta que se intento.
   */
  async redispatch(rideId: string, actor: Actor, note = 'Relanzar despacho'): Promise<void> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'UNASSIGNED') {
      throw new AppError(
        'INVALID_TRANSITION',
        `Solo se relanza una carrera sin asignar; esta está en ${ride.status}`,
      );
    }

    await this.ridesService.transition(rideId, 'NOTIFIED', actor, { note });
    await this.startWave(rideId, 1);
  }

  /**
   * El relanzamiento automático programado al agotar las oleadas.
   *
   * Solo actúa si la carrera sigue sin asignar y en el mismo intento: si
   * entretanto la oficina la relanzó, la asignó o el cliente la canceló, no
   * hace nada. Así nunca se pisa con una decisión de una persona.
   */
  async autoRelaunch(rideId: string, intento: number): Promise<void> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'UNASSIGNED' || ride.intentoDespacho !== intento) {
      this.logger.debug({ rideId, intento, status: ride.status }, 'Relanzamiento automático innecesario');
      return;
    }
    await this.redispatch(rideId, SYSTEM, 'Relanzamiento automático: nadie la tomó en las oleadas');
  }

  /**
   * Red de seguridad: cierra las carreras que llevan demasiado tiempo sin
   * asignar (19/11/2026).
   *
   * Una carrera sin asignar cuenta como abierta, y mientras exista el cliente
   * no puede pedir otra. El camino normal ya no las deja ahí —relanza y, si
   * tampoco, las cierra—, pero una que la oficina dejó sin asignar, o cuyo
   * temporizador se perdió, bloqueaba al cliente indefinidamente.
   */
  /**
   * Cierra los turnos que se quedaron abiertos sin enviar ubicación
   * (30/11/2026, decisión de la empresa).
   *
   * Un conductor que se iba a la casa sin cerrar el turno seguía «en turno»
   * para siempre: no recibía carreras —el tope de «Ubicación vieja» lo
   * dejaba fuera—, pero inflaba la cuenta de taxis en servicio y sus horas
   * de turno. Ahora, al pasar ese mismo tope (20 minutos de fábrica) sin una
   * sola ubicación, el turno se cierra solo.
   *
   *  - Nunca con una carrera en curso: sin señal y con pasajero no se toca.
   *  - La pausa no lo salva: en pausa la aplicación también envía ubicación.
   *  - El turno termina en la última ubicación que mandó, no ahora.
   *  - Cinco minutos antes se le avisa al teléfono, una sola vez: la PWA no
   *    envía con el celular bloqueado (iPhone), y con abrirla sigue en turno.
   *  - La sesión no se cierra: para volver abre turno, sin PIN.
   *
   * La última ubicación sale de Redis y, si esa clave ya no está (reinicio
   * de Redis), del histórico de Postgres; si nunca mandó ninguna, cuenta
   * desde que abrió el turno.
   */
  async cerrarTurnosSinUbicacion(): Promise<number> {
    const topeMin = this.zones.ajustesDespacho().posicionMaximaMin;
    const topeMs = topeMin * 60_000;
    // El aviso previo, cinco minutos antes; con topes muy cortos, a la mitad.
    const avisoMs = topeMs - Math.min(5 * 60_000, topeMs / 2);
    const ahora = Date.now();

    const abiertos = await this.db
      .select({
        shiftId: driverShifts.id,
        driverId: drivers.id,
        name: drivers.name,
        code: drivers.code,
        plate: vehicles.plate,
        startedAt: driverShifts.startedAt,
        ultimaGuardada: sql<Date | string | null>`(
          select max(${driverPositions.recordedAt}) from ${driverPositions}
          where ${driverPositions.driverId} = ${drivers.id}
            and ${driverPositions.recordedAt} >= ${driverShifts.startedAt}
        )`,
      })
      .from(driverShifts)
      .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .where(
        and(
          isNull(driverShifts.endedAt),
          inArray(drivers.status, ['AVAILABLE', 'PAUSED']),
          // Un turno recién abierto no puede llevar el tope sin ubicación.
          lt(driverShifts.startedAt, new Date(ahora - avisoMs)),
        ),
      );

    let cerrados = 0;
    for (const turno of abiertos) {
      try {
        const enRedis = Number((await this.redis.hget(redisKeys.driverMeta(turno.driverId), 'at')) ?? 0);
        const guardada = turno.ultimaGuardada ? new Date(turno.ultimaGuardada).getTime() : 0;
        const ultima = Math.max(enRedis, guardada, turno.startedAt.getTime());
        const sinUbicacionMs = ahora - ultima;
        if (sinUbicacionMs < avisoMs) continue;

        if (sinUbicacionMs < topeMs) {
          // Una sola vez por cada silencio: la clave lleva la última ubicación.
          const primera = await this.redis.set(`turno:aviso:${turno.shiftId}:${ultima}`, '1', 'EX', 3600, 'NX');
          if (primera) {
            const faltan = Math.max(1, Math.ceil((topeMs - sinUbicacionMs) / 60_000));
            await this.push.notifyAviso(turno.driverId, {
              clave: 'turno',
              titulo: 'Tu turno está por cerrarse',
              cuerpo: `No llega tu ubicación. Abre la aplicación antes de ${faltan} min para seguir en turno.`,
            });
          }
          continue;
        }

        if (await this.fleet.tieneCarreraActiva(turno.driverId)) continue;

        await this.fleet.closeShift(turno.driverId, new Date(ultima));
        cerrados += 1;

        const motivo = `Llevabas ${topeMin} minutos sin enviar ubicación. Abre turno para seguir recibiendo carreras.`;
        // Para cuando abra la aplicación: casi nunca la tiene abierta ahora.
        await this.fleet.anotarCierreAutomatico(turno.driverId, motivo);
        this.realtime.turnoCerrado(turno.driverId, motivo);
        await this.push.notifyAviso(turno.driverId, {
          clave: 'turno',
          titulo: 'Tu turno se cerró',
          cuerpo: motivo,
        });
        await this.audit.record({
          actorId: undefined,
          actorName: 'Sistema',
          role: 'system',
          action: `Cerró el turno del móvil ${turno.plate} por ${topeMin} minutos sin ubicación`,
          entity: 'drivers',
          entityId: turno.code,
          after: { movil: turno.plate, ultimaUbicacion: new Date(ultima).toISOString(), topeMin },
        });
      } catch (error) {
        this.logger.warn({ err: error, driverId: turno.driverId }, 'No se pudo cerrar un turno sin ubicación');
      }
    }
    if (cerrados) this.logger.log({ cerrados, topeMin }, 'Turnos cerrados por no enviar ubicación');
    return cerrados;
  }

  async expireStaleUnassigned(): Promise<number> {
    await this.rescatarNotificadasColgadas().catch((error: unknown) =>
      this.logger.warn({ err: error }, 'Falló el rescate de carreras notificadas'),
    );
    // Nunca antes de que le toque al relanzamiento automático, aunque la
    // configuración ponga una espera más larga que la caducidad.
    const segundos = Math.max(
      this.env.CADUCIDAD_SIN_CONDUCTOR_MIN * 60,
      this.env.RELANZAMIENTO_ESPERA_SEG + 60,
      this.env.REINTENTO_URGENTE_ESPERA_SEG + 60,
    );
    const limite = new Date(Date.now() - segundos * 1000);
    const viejas = await this.db
      .select({ id: rides.id, code: rides.code })
      .from(rides)
      .where(and(eq(rides.status, 'UNASSIGNED'), lt(rides.updatedAt, limite)))
      .limit(50);

    let cerradas = 0;
    for (const { id, code } of viejas) {
      /*
       * Con BUSCAR_HASTA_CANCELAR no se cierra: se vuelve a buscar. Una
       * carrera quieta aquí es un temporizador perdido (reinicio de la API,
       * cola caída), no un cliente que se rindió.
       */
      if (this.env.BUSCAR_HASTA_CANCELAR) {
        try {
          await this.redispatch(id, SYSTEM, 'Relanzamiento automático: llevaba sin asignar demasiado tiempo');
          cerradas += 1;
        } catch (error) {
          this.logger.warn({ err: error, rideId: id }, 'No se pudo relanzar una carrera sin asignar');
        }
        continue;
      }
      try {
        await this.ridesService.cancel(
          id,
          'La solicitud caducó por inactividad: siguió sin conductor demasiado tiempo',
          SYSTEM,
          { cierre: CIERRE_POR_INACTIVIDAD },
        );
        cerradas += 1;
        this.realtime.alertOffice({
          kind: 'no_driver',
          rideId: id,
          code,
          message: `${code}: se cerró por inactividad, llevaba demasiado tiempo sin conductor`,
        });
      } catch (error) {
        // Otra cosa la movió en el mismo instante (la oficina la relanzó, el
        // cliente la canceló): no es un error, la próxima pasada ya no la ve.
        this.logger.warn({ err: error, rideId: id }, 'No se pudo cerrar una carrera sin asignar');
      }
    }
    if (cerradas) this.logger.log({ cerradas }, 'Carreras sin asignar cerradas por inactividad');
    return cerradas;
  }

  /**
   * Vence la oleada: si nadie aceptó, pasa a la siguiente —con los de esta
   * todavía dentro— o se da por agotada.
   */
  async expireWave(rideId: string, wave: Oleada, intento?: number): Promise<void> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'NOTIFIED') return;

    // Un temporizador de un intento anterior no toca el actual.
    if (intento !== undefined && intento !== ride.intentoDespacho) {
      this.logger.debug({ rideId, wave, intento }, 'Temporizador de un intento anterior: se ignora');
      return;
    }

    /*
     * Ni el de una oleada que ya quedó atrás. Pasa cuando todos rechazan: se
     * escala en el acto, y el temporizador de esa oleada sigue programado.
     * Sin esto, al vencer lanzaba otra vez la oleada siguiente.
     */
    if (ride.wave !== wave) {
      this.logger.debug({ rideId, wave, actual: ride.wave }, 'Temporizador de una oleada ya pasada: se ignora');
      return;
    }

    // Las ofertas no se tocan aquí: siguen vivas en la próxima oleada, y
    // vencen todas juntas cuando se agoten (`escalate`).
    await this.escalate(rideId, wave);
  }

  /**
   * Pasa de la oleada `wave` a la siguiente, o la da por agotada. Una sola
   * vez por oleada e intento (25/11/2026): al vencer la oleada y con el
   * último rechazo a la vez, las dos llamadas escalaban. La segunda chocaba
   * con el índice único de ofertas o con INVALID_TRANSITION, y ese error le
   * llegaba al conductor que acababa de rechazar.
   *
   * Son dos piezas:
   *  - un cerrojo en Redis mientras dura el paso, para que dos llamadas no
   *    corran a la vez. Se suelta siempre al terminar y caduca solo en 30 s:
   *    si la API muere a mitad, el reintento del temporizador (BullMQ) o el
   *    barrido de cada minuto encuentran el camino libre. Con una reserva
   *    larga, ese reintento se la encontraba tomada y la carrera se quedaba
   *    «Notificada» para siempre;
   *  - con el cerrojo ya tomado, se vuelve a mirar la carrera: si la oleada
   *    ya avanzó o la carrera dejó de buscar conductor, quien llega tarde no
   *    hace nada.
   */
  private async escalate(rideId: string, wave: Oleada): Promise<void> {
    const clave = redisKeys.escalada(rideId);
    const gano = await this.redis.set(clave, '1', 'EX', 30, 'NX');
    if (gano !== 'OK') {
      this.logger.debug({ rideId, wave }, 'Otra llamada está escalando esta carrera');
      return;
    }
    try {
      const ride = await this.ridesService.byId(rideId);
      if (ride.status !== 'NOTIFIED' || ride.wave !== wave) {
        this.logger.debug(
          { rideId, wave, status: ride.status, actual: ride.wave },
          'La oleada ya quedó atrás: no se escala',
        );
        return;
      }
      await this.escalarReservado(rideId, wave);
    } finally {
      await this.redis.del(clave).catch(() => undefined);
    }
  }

  /**
   * Red de seguridad (25/11/2026): una carrera «Notificada» sin ninguna
   * oferta viva y quieta hace rato perdió su temporizador (reinicio de la
   * API, cola caída, un fallo a mitad de una oleada). Se escala desde donde
   * quedó. Nadie más la miraba: `expireStaleUnassigned` solo ve las «Sin
   * asignar».
   */
  async rescatarNotificadasColgadas(): Promise<number> {
    const limite = new Date(Date.now() - 3 * 60_000);
    const colgadas = await this.db.execute<{ id: string; wave: number | null }>(sql`
      select r.id, r.wave
        from rides r
       where r.status = 'NOTIFIED'
         and r.updated_at < ${limite}
         and not exists (
           select 1 from ride_offers o
            where o.ride_id = r.id
              and o.response = 'pending'
              and o.revoked_at is null
              and o.expires_at > now()
         )
       limit 50
    `);
    let rescatadas = 0;
    for (const { id, wave } of colgadas.rows) {
      try {
        await this.escalate(id, (wave ?? 1) as Oleada);
        rescatadas += 1;
      } catch (error) {
        this.logger.warn({ err: error, rideId: id }, 'No se pudo rescatar una carrera notificada sin ofertas');
      }
    }
    if (rescatadas) this.logger.warn({ rescatadas }, 'Carreras notificadas sin ofertas vivas: se escalaron');
    return rescatadas;
  }

  private async escalarReservado(rideId: string, wave: Oleada): Promise<void> {
    if (wave < 3) {
      await this.startWave(rideId, (wave + 1) as 2 | 3);
      return;
    }

    /*
     * Los más cercanos que haya (26/11/2026). Si en las tres rondas de este
     * intento no hubo a quién avisar —no hay ningún taxi dentro del tope—,
     * el más cercano disponible sigue siendo el más cercano aunque esté a
     * 6 km: es el caso de una vereda. Si sí hubo a quién avisar y nadie
     * aceptó, no se abre: la carrera se relanza cerca.
     */
    if (wave === 3 && this.zones.ajustesDespacho().lejanos.candidatos > 0) {
      const actual = await this.ridesService.byId(rideId);
      const [avisados] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(rideOffers)
        .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.intento, actual.intentoDespacho)));
      if ((avisados?.n ?? 0) === 0) {
        await this.startWave(rideId, OLEADA_A_TODOS);
        return;
      }
    }

    // Agotadas las oleadas: estado Sin asignar, evento y alerta sonora en el
    // panel (§5.2, punto 5).
    const ride = await this.ridesService.byId(rideId);

    // Puede llegar aquí desde Notificada (nadie aceptó) o desde Pendiente
    // (ninguna oleada encontró candidatos). El segundo caso es el que deja a
    // la carrera muda si no se contempla.
    if (ride.status !== 'NOTIFIED' && ride.status !== 'PENDING') return;

    /*
     * Ahora sí vencen, todas a la vez: cada oleada las fue alargando. Quedan
     * como «No contestó», que es lo que el panel muestra en la pestaña de
     * oleadas: el registro tiene que decir a quién se le ofreció y qué hizo,
     * no solo quién aceptó. Acotado al intento en curso.
     */
    await this.db
      .update(rideOffers)
      .set({ response: 'expired' })
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.intento, ride.intentoDespacho),
          eq(rideOffers.response, 'pending'),
        ),
      );

    /*
     * La nota distingue «nadie la vio» de «la vieron y nadie la tomo»: son
     * problemas distintos —faltan conductores, o sobran y no la quieren— y
     * la oficina no los arregla igual. Se cuentan las ofertas del intento en
     * curso, porque un relanzamiento sin nadie en el radio pasa por
     * Notificada sin haber avisado a nadie. Y sin numeros: con la ronda
     * final las oleadas ya no son siempre tres.
     */
    const [ofertas] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(rideOffers)
      .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.intento, ride.intentoDespacho)));
    const nadieLaVio = ride.status === 'PENDING' || (ofertas?.n ?? 0) === 0;

    /*
     * Con pago electrónico se dice: la carrera no se abre a los demás, así
     * que la salida casi siempre es preguntarle al cliente si puede pagar en
     * efectivo, cambiarla y relanzar. La oficina y n8n tienen que saberlo
     * para no buscar el problema donde no está.
     */
    const electronico = ride.pagoElectronico;
    // «Nequi · Lleva mascota»: lo que la carrera exige y achica la lista.
    // En mitad de la frase, «pago electrónico» va en minúscula; «Nequi» no.
    const exige = resumenDeExigencias(ride).replace(/^Pago electrónico/, 'pago electrónico');
    const conQuien = exige ? `conductores con ${exige}` : 'conductores';
    const motivo = nadieLaVio
      ? `Ninguna oleada encontró ${conQuien}`
      : exige
        ? `Nadie con ${exige} aceptó la carrera`
        : 'Nadie aceptó la carrera';

    /*
     * Relanzamiento automático (19/11/2026). El intento 1 es el lanzamiento
     * original; cada relanzamiento suma uno. Mientras queden relanzamientos,
     * la carrera pasa a Sin asignar con `ride.no_driver` —n8n le escribe al
     * cliente «Estamos buscando un vehículo para su servicio»— y se programa
     * el relanzamiento, que vuelve a avisar a los conductores. Cuando ya no
     * quedan, se cierra: n8n le pide al cliente que vuelva a intentarlo y el
     * cliente queda libre para pedir otro taxi.
     */
    /*
     * Con BUSCAR_HASTA_CANCELAR (21/11/2026) se relanza siempre: la búsqueda
     * solo la corta una cancelación. Al cliente se le escribe una sola vez,
     * al agotarse el primer intento («Estamos buscando…»); los siguientes
     * siguen en silencio hasta que un conductor acepte. La oficina oye la
     * alerta la primera vez y luego cada cinco intentos, para enterarse sin
     * tener que intervenir.
     */
    const sinLimite = this.env.BUSCAR_HASTA_CANCELAR;
    const relanzar = sinLimite || ride.intentoDespacho <= this.env.RELANZAMIENTOS_AUTOMATICOS;

    if (relanzar) {
      const primero = ride.intentoDespacho <= 1;
      const espera = primero ? this.env.RELANZAMIENTO_ESPERA_SEG : this.env.REINTENTO_URGENTE_ESPERA_SEG;
      await this.ridesService.transition(rideId, 'UNASSIGNED', SYSTEM, {
        note: primero
          ? `${motivo}: se relanza automáticamente`
          : `${motivo} (intento ${ride.intentoDespacho}): se vuelve a avisar como urgente`,
        ...(primero || !sinLimite
          ? {
              event: {
                type: 'ride.no_driver' as const,
                payload: {
                  pagoElectronico: electronico,
                  medioPago: ride.medioPago,
                  servicio: ride.servicio,
                  relanzamiento: true,
                  intento: ride.intentoDespacho,
                },
              },
            }
          : {}),
      });
      await this.queue.add(
        AUTO_RELAUNCH_JOB,
        { rideId, intento: ride.intentoDespacho },
        {
          // Sin dos puntos, como los temporizadores de oleada.
          jobId: `${rideId}_relanzar_i${ride.intentoDespacho}`,
          delay: espera * 1000,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
      if (primero || ride.intentoDespacho % 5 === 0) {
        this.realtime.alertOffice({
          kind: 'no_driver',
          rideId,
          code: ride.code,
          message: sinLimite
            ? `${ride.code}: ${motivo.toLowerCase()}; se sigue buscando sola (intento ${ride.intentoDespacho})`
            : `${ride.code}: ${motivo.toLowerCase()}; se relanza sola en ${espera} s`,
        });
      }
      return;
    }

    // Sin relanzamientos: Sin asignar sin evento (el aviso al cliente va con
    // la cancelación, uno solo) y enseguida cerrada.
    await this.ridesService.transition(rideId, 'UNASSIGNED', SYSTEM, { note: motivo });
    await this.ridesService.cancel(
      rideId,
      `${motivo}: no se consiguió conductor y la solicitud se cerró`,
      SYSTEM,
      { cierre: CIERRE_SIN_CONDUCTOR },
    );

    this.realtime.alertOffice({
      kind: 'no_driver',
      rideId,
      code: ride.code,
      message: `${ride.code}: ${motivo.toLowerCase()}; sin más relanzamientos, se cerró y se le pidió al cliente volver a intentarlo`,
    });
  }

  /* ------------------------------------------------ fuerza mayor (21/11) */

  /**
   * El conductor suelta la carrera por fuerza mayor antes de recoger al
   * cliente: se varó, un accidente, una emergencia.
   *
   * Antes la carrera se cancelaba y el cliente se quedaba sin taxi hasta que
   * volviera a escribir. Ahora vuelve a buscar: se libera al conductor, se le
   * avisa al cliente que se le está buscando otro (`ride.no_driver` con
   * `conductorCancelo`), se lanza la oleada 1 sin él, y cuando otro acepte el
   * evento es `ride.reassigned`: «Le asignamos otro taxi». La cancelación del
   * conductor queda en `ride_driver_cancellations`, que es de donde Reportes
   * la cuenta, porque la carrera ya no termina cancelada.
   */
  async soltarPorFuerzaMayor(
    rideId: string,
    conductor: { id: string; name: string; code: string },
    motivo: { clave: string; texto: string },
    at?: { lat: number; lng: number },
  ) {
    const antes = await this.ridesService.byId(rideId);

    /*
     * La sanción (27/11/2026) se DECIDE antes de soltar la carrera —la nota
     * del historial la menciona— pero se APLICA después: si soltarla falla
     * (la oficina la reasignó o la canceló en ese instante, o es un segundo
     * toque), el conductor no puede quedar suspendido por una carrera que no
     * llegó a soltar. Y se aplica antes de `releaseDriver`, que mira si quedó
     * suspendido para cerrarle el turno en vez de dejarlo disponible.
     */
    const [previas] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(rideDriverCancellations)
      .where(
        and(
          eq(rideDriverCancellations.driverId, conductor.id),
          inArray(rideDriverCancellations.motivo, ['falla_mecanica', 'accidente', 'emergencia']),
          sql`${rideDriverCancellations.createdAt} >= date_trunc('day', now() at time zone 'America/Bogota') at time zone 'America/Bogota'`,
        ),
      );
    const sancion = sancionPorCancelar(motivo.clave, previas?.n ?? 0);
    let suspendidoHasta: Date | null = null;

    await this.ridesService.transition(rideId, 'NOTIFIED', SYSTEM, {
      note: `${conductor.name} (${conductor.code}) canceló: ${motivo.texto}. Se busca otro taxi.${
        sancion ? ` Quedó suspendido ${sancion.minutos} minutos.` : ''
      }`,
      at,
      patch: { driverId: null, vehicleId: null, assignedAt: null, arrivedAt: null },
      event: {
        type: 'ride.no_driver',
        payload: {
          pagoElectronico: antes.pagoElectronico,
          medioPago: antes.medioPago,
          servicio: antes.servicio,
          conductorCancelo: true,
          motivo: motivo.clave,
          // En qué iba: si ya estaba en el punto, el cliente lo estaba viendo.
          desde: antes.status,
        },
      },
    });
    await this.db.insert(rideDriverCancellations).values({
      id: uuidv7(),
      rideId,
      driverId: conductor.id,
      motivo: motivo.clave,
      motivoTexto: motivo.texto,
      desde: antes.status,
      lat: at?.lat ?? null,
      lng: at?.lng ?? null,
    });
    if (sancion) {
      suspendidoHasta = await this.fleet.sancionar(
        conductor.id,
        sancion.minutos,
        `Automática: ${sancion.razon} (${antes.code}: ${motivo.texto}).`,
      );
      await this.audit.record({
        actorId: undefined,
        actorName: 'Sistema',
        role: 'system',
        action: `Suspendió un conductor por ${sancion.minutos} minutos por cancelar una carrera`,
        entity: 'drivers',
        entityId: conductor.code,
        after: { hasta: suspendidoHasta.toISOString(), carrera: antes.code, motivo: motivo.clave, razon: sancion.razon },
      });
    }
    await this.releaseDriver(conductor.id);
    if (sancion && suspendidoHasta) {
      this.realtime.turnoCerrado(
        conductor.id,
        `Quedó suspendido ${sancion.minutos} minutos por cancelar una carrera que ya había aceptado. Puede volver a las ${horaLocal(suspendidoHasta)}.`,
      );
    }

    this.realtime.alertOffice({
      kind: 'driver_cancelled',
      rideId,
      code: antes.code,
      message: `${conductor.name} (${conductor.code}) canceló ${antes.code}: ${motivo.texto}. Se está buscando otro taxi solo.${
        sancion ? ` Quedó suspendido ${sancion.minutos} minutos: ${sancion.razon}.` : ''
      }`,
    });

    await this.startWave(rideId, 1);
    return {
      ...(await this.ridesService.byId(rideId)),
      // Para que la aplicación del conductor se lo diga en el acto.
      sancion: sancion && suspendidoHasta ? { minutos: sancion.minutos, hasta: suspendidoHasta.toISOString(), razon: sancion.razon } : null,
    };
  }

  /* ---------------------------------------------------------- aceptación */

  /**
   * Aceptación de una oferta: RF-23, exclusividad garantizada por la base.
   *
   * Es una sola sentencia condicional. Si dos conductores aceptan a la vez,
   * PostgreSQL serializa los UPDATE y solo el primero encuentra la fila en
   * estado `NOTIFIED`; al segundo le devuelve cero filas y recibe «carrera ya
   * tomada». La app nunca compara quién llegó primero.
   */
  async accept(rideId: string, driverId: string, actor: Actor) {
    const eventIds: string[] = [];
    const revokedDrivers: string[] = [];

    const resultado = await this.db
      .transaction((tx) => this.aceptarEnTx(tx, rideId, driverId, actor, eventIds, revokedDrivers))
      .catch(traducirConductorOcupado);

    if (resultado === 'ya_era_suya') return this.ridesService.byId(rideId);
    return this.trasAceptar(rideId, driverId, actor, eventIds, revokedDrivers);
  }

  /** Lo que se hace al confirmar la asignación: avisos y pantallas. */
  private async trasAceptar(
    rideId: string,
    driverId: string,
    actor: Actor,
    eventIds: string[],
    revokedDrivers: string[],
  ) {
    await this.outbox.notify(eventIds);

    // Tras el commit, el socket retira la oferta de las otras pantallas en
    // menos de un segundo (§5.1), y el push la retira de los teléfonos que
    // la tengan en la pantalla bloqueada.
    this.realtime.revokeOffer(rideId);
    for (const loser of revokedDrivers) {
      void this.push.revokeOffer(loser, rideId).catch(() => undefined);
    }
    const ride = await this.ridesService.byId(rideId);
    this.realtime.rideChanged(ride);

    this.logger.log({ rideId, driverId, actor: actor.name }, 'Carrera asignada');
    return ride;
  }

  /**
   * La aceptación atómica, dentro de la transacción de quien llama: la de
   * `accept` o la de `assignManually`, que así crea la oferta y la acepta en
   * un solo commit.
   *
   * Devuelve `ya_era_suya` si la carrera ya está asignada a este mismo
   * conductor: un reintento tras una caída de red no es «otro aceptó».
   */
  private async aceptarEnTx(
    tx: Tx,
    rideId: string,
    driverId: string,
    actor: Actor,
    eventIds: string[],
    revokedDrivers: string[],
  ): Promise<'aceptada' | 'ya_era_suya'> {
    const result = await tx.execute<{ id: string; code: string; version: number; pago_electronico: boolean; medio_pago: string; servicio: string | null }>(sql`
      update rides
         set status = 'ASSIGNED',
             driver_id = ${driverId},
             -- El taxi con el que va: el del turno abierto. Sin esto la
             -- carrera no sabía qué placa la llevó.
             vehicle_id = (
               select s.vehicle_id from driver_shifts s
                where s.driver_id = ${driverId} and s.ended_at is null
                limit 1
             ),
             assigned_at = now(),
             version = version + 1,
             updated_at = now()
       where id = ${rideId}
         and status = 'NOTIFIED'
         and exists (
           select 1 from ride_offers o
            where o.ride_id = ${rideId}
              and o.driver_id = ${driverId}
              and o.expires_at > now()
              and o.revoked_at is null
              and o.response = 'pending'
         )
         -- Sin turno abierto no se toma carrera (17/11/2026): antes un
         -- conductor que había cerrado turno aceptaba igual una oferta
         -- que le quedó en pantalla, y la carrera salía sin taxi.
         and exists (
           select 1 from driver_shifts s
            where s.driver_id = ${driverId} and s.ended_at is null
         )
         -- En pausa no se toma carrera (25/11/2026), aunque le quedara una
         -- oferta en pantalla.
         and not exists (
           select 1 from drivers d where d.id = ${driverId} and d.status = 'PAUSED'
         )
      returning id, code, version, pago_electronico, medio_pago, servicio
    `);

    const row = result.rows[0];
    if (!row) {
      // Sin fila de vuelta hay dos causas posibles, y al conductor le
      // importa la diferencia: o alguien se adelantó, o su oferta venció.
      const [ride] = await tx
        .select({ status: rides.status, driverId: rides.driverId })
        .from(rides)
        .where(eq(rides.id, rideId))
        .limit(1);

      if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
      // El mismo conductor repitió «Aceptar» porque no le llegó la respuesta
      // (señal mala): ya es suya, no «otro aceptó primero».
      if (ride.driverId === driverId && ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(ride.status)) {
        return 'ya_era_suya';
      }
      if (ride.status !== 'NOTIFIED') {
        throw new AppError('RIDE_ALREADY_TAKEN', 'Otro conductor aceptó la carrera primero');
      }
      const [turno] = await tx
        .select({ id: driverShifts.id })
        .from(driverShifts)
        .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
        .limit(1);
      if (!turno) {
        throw new AppError('DRIVER_BUSY', 'No tienes turno abierto: abre el turno para tomar carreras.');
      }
      const [yo] = await tx
        .select({ status: drivers.status })
        .from(drivers)
        .where(eq(drivers.id, driverId))
        .limit(1);
      if (yo?.status === 'PAUSED') {
        throw new AppError('DRIVER_BUSY', 'Estás en pausa: vuelve a estar disponible para tomar carreras.');
      }
      throw new AppError('OFFER_NOT_VALID', 'La oferta venció o fue revocada');
    }

    // En la misma transacción: el conductor pasa a En carrera, las demás
    // ofertas se revocan y el evento entra al outbox (§5.1).
    await tx.update(drivers).set({ status: 'ON_RIDE' }).where(eq(drivers.id, driverId));

    /*
     * El historial también va aquí dentro.
     *
     * La aceptación no pasa por `RidesService.transition` —necesita la
     * sentencia atómica—, así que si no se escribe a mano, la bitácora
     * salta de «Notificada» a «Conductor en el sitio» y el momento de la
     * asignación desaparece. Es la fila que sostiene RF-44 (tiempo hasta
     * la asignación) y la que explica quién tomó la carrera.
     */
    const driver = await tx
      .select({
        name: drivers.name,
        code: drivers.code,
        plate: vehicles.plate,
        vehicleType: vehicles.type,
        movil: vehicles.internalNumber,
      })
      .from(drivers)
      .leftJoin(rides, eq(rides.id, rideId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId))
      .where(eq(drivers.id, driverId))
      .limit(1);

    await tx.insert(rideStatusHistory).values({
      id: uuidv7(),
      rideId,
      fromStatus: 'NOTIFIED',
      toStatus: 'ASSIGNED',
      actor: actor.kind,
      actorName: driver[0]?.name ?? actor.name,
      actorId: driverId,
      note: actor.kind === 'operator' ? 'Asignación manual' : undefined,
    });

    await this.audit.record(
      {
        actorId: actor.id,
        actorName: actor.name,
        role: actor.role ?? actor.kind,
        action: 'Aceptó la carrera',
        entity: 'rides',
        entityId: row.code,
        before: { status: 'NOTIFIED' },
        after: { status: 'ASSIGNED', driverId, version: row.version },
        ip: actor.ip,
      },
      tx as unknown as Database,
    );

    await tx
      .update(rideOffers)
      .set({ response: 'accepted', respondedAt: new Date() })
      .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.driverId, driverId)));

    // Se anota a quién se le retira para poder quitarle también el aviso
    // del teléfono: si no, le quedaría en pantalla una carrera que ya no
    // puede tomar.
    const revoked = await tx
      .update(rideOffers)
      .set({ response: 'revoked', revokedAt: new Date() })
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
        ),
      )
      .returning({ driverId: rideOffers.driverId });

    revokedDrivers.push(...revoked.map((row) => row.driverId));

    /*
     * Si otro conductor la había soltado por fuerza mayor, para el cliente
     * es un taxi nuevo: «Le asignamos otro taxi» (21/11/2026).
     */
    const [soltada] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(rideDriverCancellations)
      .where(eq(rideDriverCancellations.rideId, rideId));
    eventIds.push(
      await this.outbox.enqueue(tx, {
        type: (soltada?.n ?? 0) > 0 ? 'ride.reassigned' : 'ride.assigned',
        rideId,
        rideCode: row.code,
        rideVersion: row.version,
        /*
         * Lo que el cliente necesita para reconocer el taxi: quién va, su
         * código interno y la placa. n8n lo usa para el aviso de
         * «ya va en camino» sin tener que pedir el detalle de la carrera.
         */
        payload: {
          code: row.code,
          driverId,
          pagoElectronico: row.pago_electronico,
          medioPago: row.medio_pago,
          servicio: row.servicio,
          driver: {
            id: driverId,
            code: driver[0]?.code ?? null,
            name: driver[0]?.name ?? null,
            plate: driver[0]?.plate ?? null,
            vehicleType: driver[0]?.vehicleType ?? null,
            // El número del móvil en la empresa («002»), si el taxi lo tiene.
            movil: driver[0]?.movil ?? null,
          },
        },
      }),
    );

    return 'aceptada';
  }

  /** Rechazo explícito: no espera al vencimiento para seguir buscando. */
  async reject(rideId: string, driverId: string): Promise<void> {
    await this.db
      .update(rideOffers)
      .set({ response: 'rejected', respondedAt: new Date() })
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.driverId, driverId),
          eq(rideOffers.response, 'pending'),
        ),
      );

    const ride = await this.ridesService.byId(rideId);
    const [pending] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(rideOffers)
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.intento, ride.intentoDespacho),
          eq(rideOffers.response, 'pending'),
        ),
      );

    // Si era el último que la tenía —de esta oleada o de las anteriores, que
    // siguen dentro—, se pasa a la siguiente ya.
    if ((pending?.count ?? 0) === 0 && ride.status === 'NOTIFIED') {
      // El rechazo ya quedó guardado: si escalar falla, es problema del
      // despacho (el temporizador de la oleada lo reintenta), no del
      // conductor, que no tiene que ver un error por haber dicho que no.
      await this.escalate(rideId, (ride.wave ?? 1) as Oleada).catch((error: unknown) =>
        this.logger.error({ err: error, rideId }, 'No se pudo escalar tras el rechazo'),
      );
    }
  }

  /** Asignación manual del operador sobre una carrera sin asignar (§5.3). */
  async assignManually(rideId: string, driverId: string, actor: Actor) {
    const expiresAt = new Date(Date.now() + 120_000);

    /*
     * La mano del operador no se salta las reglas del conductor: a un
     * suspendido no se le asigna nada, y una carrera con pago electrónico
     * solo a quien lo recibe. Si el cliente acepta pagar en efectivo, se
     * cambia primero la carrera y después se asigna.
     */
    const [conductor] = await this.db
      .select({
        name: drivers.name,
        aceptaPagoElectronico: drivers.aceptaPagoElectronico,
        capacidades: drivers.capacidades,
        suspendidoHasta: drivers.suspendidoHasta,
      })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!conductor) throw new AppError('NOT_FOUND', 'El conductor no existe');
    if (sigueSuspendido(conductor.suspendidoHasta)) {
      throw new AppError(
        'DRIVER_SUSPENDED',
        `${conductor.name} está suspendido hasta el ${finDeSuspension(conductor.suspendidoHasta!)}`,
      );
    }
    const ride = await this.ridesService.byId(rideId);
    const sinPapeles = await this.fleet.impedimentoPorDocumentos(driverId);
    if (sinPapeles) {
      throw new AppError('DOCUMENTS_EXPIRED', `${conductor.name} no puede recibir carreras: ${sinPapeles}`);
    }
    const impedimento = porQueNoPuede(conductor, ride);
    if (impedimento) {
      throw new AppError(
        'DRIVER_NO_ELECTRONIC_PAYMENT',
        ride.servicio && conductorPuede(conductor, { medioPago: ride.medioPago })
          ? `${conductor.name} ${impedimento}. Elige a otro conductor.`
          : `${conductor.name} ${impedimento}. Elige a otro, o cambia el medio de pago si el cliente puede.`,
      );
    }

    /*
     * Se crea una oferta vigente para este conductor y se acepta con la misma
     * sentencia atómica: la asignación manual no se salta la exclusividad.
     *
     * Antes de eso, con la carrera bloqueada (17/11/2026):
     *  - solo se asigna una carrera que todavía no tiene conductor. Antes se
     *    ponía en «Notificada» sin mirar, así que se podía revivir una
     *    terminada o quitársela a otro conductor a mitad de camino;
     *  - el conductor tiene que estar en turno y libre: sin turno la carrera
     *    salía sin taxi, y en carrera quedaba con dos;
     *  - la oferta es del intento de despacho en curso. Con el intento 1 fijo,
     *    un conductor que ya había tenido esa oferta vencida chocaba con el
     *    índice único, la aceptación fallaba y la carrera quedaba «Notificada»
     *    sin temporizador, colgada para siempre.
     *
     * Y la aceptación va en la MISMA transacción (25/11/2026). Antes la
     * carrera se pasaba a «Notificada» en un commit y se aceptaba en otro: si
     * el conductor tomaba otra oferta en medio, la aceptación fallaba y una
     * carrera que venía de «Sin asignar» quedaba «Notificada» sin
     * temporizador, y `expireStaleUnassigned` no la veía. Ahora, si falla, no
     * cambia nada.
     */
    const eventIds: string[] = [];
    const revokedDrivers: string[] = [];
    await this.db.transaction(async (tx) => {
      const [actual] = await tx
        .select({ status: rides.status, intento: rides.intentoDespacho, code: rides.code })
        .from(rides)
        .where(eq(rides.id, rideId))
        .for('update')
        .limit(1);
      if (!actual) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
      if (!['PENDING', 'NOTIFIED', 'UNASSIGNED'].includes(actual.status)) {
        throw new AppError(
          'INVALID_TRANSITION',
          `La carrera ${actual.code} ya no está buscando conductor: no se le puede asignar uno.`,
        );
      }

      const [turno] = await tx
        .select({ status: drivers.status })
        .from(driverShifts)
        .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
        .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
        .limit(1);
      if (!turno) {
        throw new AppError('DRIVER_BUSY', `${conductor.name} no tiene turno abierto: no se le puede asignar.`);
      }
      if (turno.status !== 'AVAILABLE') {
        throw new AppError(
          'DRIVER_BUSY',
          turno.status === 'ON_RIDE'
            ? `${conductor.name} ya va en otra carrera.`
            : `${conductor.name} está en pausa: que vuelva a estar disponible, o elige a otro.`,
        );
      }

      if (actual.status !== 'NOTIFIED') {
        await tx
          .update(rides)
          .set({ status: 'NOTIFIED', version: sql`${rides.version} + 1`, updatedAt: new Date() })
          .where(eq(rides.id, rideId));
        await tx.insert(rideStatusHistory).values({
          id: uuidv7(),
          rideId,
          fromStatus: actual.status,
          toStatus: 'NOTIFIED',
          actor: actor.kind,
          actorName: actor.name,
          actorId: actor.id,
          note: 'Asignación manual',
        });
      }

      const intento = Math.max(1, actual.intento);
      await tx
        .insert(rideOffers)
        .values({
          id: uuidv7(),
          rideId,
          driverId,
          wave: 3,
          intento,
          distanceKm: 0,
          etaMinutes: 0,
          expiresAt,
          response: 'pending',
        })
        .onConflictDoUpdate({
          target: [rideOffers.rideId, rideOffers.driverId, rideOffers.wave, rideOffers.intento],
          set: { response: 'pending', revokedAt: null, respondedAt: null, expiresAt },
        });

      await this.aceptarEnTx(tx, rideId, driverId, actor, eventIds, revokedDrivers);
    }).catch(traducirConductorOcupado);

    return this.trasAceptar(rideId, driverId, actor, eventIds, revokedDrivers);
  }

  async revokeOffers(rideId: string): Promise<void> {
    await this.db
      .update(rideOffers)
      .set({ response: 'revoked', revokedAt: new Date() })
      .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.response, 'pending')));

    this.realtime.revokeOffer(rideId);
  }

  /**
   * El conductor queda libre al terminar o cancelarse su carrera. Si lo
   * suspendieron mientras la hacía, en vez de volver a la espera se le
   * cierra el turno: la suspensión le dejó terminar la carrera, no seguir.
   */
  async releaseDriver(driverId: string): Promise<void> {
    if (await this.fleet.suspensionDe(driverId)) {
      await this.fleet.closeShift(driverId);
      return;
    }
    await this.fleet.setStatus(driverId, 'AVAILABLE');
  }
}
