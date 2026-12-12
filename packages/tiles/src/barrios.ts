import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Los barrios de Sogamoso con su límite, para la API (11/12/2026).
 *
 * Sale del trazado hecho sobre el plano oficial de barrios del POT (Acuerdo
 * 029 de 2016, plano FR-18-U). Cada barrio trae el área de la tabla oficial y
 * la del trazado. Un límite es confiable si las dos áreas coinciden (menos de
 * 4 % de diferencia) o si se revisó a la vista contra el plano (`revisado`):
 * en barrios pequeños, o con zonas verdes al borde, el área de la tabla no
 * coincide aunque el trazo siga las líneas del plano. Con un límite no
 * confiable la API no rechaza ni rebaja nada; solo lo usa para decir en qué
 * barrio cae un punto.
 *
 *   pnpm --filter @tax/tiles build:barrios <zonas-2016-borrador.json>
 */

interface Trazado {
  n: number;
  nombre: string;
  ha_oficial: number;
  ha_trazada: number;
  estado: 'ok' | 'aprox' | 'mal';
  /** Fecha y resultado de la revisión a la vista contra el plano. */
  revisado?: string;
  poligono: [number, number][];
}

/**
 * Otros nombres con que la gente llama a un barrio, o sectores que quedan
 * dentro de él. La pertenencia sale de la lista oficial de Juntas de Acción
 * Comunal de Sogamoso (datos.gov.co, tp3u-4e9m, actualizada el 21/11/2025);
 * las formas cortas («Santa Ana», «Libertador»), de cómo lo escriben los
 * clientes en los pedidos.
 */
const OTROS_NOMBRES: Record<string, string[]> = {
  'La Villita': ['Manantial', 'El Manantial', 'El Espino', 'Valle de Chacón'],
  Chapinero: ['Pinares de San Luis', 'Nuevo Horizonte'],
  'Alvaro González Santana': ['Ciudad Verde', 'Alvaro González'],
  Sucre: ['Las Marías'],
  Universitario: ['El Bosque', 'Manitas', 'La Universitaria', 'Estudiantil'],
  'Jorge Eliécer Gaitán': ['Villa del Lago', 'Gaitán', 'El Gaitán', 'Jorge Eliécer', 'Morada del Sol', 'Nuevo Horizonte'],
  'La Pradera': ['El Refugio'],
  'Valdés Tavera': ['Villa Clara', 'Los Comuneros', 'Valdez Tavera'],
  'Santa Helena': ['Santa Elena', 'Las Mercedes'],
  Sugamuxi: ['La Sierra'],
  'Santa Bárbara': ['Rincón del Cacique', 'Los Pulido'],
  'Los Libertadores': ['Libertador', 'El Libertador', 'Libertadores', 'Urbanización Real'],
  'Santa Ana Mochacá': ['Santa Ana', 'Mochacá'],
  // Otras maneras de escribir el mismo nombre.
  'Santa Martha': ['Santa Marta'],
  'El Cortez': ['El Cortés', 'Cortés'],
  'Luna Park': ['Lunapark'],
  'Angel Mar': ['Angelmar'],
  'Álamos del Sur': ['Álamos', 'Los Álamos', 'Álamos Sur'],
  'Veinte de Julio': ['20 de Julio'],
  'Siete de Agosto': ['7 de Agosto'],
  'Monquirá': ['Monquira'],
};

/**
 * Urbanizaciones y sectores, con el punto donde los rotula el plano de
 * barrios anterior (POT de 2005, `limites-y-rotulos-plano-oficial.json`). Cada
 * uno se asigna al barrio de 2016 que contiene ese punto, y además a los
 * vecinos que queden a menos de 60 m: el rótulo no dice hasta dónde llega la
 * urbanización, y de un barrio de más nadie sale perjudicado. Los que caen
 * fuera de los 70 barrios (Los Sauces, José Antonio Galán, Las Acacias, Los
 * Pinos, Bosques de Venecia) quedan por fuera del perímetro urbano en el plano
 * de 2016, que no les dibuja límite. Tres tienen junta comunal propia. Se
 * guardan como un círculo de 500 m alrededor de su rótulo (`aproximado`):
 * basta para notar un punto que cae a un kilómetro, que es el error que se
 * busca; no para decir en qué barrio cae un punto.
 */
const RADIO_DEL_SECTOR_M = 500;
const OTROS_DEL_SECTOR: Record<string, string[]> = { 'Bosques de Venecia': ['Bosque de Venecia'] };
function circulo(lat: number, lng: number, radioM: number): [number, number][] {
  const k = Math.cos((lat * Math.PI) / 180);
  return Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * 2 * Math.PI;
    return [Number((lat + (Math.sin(a) * radioM) / 111_320).toFixed(6)), Number((lng + (Math.cos(a) * radioM) / (111_320 * k)).toFixed(6))] as [number, number];
  });
}
const SECTORES: Array<[string, number, number]> = [
  ['Libia del Carmen', 5.755137, -72.901444],
  ['La Floresta', 5.747888, -72.916862],
  ['Getsemaní', 5.745854, -72.913023],
  ['Juan Lorenzo Alcantuz', 5.74664, -72.917304],
  ['Las Marías', 5.74518, -72.915337],
  ['Los Sauces', 5.747464, -72.923084],
  ['José Antonio Galán', 5.742333, -72.922976],
  ['Las Acacias', 5.739986, -72.92515],
  ['El Oasis', 5.730244, -72.916187],
  ['El Progreso', 5.729956, -72.916289],
  ['Asodea', 5.733007, -72.928575],
  ['Iraka', 5.725442, -72.92736],
  ['La Unión', 5.726353, -72.937738],
  ['Lombardía', 5.719964, -72.939637],
  ['Rincón del Cacique', 5.711079, -72.922584],
  ['El Arco del Sol', 5.708732, -72.921237],
  ['Prados de Guatichá', 5.704424, -72.921678],
  ['El Cortijo', 5.704186, -72.923563],
  ['Los Cisnes', 5.709992, -72.937611],
  ['Santa Bárbara Alta', 5.706337, -72.931165],
  ['Cataluña', 5.706093, -72.932807],
  ['Cañaveral', 5.707432, -72.936446],
  ['El Bosque', 5.708343, -72.939014],
  ['Campestre', 5.707222, -72.936693],
  ['Los Alcaravanes', 5.705749, -72.934684],
  ['Los Pinos', 5.702966, -72.929998],
  ['Villa Betel', 5.710578, -72.944965],
  ['Villa Universitaria', 5.706833, -72.939034],
  ['Enrique Camargo', 5.704693, -72.93472],
  ['El Rocío', 5.705661, -72.939618],
  ['Versalles', 5.704699, -72.942094],
  ['Alcalá', 5.704204, -72.938997],
  ['Luis Carlos Galán', 5.70584, -72.945665],
  ['Villa Margarita', 5.703574, -72.940916],
  ['La Quinta', 5.703249, -72.943659],
  ['Manitas', 5.702783, -72.943499],
  ['Bosques de Venecia', 5.693547, -72.946028],
];
const VECINO_A_M = 60;

function dentro(lat: number, lng: number, poligono: [number, number][]): boolean {
  let adentro = false;
  for (let i = 0, j = poligono.length - 1; i < poligono.length; j = i++) {
    const [ay, ax] = poligono[i]!;
    const [by, bx] = poligono[j]!;
    if (ay > lat !== by > lat && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) adentro = !adentro;
  }
  return adentro;
}
function metrosAlBorde(lat: number, lng: number, poligono: [number, number][]): number {
  const k = Math.cos((lat * Math.PI) / 180);
  let menor = Infinity;
  for (let i = 0; i < poligono.length; i++) {
    const [ay0, ax0] = poligono[i]!;
    const [by0, bx0] = poligono[(i + 1) % poligono.length]!;
    const ax = (ax0 - lng) * k, ay = ay0 - lat, dx = (bx0 - lng) * k - ax, dy = by0 - lat - ay;
    const largo = dx * dx + dy * dy;
    const t = largo === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / largo));
    menor = Math.min(menor, Math.hypot(ax + t * dx, ay + t * dy) * 111_320);
  }
  return menor;
}

const origen = process.argv[2];
if (!origen) {
  console.error('Falta el archivo del trazado: build:barrios <zonas-2016-borrador.json>');
  process.exit(1);
}
const DESTINO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'apps', 'api', 'datos', 'barrios-sogamoso.json');

const trazados = JSON.parse(readFileSync(origen, 'utf8')) as Trazado[];
const sinBarrio = Object.keys(OTROS_NOMBRES).filter((n) => !trazados.some((t) => t.nombre === n));
if (sinBarrio.length) {
  console.error(`Otros nombres para barrios que no están en el trazado: ${sinBarrio.join(', ')}`);
  process.exit(1);
}
const conLimite = trazados.filter((t) => Array.isArray(t.poligono) && t.poligono.length >= 3);
const sectoresDe = new Map<string, string[]>();
const sinUbicar: Array<[string, number, number]> = [];
for (const [sector, lat, lng] of SECTORES) {
  const suyo = conLimite.find((t) => dentro(lat, lng, t.poligono));
  if (!suyo) {
    sinUbicar.push([sector, lat, lng]);
    continue;
  }
  const vecinos = conLimite.filter((t) => t !== suyo && metrosAlBorde(lat, lng, t.poligono) <= VECINO_A_M);
  for (const t of [suyo, ...vecinos]) sectoresDe.set(t.nombre, [...(sectoresDe.get(t.nombre) ?? []), sector]);
}
const barrios = conLimite
  .map((t) => ({
    nombre: t.nombre,
    confiable: t.estado === 'ok' || Boolean(t.revisado),
    otros: [...new Set([...(OTROS_NOMBRES[t.nombre] ?? []), ...(sectoresDe.get(t.nombre) ?? [])])],
    poligono: t.poligono.map(([lat, lng]) => [Number(lat.toFixed(6)), Number(lng.toFixed(6))]),
  }))
  .concat(sinUbicar.map(([nombre, lat, lng]) => ({ nombre, confiable: true, aproximado: true, otros: OTROS_DEL_SECTOR[nombre] ?? [], poligono: circulo(lat, lng, RADIO_DEL_SECTOR_M) })) as never);

writeFileSync(
  DESTINO,
  JSON.stringify({
    fuente: 'Plano oficial de barrios, POT de Sogamoso (Acuerdo 029 de 2016, FR-18-U)',
    generado: new Date().toISOString().slice(0, 10),
    total: barrios.length,
    deElPlano: conLimite.length,
    barrios,
  }),
);
console.log(`Sectores fuera de los 70, como círculo de ${RADIO_DEL_SECTOR_M} m: ${sinUbicar.map((s) => s[0]).join(', ')}`);
console.log(`Barrios: ${barrios.length} (${barrios.filter((b) => b.confiable).length} con el límite confiable) → ${DESTINO}`);
