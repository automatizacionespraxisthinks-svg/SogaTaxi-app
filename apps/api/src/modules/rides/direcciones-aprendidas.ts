import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gt, gte, inArray, isNotNull, lte } from 'drizzle-orm';
import { haversineKm, leerDireccion, normalizarDireccion, normalizarParaBuscar, type Point } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { driverPositions, rideStatusHistory, rides } from '../../db/schema';
import { cercaDelMunicipio } from '../../db/limite-municipal';
import { puebloNombrado, quedaEnElMunicipio } from '../../db/municipios-vecinos';

/**
 * Direcciones aprendidas de los conductores (05/12/2026).
 *
 * Cuando un conductor marca «Llegué» y «Pasajero a bordo», el historial de
 * la carrera guarda dónde estaba. Eso es el sitio real de la recogida, y lo
 * sabe mejor que nadie: ni Google ni el callejero conocen «Manzana C casa 4,
 * El Recreo», pero dos conductores que recogieron ahí sí. La siguiente vez
 * que se pida la misma dirección, sale de ahí.
 *
 * Con cuidado, porque un punto mal aprendido manda taxis al sitio equivocado
 * una y otra vez:
 *
 *  - solo carreras terminadas (el pasajero se subió de verdad);
 *  - de cada carrera, el punto de «Llegué» y el de «A bordo» tienen que
 *    coincidir (a menos de 80 m): si no, el conductor marcó tarde o antes de
 *    tiempo, y esa carrera no enseña nada;
 *  - hacen falta al menos DOS recogidas que coincidan entre sí, y que sean
 *    la mayoría de las de esa dirección: si unas dicen un sitio y otras otro,
 *    no se aprende nada;
 *  - esas recogidas tienen que ser de al menos DOS conductores distintos
 *    (07/12/2026): una sola persona probando la aplicación desde su casa
 *    marcaba «Llegué» dos veces en el mismo sitio y enseñaba un punto falso;
 *  - el taxi tenía que estar detenido al marcar «Llegué» (11/12/2026): en
 *    producción, una de cada tres marcas no era confiable, casi siempre por
 *    marcar andando, antes de llegar. Las carreras anteriores, donde no se
 *    sabe, siguen contando;
 *  - una dirección con nomenclatura («calle 13 # 10-25») es la misma para
 *    cualquier cliente; una sin ella («mi casa», «donde la señora Rosa») solo
 *    vale para el mismo cliente.
 */

const MISMA_RECOGIDA_M = 80;
const MISMO_SITIO_M = 60;
const MINIMO_DE_RECOGIDAS = 2;
const MINIMO_DE_CONDUCTORES = 2;
/** Un año: más atrás puede haber cambiado la entrada o el cliente. */
const DIAS_DE_MEMORIA = 365;
const REFRESCO_MS = 10 * 60_000;
const MAXIMO_DE_FILAS = 40_000;

/**
 * Las posiciones guardadas en estos segundos antes de «Llegué» dicen si
 * estaba detenido. Doce: quieto se guarda una cada 10 s, así que siempre hay
 * al menos una; y a 20 km/h en doce segundos se recorren más de 60 m.
 */
const VENTANA_DETENIDO_MS = 12_000;
/** Todas a menos de esto de la marca: el taxi no se movió. */
const DETENIDO_M = 30;

/**
 * Si el taxi estaba detenido al marcar «Llegué», por sus últimas posiciones
 * guardadas (durante una carrera se guarda una cada 10 s o cada 20 m). Null
 * si no hay con qué saberlo. Pura.
 */
export function estabaDetenido(marca: Point | undefined, posiciones: Point[]): boolean | null {
  if (!marca || posiciones.length === 0) return null;
  return posiciones.every((p) => haversineKm(p, marca) * 1000 <= DETENIDO_M);
}

export interface Recogida {
  /** `claveDeDireccion` del texto, calculada una vez al leer. */
  clave: string;
  customerId: string;
  punto: Point;
  /** Quién recogió. Sin él (pruebas viejas), cada recogida cuenta como de un conductor distinto. */
  conductorId?: string | null;
}

/**
 * Una recogida enseña solo si quedó en el municipio de la dirección: en
 * Sogamoso (o pegada a su borde) si el texto no nombra pueblo; en Nobsa o
 * Firavitoba si los nombra. Una carrera pedida por ubicación en Nobsa con
 * «calle 5 # 3-20» escrito no le enseña nada a esa dirección de Sogamoso.
 */
export function enSuMunicipio(texto: string, punto: Point): boolean {
  const enPueblo = puebloNombrado(texto);
  if (enPueblo) return quedaEnElMunicipio(punto, enPueblo.municipio);
  return cercaDelMunicipio(punto, 0.5);
}

/** La forma de comparar dos direcciones: el núcleo si tiene nomenclatura; si no, el texto limpio. */
export function claveDeDireccion(texto: string): { clave: string; conNomenclatura: boolean } {
  /*
   * «Calle 5 # 3-20 Nobsa» no es la «calle 5 # 3-20» de Sogamoso (pieza 6,
   * 11/12/2026): la clave lleva el pueblo, para que lo guardado, lo aprendido
   * y la lista de la oficina no mezclen las dos.
   */
  const enPueblo = puebloNombrado(texto);
  const sufijo = enPueblo ? ` (${enPueblo.pueblo.toLowerCase()})` : '';
  const leida = leerDireccion(enPueblo ? enPueblo.sinElPueblo : texto);
  if (leida) return { clave: `${leida.nucleo}${sufijo}`, conNomenclatura: true };
  return { clave: `${normalizarParaBuscar(normalizarDireccion(enPueblo ? enPueblo.sinElPueblo : texto))}${sufijo}`, conNomenclatura: false };
}

/**
 * El punto aprendido para una dirección, o null. Pura, para probarla sin
 * base de datos.
 */
export function puntoAprendido(
  recogidas: Recogida[],
  texto: string,
  customerId: string | null,
): { point: Point; veces: number } | null {
  const { clave, conNomenclatura } = claveDeDireccion(texto);
  // Un texto tan corto («casa», «aquí») no identifica ningún sitio.
  if (clave.length < 6) return null;
  const puntos = recogidas
    .filter((r) => r.clave === clave && (conNomenclatura || (customerId !== null && r.customerId === customerId)))
    .map((r, i) => ({ ...r.punto, quien: r.conductorId ?? `sin-${i}` }));
  if (puntos.length < MINIMO_DE_RECOGIDAS) return null;

  // El grupo más grande de recogidas que coinciden entre sí.
  let grupo: Array<Point & { quien: string }> = [];
  for (const p of puntos) {
    const cerca = puntos.filter((q) => haversineKm(p, q) * 1000 <= MISMO_SITIO_M);
    if (cerca.length > grupo.length) grupo = cerca;
  }
  if (grupo.length < MINIMO_DE_RECOGIDAS || grupo.length * 2 <= puntos.length) return null;
  if (new Set(grupo.map((p) => p.quien)).size < MINIMO_DE_CONDUCTORES) return null;
  const point = {
    lat: grupo.reduce((s, p) => s + p.lat, 0) / grupo.length,
    lng: grupo.reduce((s, p) => s + p.lng, 0) / grupo.length,
  };
  return { point, veces: grupo.length };
}

/**
 * De las dos marcas de una carrera, dónde fue la recogida: el punto medio si
 * coinciden, el único que haya si solo hay uno, nada si no coinciden.
 */
export function puntoDeLaRecogida(llegue: Point | null, aBordo: Point | null): Point | null {
  if (llegue && aBordo) {
    if (haversineKm(llegue, aBordo) * 1000 > MISMA_RECOGIDA_M) return null;
    return { lat: (llegue.lat + aBordo.lat) / 2, lng: (llegue.lng + aBordo.lng) / 2 };
  }
  return llegue ?? aBordo;
}

@Injectable()
export class DireccionesAprendidasService {
  private readonly logger = new Logger(DireccionesAprendidasService.name);
  private recogidas: Recogida[] = [];
  private leidasEn = 0;
  private leyendo: Promise<void> | null = null;

  constructor(@Inject(DB) private readonly db: Database) {}

  async buscar(texto: string, customerId: string | null): Promise<{ point: Point; veces: number } | null> {
    try {
      await this.refrescar();
      return puntoAprendido(this.recogidas, texto, customerId);
    } catch (error) {
      // No poder aprender no impide ubicar con Google o el callejero.
      this.logger.warn({ error }, 'No se pudieron leer las direcciones aprendidas');
      return null;
    }
  }

  /**
   * Si el conductor estaba detenido al marcar «Llegué» a esa hora. Null si no
   * se sabe; un fallo aquí no impide marcar la llegada.
   */
  async llegoDetenido(driverId: string, marca: Point | undefined, cuando: Date): Promise<boolean | null> {
    if (!marca) return null;
    try {
      const posiciones = await this.db
        .select({ lat: driverPositions.lat, lng: driverPositions.lng })
        .from(driverPositions)
        .where(
          and(
            eq(driverPositions.driverId, driverId),
            gte(driverPositions.recordedAt, new Date(cuando.getTime() - VENTANA_DETENIDO_MS)),
            lte(driverPositions.recordedAt, new Date(cuando.getTime() + 2_000)),
          ),
        )
        .limit(20);
      return estabaDetenido(marca, posiciones);
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo saber si el taxi estaba detenido al llegar');
      return null;
    }
  }

  /** Lee de nuevo las recogidas cada diez minutos; mientras, usa las que tiene. */
  private async refrescar(): Promise<void> {
    if (Date.now() - this.leidasEn < REFRESCO_MS) return;
    this.leyendo ??= this.leer().finally(() => (this.leyendo = null));
    // Ya hay unas (24/12/2026): se sigue con ellas y las nuevas llegan por
    // detrás, para que quien pide un taxi no espere. Si falla, se vuelve a
    // intentar en un minuto.
    if (this.leidasEn > 0) {
      this.leyendo.catch(() => (this.leidasEn = Date.now() - REFRESCO_MS + 60_000));
      return;
    }
    await this.leyendo;
  }

  private async leer(): Promise<void> {
    const filas = await this.db
      .select({
        rideId: rides.id,
        texto: rides.pickupText,
        customerId: rides.customerId,
        conductorId: rides.driverId,
        llegoDetenido: rides.llegoDetenido,
        estado: rideStatusHistory.toStatus,
        lat: rideStatusHistory.lat,
        lng: rideStatusHistory.lng,
      })
      .from(rides)
      .innerJoin(rideStatusHistory, eq(rideStatusHistory.rideId, rides.id))
      .where(
        and(
          eq(rides.status, 'COMPLETED'),
          gt(rides.createdAt, new Date(Date.now() - DIAS_DE_MEMORIA * 86_400_000)),
          inArray(rideStatusHistory.toStatus, ['DRIVER_ARRIVED', 'IN_PROGRESS']),
          isNotNull(rideStatusHistory.lat),
          isNotNull(rideStatusHistory.lng),
        ),
      )
      .orderBy(desc(rides.createdAt))
      .limit(MAXIMO_DE_FILAS);

    const porCarrera = new Map<string, { texto: string; customerId: string; conductorId: string | null; llegue: Point | null; aBordo: Point | null }>();
    for (const f of filas) {
      // Marcó «Llegué» andando: esa carrera no enseña nada.
      if (f.llegoDetenido === false) continue;
      const c = porCarrera.get(f.rideId) ?? { texto: f.texto, customerId: f.customerId, conductorId: f.conductorId, llegue: null, aBordo: null };
      const p = { lat: f.lat!, lng: f.lng! };
      if (f.estado === 'DRIVER_ARRIVED') c.llegue = p;
      else c.aBordo = p;
      porCarrera.set(f.rideId, c);
    }
    const recogidas: Recogida[] = [];
    for (const c of porCarrera.values()) {
      const punto = puntoDeLaRecogida(c.llegue, c.aBordo);
      if (punto && enSuMunicipio(c.texto, punto)) recogidas.push({ clave: claveDeDireccion(c.texto).clave, customerId: c.customerId, punto, conductorId: c.conductorId });
    }
    this.recogidas = recogidas;
    this.leidasEn = Date.now();
  }
}
