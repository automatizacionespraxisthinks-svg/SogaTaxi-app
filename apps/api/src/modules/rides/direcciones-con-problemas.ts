import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { haversineKm, type NivelDeRecogida, type Point, type ServicioDeHoy } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { direccionesConProblemas, rideStatusHistory, rides } from '../../db/schema';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import { BarriosService } from '../pricing/barrios.service';
import { claveDeDireccion, puntoDeLaRecogida } from './direcciones-aprendidas';
import type { Actor } from './rides.service';

/**
 * El registro de direcciones con problemas (11/12/2026, estándar §6 y §11).
 *
 * Cada vez que se pide una dirección escrita y el sistema solo logra un punto
 * aproximado, o ninguno, queda anotada aquí con las veces que se ha pedido.
 * La oficina ve la lista ordenada por las más pedidas y la revisa cuando
 * tenga tiempo. Nada de esto detiene una carrera: si anotar falla, la carrera
 * sigue igual.
 *
 * Una dirección sale sola de la lista cuando el sistema ya la ubica con
 * precisión (la guardó la oficina, se aprendió de los conductores o las
 * fuentes se actualizaron), y vuelve a entrar si deja de ubicarla.
 *
 * También entran las que el sistema ubica con precisión pero donde dos
 * conductores distintos recogieron a más de 150 m de ese punto: lo guardado
 * no puede ser definitivo.
 *
 * Los puntos que traen las filas son sugerencias para la operadora. Ninguno
 * se usa para ubicar una carrera hasta que ella lo guarde.
 */

/** Un texto tan corto («casa», «aquí») no identifica ningún sitio: no se anota. */
export const CLAVE_MINIMA = 6;
const MAXIMO_EN_LA_LISTA = 300;
/** Una recogida real más lejos que esto del punto pone en duda el punto (estándar §11). */
export const RECOGIDA_LEJOS_M = 150;
/** Hacen falta dos conductores distintos: uno solo pudo marcar mal. */
const CONDUCTORES_PARA_REVISAR = 2;

export interface PedidoEnElRegistro {
  /** Lo que escribió el cliente. */
  texto: string;
  /** El barrio que dijo el cliente o, si no dijo, el del punto sugerido. */
  barrio?: string;
  nivel: NivelDeRecogida;
  /** El punto que dieron las fuentes; ausente si ninguna dio uno. */
  punto?: Point;
  ubicadaComo?: string;
  motivo?: string;
  rideId?: string;
  /** El punto vale solo para ese cliente: no saca de la lista lo que escriben otros. */
  delCliente?: boolean;
}

/**
 * Qué se hace en el registro con una dirección recién ubicada. Pura, para
 * probarla sin base de datos.
 *
 *  - `anotar`: quedó aproximada o en duda.
 *  - `resolver`: se ubicó con precisión por lo escrito; si estaba en la lista, sale.
 *  - `nada`: el cliente compartió su ubicación (eso no dice nada de la
 *    dirección escrita), el texto no identifica un sitio, o el punto es de
 *    ese cliente y de nadie más.
 */
export function queHacerEnElRegistro(
  texto: string,
  nivel: NivelDeRecogida,
  delCliente = false,
): { accion: 'anotar' | 'resolver'; clave: string; conNomenclatura: boolean } | { accion: 'nada' } {
  if (nivel === 'exacta') return { accion: 'nada' };
  const { clave, conNomenclatura } = claveDeDireccion(texto);
  if (clave.length < CLAVE_MINIMA) return { accion: 'nada' };
  const anotar = nivel === 'aproximada' || nivel === 'en_duda';
  if (!anotar && delCliente && !conNomenclatura) return { accion: 'nada' };
  return { accion: anotar ? 'anotar' : 'resolver', clave, conNomenclatura };
}

/**
 * Qué enseña una recogida real sobre la dirección de su carrera. Pura.
 *
 *  - `sugerir`: el sistema no la ubicó bien; donde se recogió es una
 *    sugerencia para la operadora.
 *  - `lejos`: el sistema la ubicó con precisión, pero se recogió a más de 150 m.
 *  - `nada`: no hay punto fiable de la recogida, o todo coincide.
 */
export function queEnsenaLaRecogida(carrera: {
  pickupSource: string | null;
  pickupNivel: string | null;
  pickup: Point | null;
  llegoDetenido: boolean | null;
  llegue: Point | null;
  aBordo: Point | null;
}): { accion: 'sugerir' | 'lejos'; punto: Point } | { accion: 'nada' } {
  // Marcó «Llegué» andando: esa carrera no enseña nada.
  if (carrera.llegoDetenido === false) return { accion: 'nada' };
  // Hacen falta las dos marcas y que coincidan.
  if (!carrera.llegue || !carrera.aBordo) return { accion: 'nada' };
  const punto = puntoDeLaRecogida(carrera.llegue, carrera.aBordo);
  if (!punto) return { accion: 'nada' };
  if (carrera.pickupSource === 'sin_ubicar' || carrera.pickupNivel === 'aproximada' || carrera.pickupNivel === 'en_duda') {
    return { accion: 'sugerir', punto };
  }
  // Solo direcciones escritas: la ubicación del cliente y los lugares del catálogo van por otro lado.
  if (carrera.pickupSource !== 'geocodificada' || !carrera.pickup) return { accion: 'nada' };
  if (carrera.pickupNivel !== 'verificada' && carrera.pickupNivel !== 'confiable') return { accion: 'nada' };
  return haversineKm(punto, carrera.pickup) * 1000 > RECOGIDA_LEJOS_M ? { accion: 'lejos', punto } : { accion: 'nada' };
}

const NO_UBICADAS = ['aproximada', 'en_duda'] as const;
/** Las 5 a. m. de hoy en Sogamoso: desde ahí se cuentan los servicios del día. */
const DESDE_LAS_CINCO = sql`((date_trunc('day', (now() at time zone 'America/Bogota') - interval '5 hours') + interval '5 hours') at time zone 'America/Bogota')`;

@Injectable()
export class DireccionesConProblemasService {
  private readonly logger = new Logger(DireccionesConProblemasService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(BarriosService) private readonly barrios: BarriosService,
  ) {}

  /**
   * Deja en el registro lo que pasó al ubicar una dirección escrita. Se llama
   * después de guardar la carrera y nunca lanza.
   */
  async registrar(pedido: PedidoEnElRegistro): Promise<void> {
    try {
      const que = queHacerEnElRegistro(pedido.texto, pedido.nivel, pedido.delCliente);
      if (que.accion === 'nada') return;
      const t = direccionesConProblemas;
      if (que.accion === 'resolver') {
        // Las de «recogida lejos» no salen por aquí: el sistema ya las ubicaba con precisión.
        await this.db
          .update(t)
          .set({ resueltaEn: new Date() })
          .where(and(eq(t.clave, que.clave), isNull(t.resueltaEn), inArray(t.nivel, [...NO_UBICADAS])));
        return;
      }
      const ahora = new Date();
      const lat = pedido.punto?.lat ?? null;
      const lng = pedido.punto?.lng ?? null;
      // De «calle 1 # 16-37 (aproximada: entre dos cuadras…)» queda solo el cómo.
      const ubicadaComo = pedido.ubicadaComo ? (/\(aproximada: (.+)\)\s*$/.exec(pedido.ubicadaComo)?.[1] ?? pedido.ubicadaComo) : null;
      const comunes = {
        nivel: pedido.nivel as 'aproximada' | 'en_duda',
        ubicadaComo,
        motivo: pedido.motivo ?? null,
        ultimaVez: ahora,
        resueltaEn: null,
      };
      // Lo que sugirió un cliente o un conductor vale más que lo que digan las fuentes.
      const dePersona = sql`(${t.sugeridoPor} in ('cliente', 'conductor') and ${t.nivel} <> 'recogida_lejos')`;
      await this.db
        .insert(t)
        .values({
          id: uuidv7(),
          clave: que.clave,
          direccion: que.clave,
          conNomenclatura: que.conNomenclatura,
          primeraVez: ahora,
          lat,
          lng,
          sugeridoPor: lat !== null ? 'fuentes' : null,
          barrio: pedido.barrio ?? null,
          ultimaCarreraId: pedido.rideId ?? null,
          ...comunes,
        })
        .onConflictDoUpdate({
          target: t.clave,
          set: {
            ...comunes,
            veces: sql`${t.veces} + 1`,
            // Un pedido sin barrio no borra el que ya se sabía.
            barrio: pedido.barrio ? pedido.barrio : sql`${t.barrio}`,
            lat: sql`case when ${dePersona} then ${t.lat} else ${lat}::float8 end`,
            lng: sql`case when ${dePersona} then ${t.lng} else ${lng}::float8 end`,
            sugeridoPor: sql`case when ${dePersona} then ${t.sugeridoPor} when ${lat}::float8 is null then null else 'fuentes' end`,
            conductoresLejos: [],
            // Un pedido rechazado (una vereda sin ubicar) no deja carrera: se conserva la anterior.
            ultimaCarreraId: pedido.rideId ? pedido.rideId : sql`${t.ultimaCarreraId}`,
          },
        });
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo anotar la dirección en el registro de direcciones con problemas');
    }
  }

  /**
   * Un punto mejor para una dirección que está en la lista: donde un cliente
   * compartió su ubicación escribiendo esa misma dirección, o donde un
   * conductor recogió. No crea filas ni ubica nada: solo le deja a la
   * operadora una sugerencia mejor que la de las fuentes. Nunca lanza.
   */
  async sugerir(texto: string, punto: Point, por: 'cliente' | 'conductor'): Promise<void> {
    try {
      const { clave, conNomenclatura } = claveDeDireccion(texto);
      if (clave.length < CLAVE_MINIMA) return;
      // Con ubicación compartida el texto puede ser cualquier cosa («aquí estoy»): solo nomenclaturas.
      if (por === 'cliente' && !conNomenclatura) return;
      const t = direccionesConProblemas;
      await this.db
        .update(t)
        .set({ lat: punto.lat, lng: punto.lng, sugeridoPor: por })
        .where(
          and(
            eq(t.clave, clave),
            isNull(t.resueltaEn),
            isNull(t.descartadaEn),
            inArray(t.nivel, [...NO_UBICADAS]),
            // La ubicación del cliente manda sobre la marca del conductor.
            por === 'cliente' ? undefined : or(isNull(t.sugeridoPor), eq(t.sugeridoPor, 'fuentes')),
          ),
        );
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo guardar la sugerencia de punto');
    }
  }

  /**
   * Lo que enseña una recogida, cuando el conductor marca «Pasajero a bordo»
   * (ver `queEnsenaLaRecogida`). Nunca lanza.
   */
  async trasLaRecogida(rideId: string, aBordo: Point | undefined): Promise<void> {
    try {
      if (!aBordo) return;
      const [ride] = await this.db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
      if (!ride?.driverId) return;
      const [marca] = await this.db
        .select({ lat: rideStatusHistory.lat, lng: rideStatusHistory.lng })
        .from(rideStatusHistory)
        .where(and(eq(rideStatusHistory.rideId, rideId), eq(rideStatusHistory.toStatus, 'DRIVER_ARRIVED')))
        .orderBy(desc(rideStatusHistory.at))
        .limit(1);
      const que = queEnsenaLaRecogida({
        pickupSource: ride.pickupSource,
        pickupNivel: ride.pickupNivel,
        pickup: ride.pickupLat !== null && ride.pickupLng !== null ? { lat: ride.pickupLat, lng: ride.pickupLng } : null,
        llegoDetenido: ride.llegoDetenido,
        llegue: marca?.lat != null && marca.lng != null ? { lat: marca.lat, lng: marca.lng } : null,
        aBordo,
      });
      if (que.accion === 'sugerir') await this.sugerir(ride.pickupText, que.punto, 'conductor');
      if (que.accion === 'lejos') await this.recogidaLejos(ride.pickupText, que.punto, ride.driverId, rideId);
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo revisar la recogida contra el registro de direcciones');
    }
  }

  /**
   * Una dirección que el sistema ubica con precisión, pero donde se recogió a
   * más de 150 m. Queda guardada sin mostrarse hasta que sean dos conductores
   * distintos; si la dirección ya está en la lista por no ubicarse, no se toca.
   */
  private async recogidaLejos(texto: string, punto: Point, conductorId: string, rideId: string): Promise<void> {
    const { clave, conNomenclatura } = claveDeDireccion(texto);
    if (!conNomenclatura || clave.length < CLAVE_MINIMA) return;
    const t = direccionesConProblemas;
    const ahora = new Date();
    const yaAbierta = sql`(${t.nivel} = 'recogida_lejos' and ${t.resueltaEn} is null)`;
    const uno = JSON.stringify([conductorId]);
    await this.db
      .insert(t)
      .values({
        id: uuidv7(),
        clave,
        direccion: clave,
        conNomenclatura,
        nivel: 'recogida_lejos',
        lat: punto.lat,
        lng: punto.lng,
        sugeridoPor: 'conductor',
        conductoresLejos: [conductorId],
        ultimaCarreraId: rideId,
        primeraVez: ahora,
        ultimaVez: ahora,
      })
      .onConflictDoUpdate({
        target: t.clave,
        // Una fila abierta por no ubicarse sigue su camino: ahí el punto llega como sugerencia.
        setWhere: sql`${t.nivel} = 'recogida_lejos' or ${t.resueltaEn} is not null`,
        set: {
          conductoresLejos: sql`case
            when ${yaAbierta} and ${t.conductoresLejos} @> ${uno}::jsonb then ${t.conductoresLejos}
            when ${yaAbierta} then ${t.conductoresLejos} || ${uno}::jsonb
            else ${uno}::jsonb end`,
          veces: sql`case when ${yaAbierta} then ${t.veces} + 1 else 1 end`,
          nivel: 'recogida_lejos',
          lat: punto.lat,
          lng: punto.lng,
          sugeridoPor: 'conductor',
          ubicadaComo: null,
          motivo: null,
          ultimaCarreraId: rideId,
          ultimaVez: ahora,
          resueltaEn: null,
          descartadaEn: null,
        },
      });
  }

  /**
   * Los servicios de hoy del conductor (desde las 5 a. m.), del más reciente
   * al más viejo, para que diga cuál estaba mal ubicado sin escribir nada
   * (etapa 3, pantalla 4). Solo los que recogió: de los demás no sabe dónde era.
   */
  async serviciosDeHoy(driverId: string): Promise<ServicioDeHoy[]> {
    const filas = await this.db
      .select({
        rideId: rides.id,
        hora: rides.startedAt,
        direccion: rides.pickupText,
        lat: rides.pickupLat,
        lng: rides.pickupLng,
        // Con nombres escritos: en una consulta de una sola tabla las columnas salen sin su tabla y «id» se confundía.
        avisada: sql<boolean>`exists (select 1 from direcciones_con_problemas d where d.ultima_carrera_id = "rides"."id" and d.conductor_aviso)`,
      })
      .from(rides)
      .where(
        and(
          eq(rides.driverId, driverId),
          inArray(rides.status, ['IN_PROGRESS', 'COMPLETED']),
          gte(rides.startedAt, DESDE_LAS_CINCO),
        ),
      )
      .orderBy(desc(rides.startedAt))
      .limit(40);
    return filas
      .filter((f) => f.direccion !== '[suprimido]')
      .map((f) => ({
        rideId: f.rideId,
        hora: (f.hora ?? new Date()).toISOString(),
        direccion: f.direccion,
        barrio: f.lat !== null && f.lng !== null ? this.barrios.barrioDe({ lat: f.lat, lng: f.lng }) : null,
        avisada: f.avisada,
      }));
  }

  /**
   * El conductor dijo «esta dirección estaba mal ubicada» de un servicio suyo
   * de hoy. La dirección entra a la lista de la oficina con el punto donde
   * recogió al cliente, sin esperar a un segundo conductor. Si ya estaba en la
   * lista por no ubicarse, queda marcada y con ese punto como sugerencia. No
   * cambia dónde se ubica: eso lo decide la oficina al guardarla.
   */
  async avisoDelConductor(rideId: string, conductor: { id: string; name: string; code: string }): Promise<void> {
    const [ride] = await this.db
      .select()
      .from(rides)
      .where(and(eq(rides.id, rideId), eq(rides.driverId, conductor.id), inArray(rides.status, ['IN_PROGRESS', 'COMPLETED']), gte(rides.startedAt, DESDE_LAS_CINCO)))
      .limit(1);
    if (!ride) throw new AppError('NOT_FOUND', 'Ese servicio no es de hoy');
    const { clave, conNomenclatura } = claveDeDireccion(ride.pickupText);
    // «Mi casa» y parecidos: se le agradece igual, pero no hay dirección que corregir.
    if (clave.length < CLAVE_MINIMA) return;

    const [abordo] = await this.db
      .select({ lat: rideStatusHistory.lat, lng: rideStatusHistory.lng })
      .from(rideStatusHistory)
      .where(and(eq(rideStatusHistory.rideId, rideId), eq(rideStatusHistory.toStatus, 'IN_PROGRESS')))
      .orderBy(desc(rideStatusHistory.at))
      .limit(1);
    const punto = abordo?.lat != null && abordo.lng != null ? { lat: abordo.lat, lng: abordo.lng } : null;

    const t = direccionesConProblemas;
    const ahora = new Date();
    const uno = JSON.stringify([conductor.id]);
    const sinUbicar = sql`(${t.resueltaEn} is null and ${t.descartadaEn} is null and ${t.nivel} in ('aproximada', 'en_duda'))`;
    const yaLejos = sql`(${t.resueltaEn} is null and ${t.descartadaEn} is null and ${t.nivel} = 'recogida_lejos')`;
    await this.db
      .insert(t)
      .values({
        id: uuidv7(),
        clave,
        direccion: clave,
        conNomenclatura,
        nivel: 'recogida_lejos',
        lat: punto?.lat ?? null,
        lng: punto?.lng ?? null,
        sugeridoPor: punto ? 'conductor' : null,
        conductoresLejos: [conductor.id],
        conductorAviso: true,
        ultimaCarreraId: rideId,
        primeraVez: ahora,
        ultimaVez: ahora,
      })
      .onConflictDoUpdate({
        target: t.clave,
        set: {
          // La que no se ubicaba sigue con su motivo; la demás queda como «recogida lejos».
          nivel: sql`case when ${sinUbicar} then ${t.nivel} else 'recogida_lejos' end`,
          conductoresLejos: sql`case
            when ${yaLejos} and ${t.conductoresLejos} @> ${uno}::jsonb then ${t.conductoresLejos}
            when ${yaLejos} then ${t.conductoresLejos} || ${uno}::jsonb
            when ${sinUbicar} then ${t.conductoresLejos}
            else ${uno}::jsonb end`,
          veces: sql`case when ${sinUbicar} or ${yaLejos} then ${t.veces} + 1 else 1 end`,
          // La ubicación que compartió un cliente manda sobre la marca del conductor.
          ...(punto
            ? {
                lat: sql`case when ${sinUbicar} and ${t.sugeridoPor} = 'cliente' then ${t.lat} else ${punto.lat} end`,
                lng: sql`case when ${sinUbicar} and ${t.sugeridoPor} = 'cliente' then ${t.lng} else ${punto.lng} end`,
                sugeridoPor: sql`case when ${sinUbicar} and ${t.sugeridoPor} = 'cliente' then ${t.sugeridoPor} else 'conductor' end`,
              }
            : {}),
          conductorAviso: true,
          ultimaCarreraId: rideId,
          ultimaVez: ahora,
          resueltaEn: null,
          descartadaEn: null,
        },
      });
    await this.audit
      .record({
        actorId: conductor.id,
        actorName: `${conductor.name} (${conductor.code})`,
        role: 'driver',
        action: 'Avisó que una dirección estaba mal ubicada',
        entity: 'direcciones_con_problemas',
        entityId: clave,
        after: { carrera: ride.code, conPunto: punto !== null },
      })
      .catch((error: unknown) => this.logger.warn({ err: error }, 'No se pudo anotar el aviso del conductor'));
  }

  /** La oficina guardó esa dirección: sale de la lista, por lo que sea que estuviera. */
  async salioPorGuardada(clave: string, db: Database = this.db): Promise<void> {
    const t = direccionesConProblemas;
    // Los conductores se dejan: si la operadora deshace, la fila vuelve como estaba.
    // Al reabrirse por una recogida nueva, `recogidaLejos` empieza la cuenta de cero.
    await db.update(t).set({ resueltaEn: new Date() }).where(and(eq(t.clave, clave), isNull(t.resueltaEn)));
  }

  /** La lista por revisar: primero las más pedidas, y entre iguales, las más recientes. */
  async porRevisar() {
    const t = direccionesConProblemas;
    const filas = await this.db
      .select({
        id: t.id,
        direccion: t.direccion,
        barrio: t.barrio,
        nivel: t.nivel,
        lat: t.lat,
        lng: t.lng,
        sugeridoPor: t.sugeridoPor,
        conductorAviso: t.conductorAviso,
        ubicadaComo: t.ubicadaComo,
        motivo: t.motivo,
        veces: t.veces,
        conductoresLejos: sql<number>`jsonb_array_length(${t.conductoresLejos})`,
        primeraVez: t.primeraVez,
        ultimaVez: t.ultimaVez,
        escrito: rides.pickupText,
        referencia: rides.pickupReference,
        ultimaCarrera: rides.code,
        latDeLaCarrera: rides.pickupLat,
        lngDeLaCarrera: rides.pickupLng,
        origenDeLaCarrera: rides.pickupSource,
      })
      .from(t)
      .leftJoin(rides, eq(rides.id, t.ultimaCarreraId))
      .where(
        and(
          isNull(t.resueltaEn),
          isNull(t.descartadaEn),
          // Si un conductor avisó desde la aplicación, no espera al segundo.
          sql`(${t.nivel} <> 'recogida_lejos' or ${t.conductorAviso} or jsonb_array_length(${t.conductoresLejos}) >= ${CONDUCTORES_PARA_REVISAR})`,
        ),
      )
      .orderBy(desc(t.veces), desc(t.ultimaVez))
      .limit(MAXIMO_EN_LA_LISTA);
    return filas.map(({ lat, lng, escrito, latDeLaCarrera, lngDeLaCarrera, origenDeLaCarrera, ...f }) => ({
      ...f,
      puntoSugerido: lat !== null && lng !== null ? { lat, lng } : null,
      /*
       * Donde la puso el sistema en la última carrera, para verlo junto al
       * punto que dejó una persona (pantalla 7). Solo si el sistema la ubicó
       * de verdad y lo sugerido es de un conductor o un cliente.
       */
      puntoDelSistema:
        (f.sugeridoPor === 'conductor' || f.sugeridoPor === 'cliente') &&
        (origenDeLaCarrera === 'geocodificada' || origenDeLaCarrera === 'catalogo') &&
        latDeLaCarrera !== null &&
        lngDeLaCarrera !== null
          ? { lat: latDeLaCarrera, lng: lngDeLaCarrera }
          : null,
      // Si el cliente pidió suprimir sus datos, lo que escribió ya no está.
      escrito: escrito && escrito !== '[suprimido]' ? escrito : null,
    }));
  }

  /** La fila, para guardar su dirección desde la lista. */
  async porId(id: string) {
    const [fila] = await this.db.select().from(direccionesConProblemas).where(eq(direccionesConProblemas.id, id)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Esa dirección ya no está en la lista');
    return fila;
  }

  /**
   * La oficina la quita de la lista sin guardarla: no es una dirección («mi
   * casa»), o no vale la pena. No vuelve aunque se pida otra vez; solo vuelve
   * si dos conductores recogen lejos de donde el sistema la ubica.
   */
  /**
   * «Deshacer» del panel: la fila vuelve a la lista por revisar, sea que la
   * operadora la descartó o que la guardó y se arrepintió.
   */
  async restaurar(id: string, actor: Actor) {
    const fila = await this.porId(id);
    if (!fila.descartadaEn && !fila.resueltaEn) return { ok: true };
    await this.db.transaction(async (tx) => {
      await tx.update(direccionesConProblemas).set({ descartadaEn: null, resueltaEn: null }).where(eq(direccionesConProblemas.id, id));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Devolvió una dirección a la lista por revisar',
          entity: 'direcciones_con_problemas',
          entityId: fila.direccion,
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    return { ok: true };
  }

  async descartar(id: string, actor: Actor) {
    const fila = await this.porId(id);
    if (fila.descartadaEn) return { ok: true };
    await this.db.transaction(async (tx) => {
      await tx.update(direccionesConProblemas).set({ descartadaEn: new Date() }).where(eq(direccionesConProblemas.id, id));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Descartó una dirección con problemas',
          entity: 'direcciones_con_problemas',
          entityId: fila.direccion,
          before: { nivel: fila.nivel, veces: fila.veces },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    return { ok: true };
  }
}
