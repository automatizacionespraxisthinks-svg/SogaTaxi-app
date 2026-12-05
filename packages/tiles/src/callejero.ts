/**
 * El callejero de Sogamoso (05/12/2026): las vías con nombre de
 * OpenStreetMap, con su trazado, para que la API ubique esquinas y placas
 * sin preguntarle a Google.
 *
 * Baja de Overpass las vías con nombre (o usa la descarga guardada en
 * `.cache/dir-vias.json`; `--bajar` la renueva) y escribe
 * `apps/api/datos/callejero-sogamoso.json`.
 * Guarda los nombres tal cual: quien los lee es el lector de direcciones de
 * la API, así que mejorar el lector mejora el callejero sin volver a
 * generarlo.
 *
 * Uso: pnpm --filter @tax/tiles build:callejero [-- --bajar]
 */
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAP_BBOX, query } from './overpass';

const aqui = dirname(fileURLToPath(import.meta.url));
const ORIGEN = resolve(aqui, '../.cache/dir-vias.json');
const LUGARES = resolve(aqui, '../.cache/dir-lugares.json');
const DESTINO = resolve(aqui, '../../../apps/api/datos/callejero-sogamoso.json');

interface Elemento {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: Array<{ lat: number; lon: number }>;
}

/** Seis decimales: once centímetros. Dos vías que comparten un nodo siguen teniendo el mismo punto. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

const existe = await access(ORIGEN).then(() => true, () => false);
if (!existe || process.argv.includes('--bajar')) {
  const b = `(${MAP_BBOX.minLat},${MAP_BBOX.minLng},${MAP_BBOX.maxLat},${MAP_BBOX.maxLng})`;
  console.log('Bajando las vías con nombre de Overpass…');
  const respuesta = await query(
    `[out:json][timeout:180];(way["highway"]["name"]${b};way["highway"]["alt_name"]${b};way["highway"]["official_name"]${b};way["highway"]["old_name"]${b};);out tags geom;`,
    console.log,
  );
  await mkdir(dirname(ORIGEN), { recursive: true });
  await writeFile(ORIGEN, JSON.stringify(respuesta));
}
const crudo = JSON.parse(await readFile(ORIGEN, 'utf8')) as { osm3s?: { timestamp_osm_base?: string }; elements: Elemento[] };

const vias: Array<{ id: number; nombre: string; alternos?: string[]; g: Array<[number, number]> }> = [];
for (const e of crudo.elements) {
  if (e.type !== 'way' || !e.geometry?.length || !e.tags) continue;
  const nombre = e.tags.name?.trim();
  // Los otros nombres pesan menos: en OSM a veces contradicen al principal.
  const alternos = [e.tags.alt_name, e.tags.official_name, e.tags.old_name]
    .flatMap((v) => (v ? v.split(';') : []))
    .map((v) => v.trim())
    .filter((v) => v && v !== nombre);
  if (!nombre && !alternos.length) continue;
  vias.push({
    id: e.id,
    nombre: nombre ?? '',
    ...(alternos.length ? { alternos } : {}),
    g: e.geometry.map((p) => [r6(p.lat), r6(p.lon)] as [number, number]),
  });
}

/*
 * Los barrios, sectores y veredas con nombre (05/12/2026): la API los usa
 * solo como pista para escoger entre dos sitios posibles. Sin pueblos ni
 * ciudades: «Sogamoso» o «Nobsa» en el texto no dicen en qué cuadra queda.
 */
const bajarLugares = !(await access(LUGARES).then(() => true, () => false)) || process.argv.includes('--bajar');
if (bajarLugares) {
  const b = `(${MAP_BBOX.minLat},${MAP_BBOX.minLng},${MAP_BBOX.maxLat},${MAP_BBOX.maxLng})`;
  console.log('Bajando los barrios y sectores de Overpass…');
  const respuesta = await query(
    `[out:json][timeout:180];(nwr["place"~"^(suburb|neighbourhood|quarter|hamlet|locality|village|isolated_dwelling|town|city)$"]${b};nwr["landuse"="residential"]["name"]${b};);out tags center;`,
    console.log,
  );
  await writeFile(LUGARES, JSON.stringify(respuesta));
}
const crudosLugares = JSON.parse(await readFile(LUGARES, 'utf8')) as {
  elements: Array<{ lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }>;
};
const lugares = crudosLugares.elements
  .filter((e) => e.tags?.name && !['town', 'city'].includes(e.tags.place ?? ''))
  .map((e) => ({ nombre: e.tags!.name!, lat: r6(e.center?.lat ?? e.lat ?? NaN), lng: r6(e.center?.lon ?? e.lon ?? NaN) }))
  .filter((l) => Number.isFinite(l.lat) && Number.isFinite(l.lng));

const salida = {
  fuente: 'OpenStreetMap (© colaboradores de OpenStreetMap, ODbL)',
  datosDe: crudo.osm3s?.timestamp_osm_base ?? null,
  vias,
  lugares,
};
await mkdir(dirname(DESTINO), { recursive: true });
await writeFile(DESTINO, JSON.stringify(salida));
console.log(`Callejero: ${vias.length} tramos con nombre y ${lugares.length} barrios o sectores → ${DESTINO}`);
