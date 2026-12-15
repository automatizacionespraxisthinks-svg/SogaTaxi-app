import { z } from 'zod';

export const pointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type Point = z.infer<typeof pointSchema>;

export const ZONE_KINDS = ['urbano', 'rural', 'vereda', 'referencia'] as const;
export type ZoneKind = (typeof ZONE_KINDS)[number];

export interface Zone {
  id: string;
  name: string;
  kind: Exclude<ZoneKind, 'referencia'>;
  /** Polígono simplificado en coordenadas geográficas (GeoJSON-like). */
  polygon: Point[];
  /** Factor de tortuosidad usado para el ETA: distancia recta × factor (ADR-08). */
  tortuosity: number;
  /** El punto de partida de las carreras que no se pudieron ubicar. */
  esReferencia?: boolean;
}

export interface Place {
  id: string;
  name: string;
  kind: ZoneKind;
  zoneId: string;
  point: Point;
  aliases: string[];
  /** Veces que el catálogo resolvió una dirección con este lugar. */
  uses: number;
}

const EARTH_RADIUS_KM = 6371;

/** Distancia en línea recta (haversine). Turf.js hace lo mismo en la API. */
export function haversineKm(a: Point, b: Point): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/**
 * Círculo alrededor de un punto, como polígono GeoJSON (lng, lat) de `lados`
 * lados, en sentido contrario a las agujas del reloj (RFC 7946).
 *
 * Las zonas son círculos guardados como polígonos: así el despacho, el mapa y
 * la búsqueda de zona usan la misma geometría de siempre. La misma función
 * dibuja la vista previa en el panel y crea la zona en la API, de modo que lo
 * que se ve al crearla es exactamente lo que se guarda. Con 64 lados el borde
 * se aparta del círculo verdadero menos de un 0,2 %.
 */
export function poligonoCircular(lat: number, lng: number, radioKm: number, lados = 64) {
  // El radio medio de la Tierra de la IUGG; la migración 0014 se generó con él.
  const dLat = (radioKm / 6371.0088) * (180 / Math.PI);
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  const redondear = (n: number) => Math.round(n * 1e6) / 1e6;
  const anillo = Array.from({ length: lados }, (_, i): [number, number] => {
    const t = (2 * Math.PI * i) / lados;
    return [redondear(lng + dLng * Math.cos(t)), redondear(lat + dLat * Math.sin(t))];
  });
  anillo.push(anillo[0]!);
  return { type: 'Polygon' as const, coordinates: [anillo] };
}

/**
 * El centro y el radio de una zona, leídos de su propio polígono.
 *
 * Las zonas se dibujan como círculos con `poligonoCircular`, pero en la tabla
 * solo queda el polígono: el centro y el radio con los que se crearon no se
 * guardan en ninguna parte. Para poder moverlas o cambiarles el tamaño hay
 * que volver a sacar esos dos números de los vértices.
 *
 * Es exacto mientras el polígono venga de `poligonoCircular`, que es el único
 * camino por el que se crean. El radio sale del vértice más lejano, así que
 * no depende del orden en que estén.
 */
export function centroYRadioDe(poligono: Point[]): { center: Point; radiusKm: number } {
  if (poligono.length === 0) return { center: { lat: 0, lng: 0 }, radiusKm: 0 };

  const lats = poligono.map((p) => p.lat);
  const lngs = poligono.map((p) => p.lng);
  const center = {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
  };

  const radio = poligono.reduce((lejos, p) => Math.max(lejos, haversineKm(center, p)), 0);
  // Dos decimales: es la precisión que el panel deja escribir, y así el campo
  // no aparece con un 1,9999999 que nadie escribió.
  return { center, radiusKm: Math.round(radio * 100) / 100 };
}

/**
 * Si dos polígonos se tocan: algún vértice de uno cae dentro del otro. Con
 * zonas circulares de 64 lados basta para no dejar crear una zona encima de
 * otra, que haría ambiguo en cuál cae un punto.
 */
export function poligonosSeTocan(a: Point[], b: Point[]): boolean {
  return a.some((p) => pointInPolygon(p, b)) || b.some((p) => pointInPolygon(p, a));
}

/**
 * Si una zona queda puesta encima de otra: el centro de una cae dentro de la
 * otra.
 *
 * Desde el 26/11/2026 las zonas pueden ser barrios, y los barrios son
 * vecinos: dos círculos contiguos se pisan en el borde. Eso se admite —el
 * punto se clasifica en la zona cuyo centro le queda más cerca— y lo que se
 * sigue rechazando es una zona encima de otra, que sería la misma dos veces.
 */
export function zonasEncimadas(a: Point[], b: Point[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return pointInPolygon(centroYRadioDe(a).center, b) || pointInPolygon(centroYRadioDe(b).center, a);
}

/**
 * Hasta dónde una zona «adopta» un punto que no cae dentro de ninguna
 * (26/11/2026). Con las zonas por barrio quedan calles entre un barrio y el
 * siguiente, y las afueras: ese servicio se atiende igual y se anota en el
 * barrio o la vereda más cercana, con sus oleadas. Más lejos que esto ya no
 * es «al lado de»: es campo sin zona, y se despacha con las oleadas anchas.
 *
 * Un barrio adopta menos que una vereda, y no es capricho: sus oleadas son
 * cortas (3 km como mucho). Si un barrio adoptara un punto a 3 km de su
 * borde, ese servicio se buscaría con oleadas de ciudad donde ya no hay
 * taxis cerca, y no le llegaría a nadie.
 */
export const ZONA_CERCANA_MAX_KM = { urbano: 1, rural: 3 } as const;

/**
 * La zona de un punto: la que lo contiene (si dos vecinas se pisan, la del
 * centro más cercano) o, si no cae en ninguna, la más cercana midiendo hasta
 * su borde, si está al alcance de esa zona (`ZONA_CERCANA_MAX_KM`). Es la misma regla de `ZonesService.masCercana`
 * en la API; aquí vive para que el panel diga lo mismo antes de guardar.
 */
export function zonaMasCercana<T extends { polygon: Point[]; kind: string }>(
  point: Point,
  zonas: T[],
): { zona: T; dentro: boolean; aKm: number } | undefined {
  let mejor: { zona: T; dentro: boolean; aKm: number; alCentro: number } | undefined;
  for (const zona of zonas) {
    if (zona.polygon.length === 0) continue;
    const { center, radiusKm } = centroYRadioDe(zona.polygon);
    const alCentro = haversineKm(point, center);
    const dentro = pointInPolygon(point, zona.polygon);
    const aKm = dentro ? 0 : Math.max(0, alCentro - radiusKm);
    if (aKm > ZONA_CERCANA_MAX_KM[zona.kind === 'rural' ? 'rural' : 'urbano']) continue;
    const gana =
      !mejor ||
      (dentro && !mejor.dentro) ||
      (dentro === mejor.dentro && (dentro ? alCentro < mejor.alCentro : aKm < mejor.aKm));
    if (gana) mejor = { zona, dentro, aKm, alCentro };
  }
  if (!mejor) return undefined;
  return { zona: mejor.zona, dentro: mejor.dentro, aKm: Math.round(mejor.aKm * 100) / 100 };
}

/**
 * Casco urbano o vereda (03/12/2026). Toda carrera es de uno de los dos, y de
 * uno solo: no hay «sin zona» para el despacho.
 */
export const AMBITOS = ['urbano', 'rural'] as const;
export type Ambito = (typeof AMBITOS)[number];

/**
 * A cuál de los dos pertenece un punto que ya se sabe que es del municipio.
 *
 * La regla, en orden, para que ningún punto quede por fuera ni en los dos:
 *
 *  1. Dentro de una zona de casco urbano → urbano. Aunque también lo pise el
 *     círculo de una vereda: el casco manda, porque ahí sí hay taxis cerca.
 *  2. Dentro de una vereda → rural.
 *  3. Pegado al casco (a `ZONA_CERCANA_MAX_KM.urbano` de su borde) → urbano:
 *     las calles que quedan entre un barrio y el siguiente.
 *  4. Todo lo demás → rural. El campo sin zona dibujada es vereda.
 *
 * Si es o no del municipio lo decide antes la cobertura
 * (`GeocodingService.cobertura`); lo de fuera nunca llega aquí.
 */
export function ambitoDelPunto(point: Point, zonas: { polygon: Point[]; kind: string }[]): Ambito {
  const urbanas = zonas.filter((z) => z.kind === 'urbano' && z.polygon.length > 0);
  if (urbanas.some((z) => pointInPolygon(point, z.polygon))) return 'urbano';
  if (zonas.some((z) => z.kind === 'rural' && z.polygon.length > 0 && pointInPolygon(point, z.polygon))) return 'rural';
  const pegado = urbanas.some((z) => {
    const { center, radiusKm } = centroYRadioDe(z.polygon);
    return haversineKm(point, center) - radiusKm <= ZONA_CERCANA_MAX_KM.urbano;
  });
  return pegado ? 'urbano' : 'rural';
}

/**
 * De una dirección que no se pudo ubicar en el mapa: si lo escrito habla de
 * campo (vereda, finca, kilómetro, vía a…) es rural; si no, casco urbano, que
 * es donde están casi todas las direcciones con nomenclatura.
 */
export function ambitoDelTexto(texto: string): Ambito {
  const t = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /\b(vereda|vda|finca|hacienda|parcela|parcelacion|kilometro|km|via a|via al|via hacia|sector rural|zona rural|corregimiento)\b/.test(t)
    ? 'rural'
    : 'urbano';
}

/** Punto en polígono (ray casting), equivalente al booleanPointInPolygon de Turf. */
export function pointInPolygon(point: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i];
    const pj = polygon[j];
    const intersects =
      pi.lat > point.lat !== pj.lat > point.lat &&
      point.lng < ((pj.lng - pi.lng) * (point.lat - pi.lat)) / (pj.lat - pi.lat) + pi.lng;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * ETA sin servidor de rutas (ADR-08): distancia recta × factor de tortuosidad
 * de la zona, a una velocidad media. Siempre se presenta como aproximado.
 */
export function estimateEtaMinutes(
  distanceKm: number,
  tortuosity: number,
  averageSpeedKmh = 26,
): number {
  return Math.max(1, Math.round(((distanceKm * tortuosity) / averageSpeedKmh) * 60));
}

/** Las veinte letras y cifras de los códigos de ubicación de Google (Open Location Code). */
const LETRAS_DEL_CODIGO = '23456789CFGHJMPQRVWX';
/** La plaza de Sogamoso: un código corto vale para el sitio más cercano a ella. */
const CERCA_DE: Point = { lat: 5.7148, lng: -72.9279 };
/** Un código que lleve más lejos que esto no es de por aquí. */
const CODIGO_MAS_LEJANO_KM = 30;

/**
 * El punto de un código de ubicación de Google (15/12/2026): «P3G2+MG,
 * Tibasosa» o completo, «67P7P3G2+MG». Google Maps lo da donde no hay
 * nomenclatura, y no es una pista: es el punto mismo, en una casilla de unos
 * 14 metros. Null si el texto no trae ninguno o queda lejos de Sogamoso.
 */
export function puntoDeCodigoPlus(texto: string): Point | null {
  const hallado = new RegExp(`(?<![A-Z0-9])([${LETRAS_DEL_CODIGO}]{4})?([${LETRAS_DEL_CODIGO}]{4})\\+([${LETRAS_DEL_CODIGO}]{2})(?![A-Z0-9])`).exec(texto.toUpperCase());
  if (!hallado) return null;
  const resto = hallado[2]! + hallado[3]!;
  // Lo que el código dice dentro de su grado: cada par de letras afina veinte veces.
  let lat = 0;
  let lng = 0;
  for (let i = 0, paso = 1 / 20; i < 6; i += 2, paso /= 20) {
    lat += LETRAS_DEL_CODIGO.indexOf(resto[i]!) * paso;
    lng += LETRAS_DEL_CODIGO.indexOf(resto[i + 1]!) * paso;
  }
  const media = 1 / 8000 / 2;
  const cerca = (dentroDelGrado: number, referencia: number) => {
    const base = Math.floor(referencia) + dentroDelGrado + media;
    return [base - 1, base, base + 1].reduce((a, b) => (Math.abs(b - referencia) < Math.abs(a - referencia) ? b : a));
  };
  const punto = { lat: cerca(lat, CERCA_DE.lat), lng: cerca(lng, CERCA_DE.lng) };
  return haversineKm(punto, CERCA_DE) <= CODIGO_MAS_LEJANO_KM ? punto : null;
}
