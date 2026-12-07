import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { haversineKm, leerDireccion, normalizarDireccion, normalizarParaBuscar, type Point } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { rideStatusHistory, rides } from '../../db/schema';
import { cercaDelMunicipio } from '../../db/limite-municipal';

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

export interface Recogida {
  /** `claveDeDireccion` del texto, calculada una vez al leer. */
  clave: string;
  customerId: string;
  punto: Point;
  /** Quién recogió. Sin él (pruebas viejas), cada recogida cuenta como de un conductor distinto. */
  conductorId?: string | null;
}

/** La forma de comparar dos direcciones: el núcleo si tiene nomenclatura; si no, el texto limpio. */
export function claveDeDireccion(texto: string): { clave: string; conNomenclatura: boolean } {
  const leida = leerDireccion(texto);
  if (leida) return { clave: leida.nucleo, conNomenclatura: true };
  return { clave: normalizarParaBuscar(normalizarDireccion(texto)), conNomenclatura: false };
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

  /** Lee de nuevo las recogidas cada diez minutos; mientras, usa las que tiene. */
  private async refrescar(): Promise<void> {
    if (Date.now() - this.leidasEn < REFRESCO_MS) return;
    this.leyendo ??= this.leer().finally(() => (this.leyendo = null));
    await this.leyendo;
  }

  private async leer(): Promise<void> {
    const filas = await this.db
      .select({
        rideId: rides.id,
        texto: rides.pickupText,
        customerId: rides.customerId,
        conductorId: rides.driverId,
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
      const c = porCarrera.get(f.rideId) ?? { texto: f.texto, customerId: f.customerId, conductorId: f.conductorId, llegue: null, aBordo: null };
      const p = { lat: f.lat!, lng: f.lng! };
      if (f.estado === 'DRIVER_ARRIVED') c.llegue = p;
      else c.aBordo = p;
      porCarrera.set(f.rideId, c);
    }
    const recogidas: Recogida[] = [];
    for (const c of porCarrera.values()) {
      const punto = puntoDeLaRecogida(c.llegue, c.aBordo);
      if (punto && cercaDelMunicipio(punto, 0.5)) recogidas.push({ clave: claveDeDireccion(c.texto).clave, customerId: c.customerId, punto, conductorId: c.conductorId });
    }
    this.recogidas = recogidas;
    this.leidasEn = Date.now();
  }
}
