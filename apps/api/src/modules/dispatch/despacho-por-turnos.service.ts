import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { and, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import {
  ETAPA_DE_BUSQUEDA_LABEL,
  RECORDATORIOS_MAXIMOS,
  distanciasDeCercania,
  estimateEtaMinutes,
  haversineKm,
  porQueNoPuede,
  type AjustesTurnos,
  type EtapaDeBusqueda,
  type NivelDeRecogida,
  type Oleada,
  type VehicleType,
  type Point,
  type WaveLogEntry,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { driverShifts, drivers, rideDriverCancellations, rideOffers, rides, vehicles, type EstadoDeBusqueda } from '../../db/schema';
import { AppError } from '../../common/problem';
import { loadEnv } from '../../config/env';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { RealtimeGateway, type OfferPush } from '../../realtime/realtime.gateway';
import { FleetService, type ExigenciasDeCarrera, type LibreParaDespacho } from '../fleet/fleet.service';
import { MOTIVO_DE_SANCION_POR_TURNO, TurnosService, type Enturnado } from '../fleet/turnos.service';
import { ZonesService } from '../pricing/zones.service';
import { PushService } from '../push/push.service';
import { RidesService, type Actor } from '../rides/rides.service';
import { vueltaNueva } from './estado-de-busqueda';
import { AVISO_REENVIO_JOB, CIERRE_SIN_CONDUCTOR, DISPATCH_QUEUE, GRACIA_DE_ACEPTACION_MS } from './dispatch.constants';

/** El temporizador de cada paso de la búsqueda. */
export const PASO_DE_TURNOS_JOB = 'turnos-paso';
/** La pasada de las colas: quién salió del barrio, quién perdió la señal. */
export const BARRIDO_DE_TURNOS_JOB = 'turnos-barrido';

export interface PasoDeTurnosJob {
  rideId: string;
  intento: number;
  paso: number;
}

/** Lo que el despacho de siempre le presta a este: el aviso al teléfono y el registro de rondas. */
export interface AyudasDelDespacho {
  avisar(
    driverId: string,
    offerId: string,
    datos: { rideId: string; code: string; zona?: string; venceEn: Date; urgente: boolean; esperandoMin: number },
    reenvio?: boolean,
  ): Promise<void>;
  registrar(rideId: string, entrada: WaveLogEntry): Promise<void>;
}

type Carrera = typeof rides.$inferSelect;

const SISTEMA: Actor = { kind: 'system', name: 'Despacho', role: 'sistema' };

/** Un taxi en la vista previa del despacho: quién es, por qué le toca y cuánto tarda. */
export interface TaxiDeLaVista {
  driverId: string;
  code: string;
  /** al_lado: pegado al cliente · turno: el de la cola del barrio o paradero · cercania: el libre más cercano. */
  por: 'al_lado' | 'turno' | 'cercania';
  /** Su puesto en la cola, si está enturnado en la del cliente. */
  puesto: number | null;
  distanciaM: number;
  etaMin: number;
}

/**
 * A quién le va a llegar una carrera en este punto si se crea ahora
 * (14/12/2026): el mismo orden del despacho, sin ofrecerle nada a nadie.
 * Es una foto: entre la vista y la carrera puede moverse la flota.
 */
export interface VistaDelDespacho {
  /** El barrio o paradero cuya cola manda; null si la dirección está en duda o no hay cola. */
  cola: { nombre: string; tipo: string } | null;
  /** El punto es aproximado: no hay «al lado» (los turnos del barrio sí). */
  aproximado: boolean;
  /** Los que se llaman uno a uno, en orden (al lado y turnos). */
  enOrden: TaxiDeLaVista[];
  /** Al lado del cliente, sin turno: se les ofrece a todos a la vez (los 5 más cercanos). */
  alLadoATodos: TaxiDeLaVista[];
  /** Cuántos son en total los de `alLadoATodos`. */
  alLadoTotal: number;
  /** El libre más cercano de la cercanía (después de los turnos). */
  masCercano: TaxiDeLaVista | null;
  /** Cuántos reciben la oferta en la cercanía (como en `darPaso`, también los llamados antes). */
  libresEnCercania: number;
  /** Sin nadie dentro de la cercanía: el más cercano que exista, a quien se le avisa al final. */
  masLejos: TaxiDeLaVista | null;
  /** Libres dentro de la cercanía que ahora atienden la oferta de otro cliente. */
  conOtraOferta: number;
  cercaniaMaxKm: number;
  turnoSeg: number;
}

/**
 * El número de «ronda» con que se guarda cada parte de la búsqueda. El móvil
 * que escogió la oficina va con los más cercanos: tampoco tiene tope de
 * distancia si después cambia la recogida.
 */
export const RONDA: Record<EtapaDeBusqueda, Oleada> = { movil: 4, al_lado: 1, turno: 2, cercania: 3, mas_cercanos: 4 };

/**
 * Lo que la oferta vale de más sobre su plazo: quien acepta en el último
 * segundo no puede encontrarse con «la oferta venció» por lo que tardó la red.
 *
 * En los pasos que cierran sus ofertas al terminar (al lado, turno, los más
 * cercanos y la última distancia de la cercanía), la oferta vence al plazo
 * justo, el teléfono ve eso, la aceptación tiene este margen de gracia y el
 * paso se cierra después de él (auditoría del 12/12/2026).
 * Antes el teléfono veía plazo + margen y el paso se cerraba al plazo: quien
 * aceptaba en esos últimos segundos perdía la carrera y, si era su turno,
 * salía de la cola con sanción.
 */
const MARGEN_OFERTA_MS = GRACIA_DE_ACEPTACION_MS;
const MARGEN_OFERTA_SEG = MARGEN_OFERTA_MS / 1000;
/** Cuánto se les da a los más cercanos que existan: están lejos y la piensan más. */
const ESPERA_MAS_CERCANOS_SEG = 30;
/** Si una vuelta se acabó enseguida (no había a quién avisar), se espera esto antes de la otra. */
const PAUSA_ENTRE_VUELTAS_SEG = 15;
/** A quien no confirme que le llegó su turno se le vuelve a mandar a los pocos segundos. */
const REENVIO_DEL_TURNO_SEG = 4;

const RESERVAR = `local v = redis.call('get', KEYS[1]); if (not v) or v == ARGV[1] then redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]); return 1 else return 0 end`;
const SOLTAR_SI_ES_MIO = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

interface Libre extends LibreParaDespacho {
  point: Point;
  edadSeg: number;
  distanciaM: number;
}

interface Contexto {
  pickup: Point;
  tortuosidad: number;
  /** Los que pueden recibir esta carrera y se sabe dónde están, del más cercano al más lejano. */
  libres: Libre[];
  porId: Map<string, Libre>;
  /** No la reciben más: la rechazaron o la soltaron. */
  fuera: Set<string>;
  /** Ya tuvieron una oferta en esta vuelta, cualquiera. */
  ofrecidos: Set<string>;
  /** Los que ya tienen oferta de la cercanía en esta vuelta, en el estado que sea. */
  conOfertaDeCercania: Set<string>;
  /** Las ofertas de la cercanía que siguen esperando respuesta. */
  vivas: { id: string; driverId: string; recordatorios: number; distanceKm: number; etaMinutes: number }[];
  /** Todos los enturnados, cola por cola y en orden. */
  enturnados: Enturnado[];
  /** Conductor enturnado y presente en su barrio → su cola y su lugar en ella. */
  turnoDe: Map<string, { colaId: string; lugar: number }>;
}

/**
 * El despacho por turnos (etapa 2 del plan de arranque; reglas aprobadas el
 * 10 y el 11/12/2026). Busca taxi en este orden:
 *
 *  0. Si la oficina escogió un móvil al crear la carrera (27/12/2026), primero
 *     solo a él, con el mismo plazo de un turno. Si no la toma no pierde su
 *     puesto ni se le sanciona: se le avisa a la oficina y sigue lo de abajo.
 *  1. Al lado: los libres pegados al cliente, y de esos primero el enturnado
 *     del barrio. Con el punto aproximado, o en un paradero, se salta.
 *  2. Turnos: los enturnados de la cola del cliente, en orden, uno a la vez.
 *     Quien no acepta su turno sale de la cola y queda en pausa (la sanción).
 *     A quien no le llegó la oferta, o no puede con esa carrera, se le salta
 *     sin sanción.
 *  3. Cercanía: a todos los libres, cada vez más lejos. Gana el primero que
 *     acepte. En cada avance se les recuerda a quienes no han respondido. De
 *     la cola de otro barrio solo se avisa al de mejor turno.
 *  4. Si en todo eso no hubo a quién avisar, a los más cercanos que existan.
 *
 * Si nadie acepta se empieza otra vez, hasta que pasen los minutos de
 * «seguir buscando» contados desde el fin de la primera vuelta. Ahí la
 * carrera se cierra sola y se le avisa al cliente.
 *
 * Cada taxi tiene una sola oferta a la vez. Quién se queda con la carrera lo
 * sigue decidiendo la base de datos en `DispatchService.accept`: este
 * servicio solo decide a quién se le ofrece y cuándo.
 *
 * Por dónde va cada búsqueda se guarda en la carrera (`despachoTurnos`) y los
 * plazos son trabajos de BullMQ: un reinicio del servidor no la pierde.
 */
@Injectable()
export class DespachoPorTurnosService {
  private readonly logger = new Logger(DespachoPorTurnosService.name);
  private readonly env = loadEnv();
  private ayudas: AyudasDelDespacho | null = null;

  constructor(
    @Inject(DB) private readonly db: Database,
    @InjectQueue(DISPATCH_QUEUE) private readonly queue: Queue,
    private readonly fleet: FleetService,
    private readonly zones: ZonesService,
    private readonly turnos: TurnosService,
    private readonly realtime: RealtimeGateway,
    private readonly push: PushService,
    @Inject(forwardRef(() => RidesService))
    private readonly ridesService: RidesService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  conectar(ayudas: AyudasDelDespacho): void {
    this.ayudas = ayudas;
  }

  /* ------------------------------------------------------------- entradas */

  /** Empieza a buscarle taxi a una carrera: vuelta nueva desde el principio. */
  async iniciar(rideId: string): Promise<void> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'PENDING' && ride.status !== 'NOTIFIED') {
      this.logger.debug({ rideId, status: ride.status }, 'La carrera ya no busca taxi');
      return;
    }
    if (ride.pickupLat == null || ride.pickupLng == null) {
      throw new AppError('MISSING_LOCATION', 'La carrera no tiene punto de recogida');
    }
    await this.conCerrojo(rideId, async () => {
      // Se lee otra vez con el cerrojo puesto: otra búsqueda de esta carrera pudo avanzar mientras tanto.
      const actual = await this.ridesService.byId(rideId);
      const movil = await this.movilQueFalta(actual);
      // Lo que quedara de una búsqueda anterior ya no vale.
      await this.vencerOfertas(rideId, actual.intentoDespacho, null);
      await this.abrirVuelta(rideId, null, movil);
      await this.seguir(rideId);
    });
  }

  /** Se cumplió el plazo de un paso. */
  async vencer(rideId: string, intento: number, paso: number): Promise<void> {
    await this.conCerrojo(rideId, async () => {
      const ride = await this.ridesService.byId(rideId);
      const e = ride.despachoTurnos;
      // Un temporizador viejo (de otra vuelta, o de un paso que se cerró antes por un rechazo) no hace nada.
      if (!e || ride.intentoDespacho !== intento || e.paso !== paso) return;
      await this.seguir(rideId);
    });
  }

  /** Una búsqueda que se quedó quieta (se perdió su temporizador): sigue desde donde iba. */
  async reanudar(rideId: string): Promise<void> {
    // Nació con el móvil escogido y no alcanzó a arrancar: empieza por el principio.
    const { intentoDespacho } = await this.ridesService.byId(rideId);
    if (intentoDespacho === 0) return this.iniciar(rideId);
    await this.conCerrojo(rideId, () => this.seguir(rideId));
  }

  /** El conductor dijo que no. Su rechazo ya está guardado. */
  async alRechazar(rideId: string, driverId: string): Promise<void> {
    await this.soltarReserva(driverId, rideId);
    await this.conCerrojo(rideId, async () => {
      const ride = await this.ridesService.byId(rideId);
      const e = ride.despachoTurnos;
      if (!e || ride.status !== 'NOTIFIED') return;
      // Era su turno: no se espera a que venza.
      if (e.llamado === driverId) {
        await this.seguir(rideId);
        return;
      }
      const [vivas] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(rideOffers)
        .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.intento, ride.intentoDespacho), eq(rideOffers.response, 'pending')));
      // Era el último que la tenía: se sigue ya.
      if ((vivas?.n ?? 0) === 0) await this.seguir(rideId);
    });
  }

  /** La carrera ya tiene taxi: los demás quedan libres para otra oferta. */
  async alAsignar(rideId: string): Promise<void> {
    try {
      const conOferta = await this.db
        .selectDistinct({ driverId: rideOffers.driverId })
        .from(rideOffers)
        .where(eq(rideOffers.rideId, rideId));
      await Promise.all(conOferta.map((o) => this.soltarReserva(o.driverId, rideId)));
    } catch (error) {
      this.logger.warn({ err: error, rideId }, 'No se soltaron las reservas de la carrera asignada');
    }
  }

  /**
   * Reenvío de avisos sin confirmar (21/11/2026). A los segundos de ofrecer,
   * las ofertas de ese paso que siguen vivas y cuyo teléfono no confirmó el
   * aviso se vuelven a mandar, una sola vez, por el socket y por el aviso.
   * Cubre el aviso que el servicio de push aceptó pero el teléfono no recibió
   * (reposo profundo, red caída un momento). Si ya le había llegado, la
   * aplicación reconoce la misma carrera y solo alarga el plazo.
   *
   * Sale con la pantalla de los turnos, como la oferta original (12/12/2026):
   * antes lo reenviaba el despacho de rondas y llegaba con la pantalla vieja.
   */
  async reenviarAvisos(rideId: string, wave: Oleada, intento: number): Promise<number> {
    const ride = await this.ridesService.byId(rideId);
    if (ride.status !== 'NOTIFIED' || ride.intentoDespacho !== intento || ride.pickupLat == null || ride.pickupLng == null) return 0;
    const sinConfirmar = await this.db
      .select({
        id: rideOffers.id,
        driverId: rideOffers.driverId,
        expiresAt: rideOffers.expiresAt,
        distanceKm: rideOffers.distanceKm,
        etaMinutes: rideOffers.etaMinutes,
        deTurno: rideOffers.deTurno,
      })
      .from(rideOffers)
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.intento, intento),
          eq(rideOffers.wave, wave),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
          isNull(rideOffers.recibidaAt),
          sql`${rideOffers.expiresAt} > now()`,
        ),
      );
    if (sinConfirmar.length === 0) return 0;

    const a = this.zones.ajustesTurnos();
    const sinUbicar = ride.pickupSource === 'sin_ubicar' || ride.pickupNivel === 'en_duda';
    const barrio = sinUbicar ? null : (this.turnos.colaDe({ lat: ride.pickupLat, lng: ride.pickupLng })?.nombre ?? null);
    const aproximado = sinUbicar || ride.pickupNivel === 'aproximada';
    const urgente = intento >= 2;
    const esperandoMin = Math.round((Date.now() - new Date(ride.createdAt).getTime()) / 60_000);
    const zona = ride.zoneId ? this.zones.byId(ride.zoneId)?.name : undefined;
    // El puesto con que se le llamó quedó en el registro de la carrera.
    const llamado = [...(ride.waveLog ?? [])].reverse().find((x) => x.intento === intento && x.wave === wave && x.puesto);
    const enturnados = new Set((await this.turnos.todos()).filter((t) => !t.fuera).map((t) => t.driverId));

    for (const o of sinConfirmar) {
      const turno = o.deTurno
        ? { cola: this.turnos.colas().porId(o.deTurno)?.nombre ?? o.deTurno, puesto: llamado?.puesto ?? 1, sancionMin: a.sancionMin }
        : undefined;
      this.realtime.offerToDriver(o.driverId, {
        rideId,
        urgente,
        offerId: o.id,
        firma: this.push.firmaAcuse(o.id),
        code: ride.code,
        pickupText: ride.pickupText,
        pickupReference: ride.pickupReference,
        pagoElectronico: ride.pagoElectronico,
        medioPago: ride.medioPago,
        servicio: ride.servicio,
        passengers: ride.passengers,
        distanceKm: o.distanceKm,
        etaMinutes: o.etaMinutes,
        expiresAt: o.expiresAt.toISOString(),
        wave,
        porTurnos: true,
        barrio,
        aproximado,
        ...(turno ? { turno } : { conservaPuesto: enturnados.has(o.driverId) }),
      });
    }
    await Promise.all(
      sinConfirmar.map((o) =>
        this.ayudas?.avisar(o.driverId, o.id, { rideId, code: ride.code, zona, venceEn: o.expiresAt, urgente, esperandoMin }, true),
      ),
    );
    this.logger.log({ rideId, wave, reenviados: sinConfirmar.length }, 'Avisos sin confirmar reenviados');
    return sinConfirmar.length;
  }

  /**
   * La vista previa para «Nueva carrera»: los pasos 1 a 3 de `darPaso` con
   * una vuelta nueva (nadie rechazó ni tiene oferta de esta carrera). Quien
   * tiene apartada la oferta de otro cliente se salta, como en el despacho.
   */
  async vistaPrevia(
    pickup: Point,
    opciones: { nivel?: NivelDeRecogida | null; vehicleType?: VehicleType } & ExigenciasDeCarrera,
  ): Promise<VistaDelDespacho> {
    const a = this.zones.ajustesTurnos();
    const topeDeEdad = this.zones.ajustesDespacho().posicionMaximaMin * 60;
    const aproximado = opciones.nivel === 'aproximada' || opciones.nivel === 'en_duda';
    const cola = opciones.nivel === 'en_duda' ? null : this.turnos.colaDe(pickup);
    const [todos, enturnados] = await Promise.all([
      this.fleet.libresParaDespacho(opciones.vehicleType ?? 'sedan', { medioPago: opciones.medioPago, servicio: opciones.servicio }),
      this.turnos.todos(),
    ]);

    const libres: Libre[] = [];
    for (const l of todos) {
      if (!l.point || l.edadSeg === null || l.edadSeg > topeDeEdad) continue;
      libres.push({ ...l, point: l.point, edadSeg: l.edadSeg, distanciaM: haversineKm(pickup, l.point) * 1000 });
    }
    // Los que tienen apartada la oferta de otra carrera no la reciben ahora.
    // Como en `darPaso`, se eligen igual (mejor turno, los N lejanos) y se
    // saltan al ofrecer: el 2.º de una cola no sube por un 1.º apartado.
    const apartado = new Set<string>();
    if (libres.length > 0) {
      const ofertas = await this.redis.mget(...libres.map((l) => redisKeys.ofertaDe(l.driverId))).catch(() => [] as (string | null)[]);
      libres.forEach((l, i) => {
        if (ofertas[i]) apartado.add(l.driverId);
      });
    }
    const sinApartar = (l: { driverId: string }) => !apartado.has(l.driverId);
    libres.sort((x, y) => x.distanciaM - y.distanciaM);

    const turnoDe = new Map<string, { colaId: string; lugar: number }>();
    const lugarEn = new Map<string, number>();
    for (const t of enturnados) {
      const lugar = (lugarEn.get(t.colaId) ?? 0) + 1;
      lugarEn.set(t.colaId, lugar);
      if (!t.fuera) turnoDe.set(t.driverId, { colaId: t.colaId, lugar });
    }
    const ctx = { turnoDe } as Contexto;
    const tortuosidad = this.zones.masCercana(pickup)?.zona.tortuosity ?? 1.5;
    const porId = new Map(libres.map((l) => [l.driverId, l]));
    const deLaCola = cola && a.turnos ? enturnados.filter((t) => t.colaId === cola.id && !t.fuera) : [];
    const puestoDe = new Map(deLaCola.map((t, i) => [t.driverId, i + 1]));
    const taxi = (l: Libre, por: TaxiDeLaVista['por']): TaxiDeLaVista => ({
      driverId: l.driverId,
      code: l.code,
      por,
      puesto: puestoDe.get(l.driverId) ?? null,
      distanciaM: Math.round(l.distanciaM),
      etaMin: estimateEtaMinutes(l.distanciaM / 1000, tortuosidad),
    });

    const enOrden: TaxiDeLaVista[] = [];
    const ya = new Set<string>();
    let alLadoATodos: TaxiDeLaVista[] = [];
    // 1. Al lado (no con el punto aproximado ni en un paradero).
    if (a.alLadoM > 0 && !aproximado && cola?.tipo !== 'paradero') {
      const cerca = libres.filter((l) => l.distanciaM <= a.alLadoM && l.edadSeg <= this.env.TURNOS_SIN_SENAL_SEG);
      for (const t of deLaCola) {
        const libre = cerca.find((l) => l.driverId === t.driverId);
        if (!libre || !sinApartar(libre)) continue;
        enOrden.push(taxi(libre, 'al_lado'));
        ya.add(libre.driverId);
      }
      const propios = new Set(deLaCola.map((t) => t.driverId));
      alLadoATodos = this.soloElMejorTurno(cerca.filter((l) => !propios.has(l.driverId)), ctx)
        .filter(sinApartar)
        .map((l) => taxi(l, 'al_lado'));
      for (const t of alLadoATodos) ya.add(t.driverId);
    }
    // 2. Turnos: los de la cola, en orden, hasta los que se llaman. El
    // enturnado llamado por estar al lado ya gastó uno (`cerrarPaso`).
    let llamados = enOrden.length;
    for (const t of deLaCola) {
      if (llamados >= a.turnosQueSeLlaman) break;
      if (ya.has(t.driverId)) continue;
      const libre = porId.get(t.driverId);
      if (!libre || !sinApartar(libre) || libre.edadSeg > this.env.TURNOS_SIN_SENAL_SEG) continue;
      enOrden.push(taxi(libre, 'turno'));
      ya.add(t.driverId);
      llamados += 1;
    }
    // 3. Cercanía: distancia por distancia, como `darPaso`; de la cola de
    // otro barrio, en cada distancia, solo el de mejor turno.
    // Los llamados antes que dejaron vencer su oferta también la reciben aquí.
    const enCercania: Libre[] = [];
    const avisados = new Set<string>();
    for (const radio of distanciasDeCercania(a)) {
      const dentro = libres.filter((l) => l.distanciaM <= radio);
      for (const l of this.soloElMejorTurno(dentro, ctx)) {
        if (avisados.has(l.driverId) || !sinApartar(l)) continue;
        avisados.add(l.driverId);
        enCercania.push(l);
      }
    }
    enCercania.sort((x, y) => x.distanciaM - y.distanciaM);
    // 4. Si en todo eso no hubo a quién, los más cercanos que existan.
    const cuantosLejanos = this.zones.ajustesDespacho().lejanos.candidatos;
    const nadieAntes = enCercania.length === 0 && enOrden.length === 0 && alLadoATodos.length === 0;
    const primeroDeCercania = enCercania.find((l) => !ya.has(l.driverId));
    const lejano =
      nadieAntes && cuantosLejanos > 0 ? this.soloElMejorTurno(libres, ctx).slice(0, cuantosLejanos).find(sinApartar) : undefined;
    return {
      // Con los turnos apagados no hay cola que mande.
      cola: cola && a.turnos ? { nombre: cola.nombre, tipo: cola.tipo } : null,
      aproximado,
      enOrden: enOrden.slice(0, 5),
      alLadoATodos: alLadoATodos.slice(0, 5),
      alLadoTotal: alLadoATodos.length,
      masCercano: primeroDeCercania ? taxi(primeroDeCercania, 'cercania') : null,
      libresEnCercania: enCercania.length,
      masLejos: lejano ? taxi(lejano, 'cercania') : null,
      conOtraOferta: libres.filter((l) => apartado.has(l.driverId) && l.distanciaM <= a.cercaniaMaxKm * 1000).length,
      cercaniaMaxKm: a.cercaniaMaxKm,
      turnoSeg: a.turnoSeg,
    };
  }

  /* ------------------------------------------------------------ la vuelta */

  private colaDeLaCarrera(ride: Carrera): string | null {
    // Sin ubicar, el punto es la plaza de referencia: no dice de qué barrio es el cliente.
    if (ride.pickupSource === 'sin_ubicar' || ride.pickupNivel === 'en_duda') return null;
    if (ride.pickupLat == null || ride.pickupLng == null) return null;
    return this.turnos.colaDe({ lat: ride.pickupLat, lng: ride.pickupLng })?.id ?? null;
  }

  /**
   * El móvil que escogió la oficina, si todavía no ha contestado. Al empezar de
   * nuevo por un cambio de la dirección o del pago se le ofrece otra vez; si ya
   * la aceptó, la rechazó o se le venció, no.
   */
  private async movilQueFalta(ride: Carrera): Promise<string | null> {
    const movil = ride.despachoTurnos?.movil;
    if (!movil || movil.estado === 'cerrada') return null;
    if (movil.estado === 'pendiente') return movil.driverId;
    const oferta = await this.ofertaDelMovil(ride.id, movil.driverId);
    return oferta === undefined || oferta === 'pending' || oferta === 'revoked' ? movil.driverId : null;
  }

  /** Qué pasó con lo último que se le ofreció al móvil escogido. */
  private async ofertaDelMovil(rideId: string, driverId: string) {
    const [oferta] = await this.db
      .select({ response: rideOffers.response })
      .from(rideOffers)
      .where(and(eq(rideOffers.rideId, rideId), eq(rideOffers.driverId, driverId)))
      .orderBy(desc(rideOffers.sentAt))
      .limit(1);
    return oferta?.response;
  }

  private async abrirVuelta(rideId: string, primeraVueltaEn: string | null, movil: string | null = null): Promise<void> {
    const ride = await this.ridesService.byId(rideId);
    const colaId = this.colaDeLaCarrera(ride);
    const estado = vueltaNueva({ colaId, primeraVueltaEn, movil });
    await this.db
      .update(rides)
      .set({ intentoDespacho: sql`${rides.intentoDespacho} + 1`, despachoTurnos: estado, colaId, updatedAt: new Date() })
      .where(and(eq(rides.id, rideId), inArray(rides.status, ['PENDING', 'NOTIFIED'])));
  }

  /**
   * El corazón: cierra el paso que hubiera y da el siguiente. Se llama con el
   * cerrojo de la carrera tomado. Da vueltas mientras los pasos se salten al
   * instante (un rango sin nadie, una cola vacía) y para cuando deja ofertas
   * esperando respuesta o la carrera ya no busca.
   */
  private async seguir(rideId: string): Promise<void> {
    for (let vuelta = 0; vuelta < 400; vuelta += 1) {
      const ride = await this.ridesService.byId(rideId);
      const e = ride.despachoTurnos;
      if (!e || (ride.status !== 'PENDING' && ride.status !== 'NOTIFIED')) return;
      if (ride.pickupLat == null || ride.pickupLng == null) return;
      const a = this.zones.ajustesTurnos();

      await this.cerrarPaso(ride, e, a);

      // ¿Se acabó el tiempo de seguir buscando?
      if (e.primeraVueltaEn && Date.now() >= this.limiteDe(ride, e.primeraVueltaEn, a)) {
        await this.cerrarSinConductor(ride);
        return;
      }

      const ctx = await this.contexto(ride);
      const resultado = await this.darPaso(ride, e, a, ctx);
      if (resultado !== 'sigue') return;
    }
    this.logger.error({ rideId }, 'La búsqueda dio demasiadas vueltas sin esperar a nadie: se deja para el barrido');
  }

  /** Hasta cuándo se sigue buscando: los minutos cuentan desde el fin de la primera vuelta (o desde la hora de la reserva). */
  private limiteDe(ride: Carrera, primeraVueltaEn: string, a: AjustesTurnos): number {
    const desde = Math.max(Date.parse(primeraVueltaEn), ride.scheduledFor?.getTime() ?? 0);
    return desde + a.seguirBuscandoMin * 60_000;
  }

  /**
   * Cierra el paso anterior. Las ofertas de «al lado» y de turno valen solo
   * su plazo; las de la cercanía siguen vivas hasta el fin de la vuelta. Y si
   * el paso era el turno de alguien, se mira qué hizo.
   */
  private async cerrarPaso(ride: Carrera, e: EstadoDeBusqueda, a: AjustesTurnos): Promise<void> {
    await this.vencerOfertas(ride.id, ride.intentoDespacho, [RONDA.al_lado, RONDA.turno]);
    if (e.movil?.estado === 'ofrecida') {
      await this.vencerOfertas(ride.id, ride.intentoDespacho, [RONDA.movil]);
      const respuesta = await this.ofertaDelMovil(ride.id, e.movil.driverId);
      if (respuesta === 'rejected') await this.movilNoLaTomo(ride, e, 'no aceptó la carrera');
      else if (respuesta === 'expired') await this.movilNoLaTomo(ride, e, 'no contestó');
      // La aceptó en el último instante, o la carrera ya no busca taxi: no hay nada que avisar.
      else if (respuesta !== 'accepted' && (await this.ridesService.byId(ride.id)).status === 'NOTIFIED') {
        await this.movilNoLaTomo(ride, e, 'dejó de estar libre');
      }
    }
    if (!e.llamado) return;

    const llamado = e.llamado;
    const [oferta] = await this.db
      .select({ response: rideOffers.response, recibidaAt: rideOffers.recibidaAt, deTurno: rideOffers.deTurno })
      .from(rideOffers)
      .where(
        and(
          eq(rideOffers.rideId, ride.id),
          eq(rideOffers.intento, ride.intentoDespacho),
          eq(rideOffers.driverId, llamado),
          sql`${rideOffers.deTurno} is not null`,
        ),
      )
      .limit(1);
    e.llamado = null;
    if (oferta?.response === 'rejected' || (oferta?.response === 'expired' && oferta.recibidaAt)) {
      // Le llegó y no la tomó: sale de la cola y, si la sanción está prendida, queda en pausa.
      e.turnosLlamados += 1;
      await this.guardar(ride.id, e);
      await this.noAceptoSuTurno(llamado, oferta.deTurno!, a, ride);
      return;
    }
    // No hay prueba de que le llegó (o se le retiró por pausa o cierre de turno): no cuenta ni se sanciona.
    e.turnosSinSenal += 1;
    await this.guardar(ride.id, e);
    if (oferta?.response === 'expired') await this.turnos.marcarSinSenal(llamado);
  }

  private async noAceptoSuTurno(driverId: string, colaId: string, a: AjustesTurnos, ride: Carrera): Promise<void> {
    const cola = this.turnos.colas().porId(colaId)?.nombre ?? 'su cola';
    try {
      // Con una emergencia abierta no pierde el puesto ni se le sanciona (etapa 4).
      if (await this.fleet.enEmergencia(driverId)) return;
      await this.turnos.sacar(driverId, 'no_acepto', {
        detalle: a.sancionMin > 0 ? `Quedas en pausa ${a.sancionMin} minutos; después vuelves solo a estar disponible.` : undefined,
      });
      if (a.sancionMin > 0) {
        await this.fleet.sancionar(driverId, a.sancionMin, `${MOTIVO_DE_SANCION_POR_TURNO} en ${cola}`);
        await this.fleet.pausarPorSancion(driverId);
      }
      this.logger.log({ driverId, rideId: ride.id, cola, sancionMin: a.sancionMin }, 'No aceptó su turno: sale de la cola');
    } catch (error) {
      this.logger.error({ err: error, driverId }, 'No se pudo aplicar la salida por no aceptar el turno');
    }
  }

  /** El móvil escogido no se quedó con la carrera: se le dice a la oficina y sigue la búsqueda de siempre. */
  private async movilNoLaTomo(ride: Carrera, e: EstadoDeBusqueda, motivo: string): Promise<void> {
    const driverId = e.movil!.driverId;
    e.movil = { driverId, estado: 'cerrada' };
    await this.guardar(ride.id, e);
    const [carro] = await this.db
      .select({ numero: vehicles.internalNumber, placa: vehicles.plate })
      .from(driverShifts)
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .where(eq(driverShifts.driverId, driverId))
      .orderBy(desc(driverShifts.startedAt))
      .limit(1)
      .catch(() => []);
    const movil = carro?.numero?.trim() || carro?.placa || 'escogido';
    this.realtime.alertOffice({
      kind: 'movil_no_tomo',
      rideId: ride.id,
      code: ride.code,
      message: `${ride.code}: el móvil ${movil} ${motivo}. Se busca otro taxi`,
    });
    this.logger.log({ rideId: ride.id, driverId, motivo }, 'El móvil escogido no tomó la carrera');
  }

  /** Por qué no se le puede ofrecer al móvil escogido, para decírselo a la oficina. */
  private async porQueNoSeLeOfrece(ride: Carrera, driverId: string, ctx: Contexto): Promise<string> {
    if (ctx.fuera.has(driverId)) return 'no aceptó la carrera';
    const [c] = await this.db
      .select({
        status: drivers.status,
        enEmergencia: drivers.enEmergencia,
        aceptaPagoElectronico: drivers.aceptaPagoElectronico,
        capacidades: drivers.capacidades,
      })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!c || c.status === 'OFF_SHIFT') return 'no está en turno';
    if (c.enEmergencia) return 'tiene una emergencia abierta';
    if (c.status === 'ON_RIDE') return 'ya va en otra carrera';
    if (c.status === 'BUSY') return 'está ocupado con un pasajero por su cuenta';
    if (c.status === 'PAUSED') return 'está en pausa';
    const impedimento = porQueNoPuede(c, ride);
    if (impedimento) return impedimento;
    if (ctx.porId.has(driverId)) return 'está contestando la oferta de otro cliente';
    return 'no puede recibirla ahora: revise su ubicación, sus documentos y el tipo de vehículo';
  }

  private async contexto(ride: Carrera): Promise<Contexto> {
    const pickup = { lat: ride.pickupLat!, lng: ride.pickupLng! };
    const topeDeEdad = this.zones.ajustesDespacho().posicionMaximaMin * 60;
    const [todos, ofertas, soltaron, enturnados] = await Promise.all([
      this.fleet.libresParaDespacho(ride.vehicleType, { medioPago: ride.medioPago, servicio: ride.servicio }),
      this.db
        .select({
          id: rideOffers.id,
          driverId: rideOffers.driverId,
          wave: rideOffers.wave,
          intento: rideOffers.intento,
          response: rideOffers.response,
          recordatorios: rideOffers.recordatorios,
          distanceKm: rideOffers.distanceKm,
          etaMinutes: rideOffers.etaMinutes,
        })
        .from(rideOffers)
        .where(eq(rideOffers.rideId, ride.id)),
      this.db.select({ driverId: rideDriverCancellations.driverId }).from(rideDriverCancellations).where(eq(rideDriverCancellations.rideId, ride.id)),
      this.turnos.todos(),
    ]);

    const libres: Libre[] = [];
    for (const l of todos) {
      // De quien lleva demasiado sin reportar no se sabe dónde está.
      if (!l.point || l.edadSeg === null || l.edadSeg > topeDeEdad) continue;
      libres.push({ ...l, point: l.point, edadSeg: l.edadSeg, distanciaM: haversineKm(pickup, l.point) * 1000 });
    }
    libres.sort((x, y) => x.distanciaM - y.distanciaM);

    const deEstaVuelta = ofertas.filter((o) => o.intento === ride.intentoDespacho);
    const turnoDe = new Map<string, { colaId: string; lugar: number }>();
    const lugarEn = new Map<string, number>();
    for (const t of enturnados) {
      const lugar = (lugarEn.get(t.colaId) ?? 0) + 1;
      lugarEn.set(t.colaId, lugar);
      // Quien está fuera de su barrio es, para esta carrera, un taxi libre más.
      if (!t.fuera) turnoDe.set(t.driverId, { colaId: t.colaId, lugar });
    }
    return {
      pickup,
      tortuosidad: this.zones.masCercana(pickup)?.zona.tortuosity ?? 1.5,
      libres,
      porId: new Map(libres.map((l) => [l.driverId, l])),
      fuera: new Set([...ofertas.filter((o) => o.response === 'rejected').map((o) => o.driverId), ...soltaron.map((s) => s.driverId)]),
      ofrecidos: new Set(deEstaVuelta.map((o) => o.driverId)),
      conOfertaDeCercania: new Set(deEstaVuelta.filter((o) => o.wave === RONDA.cercania).map((o) => o.driverId)),
      vivas: deEstaVuelta.filter((o) => o.wave === RONDA.cercania && o.response === 'pending'),
      enturnados,
      turnoDe,
    };
  }

  /**
   * Da el paso que toca. `espera`: dejó ofertas y un temporizador. `sigue`:
   * el paso se saltó o cambió la vuelta; hay que volver a mirar. `fin`: la
   * carrera ya no busca, o la vuelta siguiente quedó programada.
   */
  private async darPaso(ride: Carrera, e: EstadoDeBusqueda, a: AjustesTurnos, ctx: Contexto): Promise<'espera' | 'sigue' | 'fin'> {
    const cola = e.colaId ? this.turnos.colas().porId(e.colaId) : null;
    const deLaCola = e.colaId && a.turnos ? ctx.enturnados.filter((t) => t.colaId === e.colaId && !t.fuera) : [];

    /* ------------------------------------------ 0. el móvil que escogió la oficina */
    if (e.movil?.estado === 'pendiente') {
      const { driverId } = e.movil;
      const libre = ctx.fuera.has(driverId) ? undefined : ctx.porId.get(driverId);
      const n = libre ? await this.ofrecer(ride, e, a, ctx, [libre], { etapa: 'movil', segundos: a.turnoSeg, cierra: true }) : 0;
      if (n < 0) return 'fin';
      if (n > 0) {
        // No cuenta como avisado: si después no hay nadie cerca, se sigue llamando a los más cercanos que existan.
        e.avisados -= n;
        e.movil = { driverId, estado: 'ofrecida' };
        await this.esperar(ride, e, a.turnoSeg + MARGEN_OFERTA_SEG);
        return 'espera';
      }
      await this.movilNoLaTomo(ride, e, await this.porQueNoSeLeOfrece(ride, driverId, ctx));
      // El letrero se quita solo: que quede también en el detalle de la carrera.
      await this.registrar(ride, e, a, { etapa: 'movil', segundos: null, candidatos: 0 });
    }

    /* ------------------------------------------------------------ 1. al lado */
    if (!e.alLadoHecho) {
      const puntoAproximado = ride.pickupSource === 'sin_ubicar' || ride.pickupNivel === 'aproximada' || ride.pickupNivel === 'en_duda';
      // En un paradero mandan los turnos; con el punto aproximado no se sabe quién está «al lado».
      if (a.alLadoM > 0 && !puntoAproximado && cola?.tipo !== 'paradero') {
        const cerca = ctx.libres.filter(
          (l) =>
            l.distanciaM <= a.alLadoM &&
            // Para decir que está al lado, la ubicación tiene que ser de ahora.
            l.edadSeg <= this.env.TURNOS_SIN_SENAL_SEG &&
            !ctx.fuera.has(l.driverId) &&
            !ctx.ofrecidos.has(l.driverId),
        );
        // Primero el enturnado de este barrio, en su orden, uno a la vez.
        for (const [i, t] of deLaCola.entries()) {
          const libre = cerca.find((l) => l.driverId === t.driverId);
          if (!libre) continue;
          const n = await this.ofrecer(ride, e, a, ctx, [libre], { etapa: 'al_lado', segundos: a.turnoSeg, deTurno: t.colaId, puesto: i + 1, cierra: true });
          if (n < 0) return 'fin';
          if (n === 0) continue; // tiene la oferta de otro cliente: pasa el siguiente
          e.etapa = 'al_lado';
          e.llamado = t.driverId;
          await this.esperar(ride, e, a.turnoSeg + MARGEN_OFERTA_SEG);
          return 'espera';
        }
        // Después, los demás que estén al lado, todos a la vez.
        const propios = new Set(deLaCola.map((t) => t.driverId));
        const resto = this.soloElMejorTurno(cerca.filter((l) => !propios.has(l.driverId)), ctx);
        e.alLadoHecho = true;
        e.etapa = 'al_lado';
        const n = await this.ofrecer(ride, e, a, ctx, resto, { etapa: 'al_lado', segundos: a.turnoSeg, cierra: true });
        if (n < 0) return 'fin';
        if (n > 0) {
          await this.esperar(ride, e, a.turnoSeg + MARGEN_OFERTA_SEG);
          return 'espera';
        }
      }
      e.alLadoHecho = true;
    }

    /* ------------------------------------------------------------- 2. turnos */
    const enTurnos = e.etapa === 'al_lado' || e.etapa === 'turno';
    // El tope de sin señal evita llamar a una cola entera de teléfonos apagados.
    const quedanTurnos = e.turnosLlamados < a.turnosQueSeLlaman && e.turnosSinSenal < a.turnosQueSeLlaman * 2;
    if (enTurnos && quedanTurnos) {
      for (const [i, t] of deLaCola.entries()) {
        if (ctx.fuera.has(t.driverId) || ctx.ofrecidos.has(t.driverId)) continue;
        // Sin el medio de pago, el servicio o el tipo de carro que pide la carrera: se salta sin sanción y no cuenta.
        const libre = ctx.porId.get(t.driverId);
        if (!libre) continue;
        // Sin señal: no se le llama. El barrido de las colas ya le está contando la espera.
        if (libre.edadSeg > this.env.TURNOS_SIN_SENAL_SEG) continue;
        const n = await this.ofrecer(ride, e, a, ctx, [libre], { etapa: 'turno', segundos: a.turnoSeg, deTurno: t.colaId, puesto: i + 1, cierra: true });
        if (n < 0) return 'fin';
        if (n === 0) continue; // tiene la oferta de otro cliente: pasa el siguiente turno
        e.etapa = 'turno';
        e.llamado = t.driverId;
        await this.esperar(ride, e, a.turnoSeg + MARGEN_OFERTA_SEG);
        return 'espera';
      }
    }

    /* ----------------------------------------------------------- 3. cercanía */
    if (e.etapa !== 'mas_cercanos') {
      e.etapa = 'cercania';
      await this.soltarEnturnadosSinRespuesta(ride, ctx);
      const distancias = distanciasDeCercania(a);
      let vacios = 0;
      for (;;) {
        const radio = distancias.find((d) => d > (e.radioM ?? 0));
        if (radio === undefined) break;
        e.radioM = radio;
        const dentro = ctx.libres.filter((l) => l.distanciaM <= radio && !ctx.fuera.has(l.driverId));
        const nuevos = this.soloElMejorTurno(dentro, ctx).filter((l) => !ctx.conOfertaDeCercania.has(l.driverId));
        // Un rango sin nadie nuevo y sin nadie esperando se salta al instante.
        if (nuevos.length === 0 && ctx.vivas.length === 0) {
          vacios += 1;
          continue;
        }
        // En la última distancia, al vencer se cierran todas las de la vuelta.
        const ultima = !distancias.some((d) => d > radio);
        const n = await this.ofrecer(ride, e, a, ctx, nuevos, { etapa: 'cercania', segundos: a.cercaniaEsperaSeg, recordar: true, cierra: ultima });
        if (n < 0) return 'fin';
        // Todos los nuevos tenían la oferta de otro cliente y no hay a quién recordarle: al rango siguiente.
        if (n === 0 && ctx.vivas.length === 0) continue;
        await this.esperar(ride, e, a.cercaniaEsperaSeg + (ultima ? MARGEN_OFERTA_SEG : 0));
        return 'espera';
      }

      // Queda dicho en la carrera que se buscó hasta el tope y no había nadie (una sola línea, no una por rango).
      if (vacios > 0) await this.registrar(ride, e, a, { etapa: 'cercania', segundos: null, candidatos: 0 });

      /* ------------------------------------- 4. los más cercanos que existan */
      const cuantos = this.zones.ajustesDespacho().lejanos.candidatos;
      if (!e.lejanosHecho && e.avisados === 0 && cuantos > 0) {
        e.lejanosHecho = true;
        e.etapa = 'mas_cercanos';
        const cercanos = this.soloElMejorTurno(
          ctx.libres.filter((l) => !ctx.fuera.has(l.driverId)),
          ctx,
        ).slice(0, cuantos);
        const n = await this.ofrecer(ride, e, a, ctx, cercanos, { etapa: 'mas_cercanos', segundos: ESPERA_MAS_CERCANOS_SEG, cierra: true });
        if (n < 0) return 'fin';
        if (n > 0) {
          await this.esperar(ride, e, ESPERA_MAS_CERCANOS_SEG + MARGEN_OFERTA_SEG);
          return 'espera';
        }
      }
    }

    return this.cerrarVuelta(ride, e, a);
  }

  /**
   * El enturnado que no contestó la oferta de la cercanía en su plazo (y la
   * gracia de la red) la pierde, sin sanción, y queda libre para su barrio.
   * Su apartado ya venció solo; aquí se cierra la oferta y se le quita de la
   * pantalla. Las que siguen en la gracia se dejan: todavía puede aceptar.
   */
  private async soltarEnturnadosSinRespuesta(ride: Carrera, ctx: Contexto): Promise<void> {
    const suyas = ctx.vivas.filter((v) => ctx.turnoDe.has(v.driverId));
    if (suyas.length === 0) return;
    const vencidas = await this.db
      .update(rideOffers)
      .set({ response: 'expired' })
      .where(
        and(
          inArray(rideOffers.id, suyas.map((v) => v.id)),
          eq(rideOffers.response, 'pending'),
          sql`${rideOffers.expiresAt} <= now() - make_interval(secs => ${GRACIA_DE_ACEPTACION_MS / 1000})`,
        ),
      )
      .returning({ id: rideOffers.id, driverId: rideOffers.driverId });
    if (vencidas.length === 0) return;
    for (const { driverId } of vencidas) {
      this.realtime.retirarOfertaDe(driverId, ride.id);
      void this.push.revokeOffer(driverId, ride.id).catch(() => undefined);
      await this.soltarReserva(driverId, ride.id);
    }
    const ids = new Set(vencidas.map((v) => v.id));
    ctx.vivas = ctx.vivas.filter((v) => !ids.has(v.id));
  }

  /**
   * De la cola de un barrio, solo el de mejor turno entre los que alcanza el
   * rango (decisión del 10/12/2026): los demás siguen esperando su turno en
   * su barrio. Los que no están enturnados pasan todos.
   */
  private soloElMejorTurno(dentro: Libre[], ctx: Contexto): Libre[] {
    const mejor = new Map<string, number>();
    for (const l of dentro) {
      const turno = ctx.turnoDe.get(l.driverId);
      if (!turno) continue;
      const actual = mejor.get(turno.colaId);
      if (actual === undefined || turno.lugar < actual) mejor.set(turno.colaId, turno.lugar);
    }
    return dentro.filter((l) => {
      const turno = ctx.turnoDe.get(l.driverId);
      return !turno || mejor.get(turno.colaId) === turno.lugar;
    });
  }

  /**
   * Terminó la vuelta sin taxi. Si todavía hay tiempo, se empieza otra desde
   * el principio; si no, la carrera se cierra y se le avisa al cliente.
   */
  private async cerrarVuelta(ride: Carrera, e: EstadoDeBusqueda, a: AjustesTurnos): Promise<'sigue' | 'fin'> {
    await this.vencerOfertas(ride.id, ride.intentoDespacho, null);
    const primera = e.primeraVueltaEn ?? new Date().toISOString();
    const limite = this.limiteDe(ride, primera, a);
    if (Date.now() >= limite) {
      await this.cerrarSinConductor(ride);
      return 'fin';
    }
    if (!e.primeraVueltaEn) {
      const hasta = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', hour: 'numeric', minute: '2-digit' }).format(new Date(limite));
      this.realtime.alertOffice({
        kind: 'no_driver',
        rideId: ride.id,
        code: ride.code,
        message: `${ride.code}: ${e.avisados === 0 ? 'no hubo a quién avisar' : 'nadie aceptó'} en la primera vuelta; se sigue buscando sola hasta las ${hasta}`,
      });
    }
    // Una vuelta que se acabó enseguida no se repite sin pausa: sería avisar sin parar a los mismos, o a nadie.
    const corta = Date.now() - Date.parse(e.vueltaDesde) < PAUSA_ENTRE_VUELTAS_SEG * 1000;
    await this.abrirVuelta(ride.id, primera);
    if (!corta) return 'sigue';
    const nueva = await this.ridesService.byId(ride.id);
    if (nueva.despachoTurnos) await this.programar(ride.id, nueva.intentoDespacho, nueva.despachoTurnos.paso, PAUSA_ENTRE_VUELTAS_SEG);
    return 'fin';
  }

  private async cerrarSinConductor(ride: Carrera): Promise<void> {
    await this.vencerOfertas(ride.id, ride.intentoDespacho, null);
    const [ofertas] = await this.db.select({ n: sql<number>`count(*)::int` }).from(rideOffers).where(eq(rideOffers.rideId, ride.id));
    const motivo = (ofertas?.n ?? 0) === 0 ? 'No había ningún taxi disponible' : 'Nadie aceptó la carrera';
    try {
      await this.ridesService.transition(ride.id, 'UNASSIGNED', SISTEMA, { note: motivo });
      await this.ridesService.cancel(ride.id, `${motivo}: no se consiguió conductor y la solicitud se cerró`, SISTEMA, {
        cierre: CIERRE_SIN_CONDUCTOR,
      });
    } catch (error) {
      // La tomaron, la cancelaron o la relanzaron en el mismo instante: ya no es de aquí.
      this.logger.warn({ err: error, rideId: ride.id }, 'No se cerró la carrera sin conductor');
      return;
    }
    this.realtime.alertOffice({
      kind: 'no_driver',
      rideId: ride.id,
      code: ride.code,
      message: `${ride.code}: ${motivo.toLowerCase()}; se cumplió el tiempo de búsqueda, se cerró y se le avisó al cliente`,
    });
  }

  /* ------------------------------------------------------------ las ofertas */

  /**
   * Les crea la oferta a los candidatos y les avisa. Devuelve a cuántos se
   * les ofreció; -1 si la carrera dejó de buscar mientras tanto.
   *
   * Cada taxi tiene una sola oferta a la vez: quien ya tiene la de otro
   * cliente se salta aquí, sin más (el cliente más antiguo llegó primero).
   */
  private async ofrecer(
    ride: Carrera,
    e: EstadoDeBusqueda,
    a: AjustesTurnos,
    ctx: Contexto,
    candidatos: Libre[],
    que: { etapa: EtapaDeBusqueda; segundos: number; deTurno?: string; puesto?: number; recordar?: boolean; cierra?: boolean },
  ): Promise<number> {
    const wave = RONDA[que.etapa];
    const intento = ride.intentoDespacho;
    const plazoMs = que.segundos * 1000;
    /*
     * Si el paso cierra sus ofertas, vencen al plazo justo, que es lo que ve
     * el teléfono; el margen de la red lo da la aceptación
     * (`GRACIA_DE_ACEPTACION_MS`) y el paso se cierra después de él. Si no (la
     * cercanía que sigue creciendo), con el margen: la oferta sigue viva y el
     * recordatorio llega antes de que el teléfono la dé por vencida.
     */
    const vence = new Date(Date.now() + plazoMs + (que.cierra ? 0 : MARGEN_OFERTA_MS));
    /*
     * El enturnado que recibe una carrera por cercanía (decisión del
     * 12/12/2026): la tiene solo su plazo, como una de turno. Si la acepta,
     * la hace y la de su barrio pasa al siguiente; si no contesta, a los
     * segundos de la oferta más la gracia de la red queda libre otra vez para
     * su barrio, sin sanción. Antes la oferta seguía viva toda la vuelta
     * (hasta dos minutos y medio) y las carreras de su barrio se iban al 2.
     */
    const soloSuPlazo = (driverId: string) => que.etapa === 'cercania' && ctx.turnoDe.has(driverId);
    const venceJusto = new Date(Date.now() + plazoMs);
    const venceDe = (driverId: string) => (soloSuPlazo(driverId) ? venceJusto : vence);
    // A los enturnados no se les alarga ni se les recuerda: su oferta vence sola.
    const porRecordar = que.recordar ? ctx.vivas.filter((v) => !ctx.turnoDe.has(v.driverId)) : [];
    const apartados = await this.apartar(
      [...porRecordar, ...candidatos].map((c) => c.driverId),
      ride.id,
      (driverId) => (soloSuPlazo(driverId) ? plazoMs + MARGEN_OFERTA_MS : plazoMs + MARGEN_OFERTA_MS + 2_000),
    );
    const elegidos = candidatos.filter((c) => apartados.has(c.driverId));
    /*
     * Alargarle la oferta a quien ya la tenía también pide apartarlo
     * (01/01/2027). Si este paso se atrasó, el apartado se venció y el taxi ya
     * está contestando la de otro cliente: antes se le alargaba esta de todos
     * modos y le sonaban dos a la vez. Ahora la pierde, sin sanción.
     */
    const vivas = porRecordar.filter((v) => apartados.has(v.driverId));
    await this.cerrarPorOtraOferta(ride, ctx, porRecordar.filter((v) => !apartados.has(v.driverId)));
    if (elegidos.length === 0 && vivas.length === 0) return 0;

    const creadas =
      elegidos.length === 0
        ? []
        : await this.db
            .insert(rideOffers)
            .values(
              elegidos.map((c) => ({
                id: uuidv7(),
                rideId: ride.id,
                driverId: c.driverId,
                wave,
                intento,
                distanceKm: Math.round(c.distanciaM / 10) / 100,
                etaMinutes: estimateEtaMinutes(c.distanciaM / 1000, ctx.tortuosidad),
                expiresAt: venceDe(c.driverId),
                response: 'pending' as const,
                deTurno: que.deTurno ?? null,
              })),
            )
            .onConflictDoNothing()
            .returning({ id: rideOffers.id, driverId: rideOffers.driverId, distanceKm: rideOffers.distanceKm, etaMinutes: rideOffers.etaMinutes });

    /*
     * Ninguno queda apartado sin oferta (auditoría del 12/12/2026): si la
     * oferta no se pudo crear (ya existía), o el conductor dejó de estar libre
     * mientras tanto (aceptó otra carrera en ese mismo instante), se suelta
     * ya y no a los 15 o 20 segundos de su apartado. Al que ya no está libre
     * se le borra la oferta recién creada: va en carrera y no puede tomarla.
     */
    const conOferta = new Set(creadas.map((o) => o.driverId));
    await Promise.all(elegidos.filter((c) => !conOferta.has(c.driverId)).map((c) => this.soltarReserva(c.driverId, ride.id)));
    if (creadas.length > 0) {
      const ocupados = await this.db
        .select({ id: drivers.id })
        .from(drivers)
        .where(and(inArray(drivers.id, creadas.map((o) => o.driverId)), ne(drivers.status, 'AVAILABLE')));
      if (ocupados.length > 0) {
        const fuera = new Set(ocupados.map((d) => d.id));
        await this.db
          .delete(rideOffers)
          .where(and(inArray(rideOffers.id, creadas.filter((o) => fuera.has(o.driverId)).map((o) => o.id)), eq(rideOffers.response, 'pending')));
        await Promise.all([...fuera].map((id) => this.soltarReserva(id, ride.id)));
        creadas.splice(0, creadas.length, ...creadas.filter((o) => !fuera.has(o.driverId)));
        if (creadas.length === 0 && vivas.length === 0) return 0;
      }
    }

    const deshacer = async () => {
      if (creadas.length > 0) {
        await this.db.delete(rideOffers).where(and(inArray(rideOffers.id, creadas.map((o) => o.id)), eq(rideOffers.response, 'pending')));
      }
      await Promise.all([...elegidos, ...vivas].map((c) => this.soltarReserva(c.driverId, ride.id)));
    };

    // La primera oferta de la carrera la pasa a «Notificada»; las demás solo anotan por dónde va.
    if (ride.status !== 'NOTIFIED') {
      if (creadas.length === 0) return 0;
      try {
        await this.ridesService.transition(ride.id, 'NOTIFIED', SISTEMA, { note: ETAPA_DE_BUSQUEDA_LABEL[que.etapa], patch: { wave } });
        ride.status = 'NOTIFIED';
      } catch (error) {
        await deshacer();
        const ahora = await this.ridesService.byId(ride.id).catch(() => null);
        if (ahora && ahora.status !== 'PENDING') {
          this.logger.log({ rideId: ride.id, status: ahora.status }, 'La carrera cambió mientras se le ofrecía: no se avisa a nadie');
          return -1;
        }
        throw error;
      }
    } else {
      const sigue = await this.db
        .update(rides)
        .set({ wave, updatedAt: new Date() })
        .where(and(eq(rides.id, ride.id), eq(rides.status, 'NOTIFIED')))
        .returning({ id: rides.id });
      if (sigue.length === 0) {
        await deshacer();
        return -1;
      }
    }

    // Los que ya la tenían (cercanía): les sigue valiendo, y se les recuerda hasta tres veces.
    const recordados = vivas.filter((v) => v.recordatorios < RECORDATORIOS_MAXIMOS);
    if (vivas.length > 0) {
      await this.db
        .update(rideOffers)
        .set({ expiresAt: vence })
        .where(and(inArray(rideOffers.id, vivas.map((v) => v.id)), eq(rideOffers.response, 'pending')));
      if (recordados.length > 0) {
        await this.db
          .update(rideOffers)
          .set({ recordatorios: sql`${rideOffers.recordatorios} + 1` })
          .where(and(inArray(rideOffers.id, recordados.map((v) => v.id)), eq(rideOffers.response, 'pending')));
      }
    }

    e.avisados += creadas.length;
    await this.registrar(ride, e, a, {
      etapa: que.etapa,
      segundos: que.segundos,
      candidatos: creadas.length,
      arrastrados: vivas.length,
      recordados: recordados.length,
      puesto: que.puesto,
      deTurno: que.deTurno,
    });

    const urgente = intento >= 2;
    const esperandoMin = Math.round((Date.now() - new Date(ride.createdAt).getTime()) / 60_000);
    const zona = ride.zoneId ? this.zones.byId(ride.zoneId)?.name : undefined;
    const turno = que.deTurno
      ? { cola: this.turnos.colas().porId(que.deTurno)?.nombre ?? que.deTurno, puesto: que.puesto ?? 1, sancionMin: a.sancionMin }
      : undefined;
    const sinUbicar = ride.pickupSource === 'sin_ubicar' || ride.pickupNivel === 'en_duda';
    const barrio = sinUbicar ? null : (this.turnos.colaDe(ctx.pickup)?.nombre ?? null);
    const aproximado = sinUbicar || ride.pickupNivel === 'aproximada';
    const carta = (o: { id: string; driverId: string; distanceKm: number; etaMinutes: number }): OfferPush => ({
      rideId: ride.id,
      urgente,
      offerId: o.id,
      firma: this.push.firmaAcuse(o.id),
      code: ride.code,
      pickupText: ride.pickupText,
      pickupReference: ride.pickupReference,
      pagoElectronico: ride.pagoElectronico,
      medioPago: ride.medioPago,
      servicio: ride.servicio,
      passengers: ride.passengers,
      distanceKm: o.distanceKm,
      etaMinutes: o.etaMinutes,
      expiresAt: venceDe(o.driverId).toISOString(),
      wave,
      porTurnos: true,
      barrio,
      aproximado,
      ...(turno ? { turno } : { conservaPuesto: ctx.turnoDe.has(o.driverId) }),
    });
    for (const o of creadas) {
      this.realtime.offerToDriver(o.driverId, carta(o));
      void this.ayudas?.avisar(o.driverId, o.id, { rideId: ride.id, code: ride.code, zona, venceEn: venceDe(o.driverId), urgente, esperandoMin });
    }
    for (const v of recordados) {
      this.realtime.offerToDriver(v.driverId, carta(v));
      void this.ayudas?.avisar(v.driverId, v.id, { rideId: ride.id, code: ride.code, zona, venceEn: vence, urgente, esperandoMin }, true);
    }
    // Las que no se recuerdan más siguen vivas: la aplicación abierta solo alarga su cuenta.
    for (const v of vivas) {
      if (v.recordatorios >= RECORDATORIOS_MAXIMOS) this.realtime.offerToDriver(v.driverId, carta(v));
    }

    // A quien no confirme que le llegó, se le vuelve a mandar una vez.
    const reenvioSeg = que.deTurno || que.etapa === 'movil' ? REENVIO_DEL_TURNO_SEG : this.env.AVISO_REENVIO_SEG;
    if (creadas.length > 0 && reenvioSeg > 0 && reenvioSeg < que.segundos) {
      await this.queue
        .add(
          AVISO_REENVIO_JOB,
          { rideId: ride.id, wave, intento },
          { jobId: `${ride.id}_i${intento}_p${e.paso + 1}_reaviso`, delay: reenvioSeg * 1000, removeOnComplete: true, removeOnFail: true },
        )
        .catch((error: unknown) => this.logger.warn({ err: error, rideId: ride.id }, 'No se programó el reenvío del aviso'));
    }

    this.logger.log(
      { rideId: ride.id, etapa: que.etapa, radioM: que.etapa === 'cercania' ? e.radioM : undefined, nuevos: creadas.length, recordados: recordados.length },
      'Oferta enviada',
    );
    return creadas.length;
  }

  private async registrar(
    ride: Carrera,
    e: EstadoDeBusqueda,
    a: AjustesTurnos,
    que: { etapa: EtapaDeBusqueda; segundos: number | null; candidatos: number; arrastrados?: number; recordados?: number; puesto?: number; deTurno?: string },
  ): Promise<void> {
    const radioM = que.etapa === 'cercania' ? (e.radioM ?? undefined) : que.etapa === 'al_lado' ? a.alLadoM : undefined;
    const cola = que.deTurno ?? (que.etapa === 'turno' ? (e.colaId ?? undefined) : undefined);
    await this.ayudas
      ?.registrar(ride.id, {
        wave: RONDA[que.etapa],
        intento: ride.intentoDespacho,
        startedAt: new Date().toISOString(),
        expiresAt: que.segundos === null ? null : new Date(Date.now() + que.segundos * 1000).toISOString(),
        radiusKm: radioM === undefined ? null : radioM / 1000,
        candidates: que.candidatos,
        etapa: que.etapa,
        ...(radioM === undefined ? {} : { radioM }),
        ...(cola ? { cola: this.turnos.colas().porId(cola)?.nombre ?? cola } : {}),
        ...(que.puesto ? { puesto: que.puesto } : {}),
        ...(que.arrastrados ? { arrastrados: que.arrastrados } : {}),
        ...(que.recordados ? { recordados: que.recordados } : {}),
        ...(que.etapa === 'mas_cercanos' ? { masCercanos: true } : {}),
      })
      .catch((error: unknown) => this.logger.warn({ err: error, rideId: ride.id }, 'No se anotó el paso en el registro de la carrera'));
  }

  /**
   * Da por vencidas las ofertas pendientes de esta vuelta (`rondas`: solo las
   * de esas partes; null, todas) y las quita de las pantallas.
   */
  private async vencerOfertas(rideId: string, intento: number, rondas: Oleada[] | null): Promise<void> {
    const vencidas = await this.db
      .update(rideOffers)
      .set({ response: 'expired' })
      .where(
        and(
          eq(rideOffers.rideId, rideId),
          eq(rideOffers.intento, intento),
          eq(rideOffers.response, 'pending'),
          ...(rondas ? [inArray(rideOffers.wave, rondas)] : []),
        ),
      )
      .returning({ driverId: rideOffers.driverId });
    for (const { driverId } of vencidas) {
      this.realtime.retirarOfertaDe(driverId, rideId);
      void this.push.revokeOffer(driverId, rideId).catch(() => undefined);
      await this.soltarReserva(driverId, rideId);
    }
  }

  /* -------------------------------------------------------------- por dentro */

  /** Guarda por dónde va la búsqueda y deja el temporizador del paso. */
  private async esperar(ride: Carrera, e: EstadoDeBusqueda, segundos: number): Promise<void> {
    e.paso += 1;
    await this.guardar(ride.id, e);
    await this.programar(ride.id, ride.intentoDespacho, e.paso, segundos);
  }

  private async guardar(rideId: string, e: EstadoDeBusqueda): Promise<void> {
    await this.db
      .update(rides)
      .set({ despachoTurnos: e, updatedAt: new Date() })
      .where(and(eq(rides.id, rideId), inArray(rides.status, ['PENDING', 'NOTIFIED'])));
  }

  private async programar(rideId: string, intento: number, paso: number, segundos: number): Promise<void> {
    await this.queue.add(
      PASO_DE_TURNOS_JOB,
      { rideId, intento, paso } satisfies PasoDeTurnosJob,
      // Sin dos puntos: BullMQ no los admite en un identificador propio.
      { jobId: `${rideId}_i${intento}_p${paso}`, delay: segundos * 1000, removeOnComplete: true, removeOnFail: true },
    );
  }

  /**
   * Aparta a los que se pueda para esta carrera y dice cuáles quedaron. El
   * apartado vive en Redis; si Redis se reinició y lo perdió, o no contesta,
   * manda la base: quien tiene viva la oferta de otra carrera no recibe esta.
   */
  private async apartar(driverIds: string[], rideId: string, ms: (driverId: string) => number): Promise<Set<string>> {
    const apartados = new Set<string>();
    await Promise.all(
      driverIds.map(async (id) => {
        if (await this.reservar(id, rideId, ms(id))) apartados.add(id);
      }),
    );
    if (apartados.size === 0) return apartados;
    const conOtra = await this.db
      .selectDistinct({ driverId: rideOffers.driverId })
      .from(rideOffers)
      .where(
        and(
          inArray(rideOffers.driverId, [...apartados]),
          ne(rideOffers.rideId, rideId),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
          gt(rideOffers.expiresAt, new Date()),
        ),
      );
    for (const { driverId } of conOtra) {
      apartados.delete(driverId);
      await this.soltarReserva(driverId, rideId);
    }
    return apartados;
  }

  /** Ya están contestando la oferta de otro cliente: la de esta carrera se les cierra y se les quita de la pantalla. */
  private async cerrarPorOtraOferta(ride: Carrera, ctx: Contexto, suyas: Contexto['vivas']): Promise<void> {
    if (suyas.length === 0) return;
    await this.db
      .update(rideOffers)
      .set({ response: 'expired' })
      .where(and(inArray(rideOffers.id, suyas.map((v) => v.id)), eq(rideOffers.response, 'pending')));
    for (const { driverId } of suyas) {
      this.realtime.retirarOfertaDe(driverId, ride.id);
      void this.push.revokeOffer(driverId, ride.id).catch(() => undefined);
    }
    const ids = new Set(suyas.map((v) => v.id));
    ctx.vivas = ctx.vivas.filter((v) => !ids.has(v.id));
  }

  /** Una sola oferta por taxi: aparta al conductor para esta carrera mientras dure la oferta. */
  private async reservar(driverId: string, rideId: string, ms: number): Promise<boolean> {
    try {
      return (await this.redis.eval(RESERVAR, 1, redisKeys.ofertaDe(driverId), rideId, String(Math.ceil(ms)))) === 1;
    } catch (error) {
      // Sin Redis no se puede saber: se le ofrece. La carrera no se queda sin buscar por esto.
      this.logger.warn({ err: error, driverId }, 'No se pudo apartar al conductor para la oferta');
      return true;
    }
  }

  private async soltarReserva(driverId: string, rideId: string): Promise<void> {
    await this.redis.eval(SOLTAR_SI_ES_MIO, 1, redisKeys.ofertaDe(driverId), rideId).catch(() => undefined);
  }

  /**
   * Un paso a la vez por carrera. Si otro lo tiene, se espera unos segundos:
   * un rechazo que llega mientras vence el paso no se puede perder. Si no
   * suelta, no se hace nada: el barrido de las carreras quietas la retoma.
   */
  private async conCerrojo(rideId: string, hacer: () => Promise<void>): Promise<void> {
    const clave = redisKeys.escalada(rideId);
    const valor = uuidv7();
    let mio = false;
    for (let vuelta = 0; vuelta < 40 && !mio; vuelta += 1) {
      mio = (await this.redis.set(clave, valor, 'EX', 30, 'NX')) === 'OK';
      if (!mio) await new Promise((r) => setTimeout(r, 150));
    }
    if (!mio) {
      this.logger.warn({ rideId }, 'Otro paso de esta carrera sigue en curso: este se deja');
      return;
    }
    try {
      await hacer();
    } finally {
      await this.redis.eval(SOLTAR_SI_ES_MIO, 1, clave, valor).catch(() => undefined);
    }
  }

  /** Las búsquedas por turnos que llevan rato quietas y sin ofertas vivas. Para el barrido. */
  async quietas(desdeHaceMs: number): Promise<string[]> {
    const filas = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(
        and(
          inArray(rides.status, ['PENDING', 'NOTIFIED']),
          sql`${rides.despachoTurnos} is not null`,
          lt(rides.updatedAt, new Date(Date.now() - desdeHaceMs)),
          isNull(rides.driverId),
          sql`not exists (select 1 from ride_offers o where o.ride_id = ${rides.id} and o.response = 'pending' and o.revoked_at is null and o.expires_at > now())`,
        ),
      )
      .limit(50);
    return filas.map((f) => f.id);
  }
}
