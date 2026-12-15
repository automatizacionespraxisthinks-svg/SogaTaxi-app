import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * Las direcciones de Sogamoso según el DANE (11/12/2026).
 *
 * El DANE publica el «Nivel Geográfico Direcciones» del Marco Geoestadístico
 * Nacional: cada dirección del país hasta la placa, con su punto. Es la
 * fuente oficial con que la API ubica una dirección escrita (ver
 * `apps/api/src/modules/pricing/direcciones-dane.ts`).
 *
 * El archivo del país pesa 313 MB comprimido y trae una dirección por línea.
 * Aquí se leen por la entrada estándar, se dejan las del municipio y se
 * guardan agrupadas por vía, en el formato corto que carga la API:
 *
 *   unzip -p MGN2025_URB_DIRECCION_GeoJSON.zip | pnpm --filter @tax/tiles build:dane
 *
 * Se descarga de https://geoportal.dane.gov.co (Descarga y metadatos → Datos
 * geoestadísticos → Marco de Direcciones), en formato GeoJSON: el Geopackage
 * del servidor llegaba vacío el 10/12/2026. Sale versión nueva una vez al año.
 *
 * No trae ningún dato de personas: solo la nomenclatura y el punto.
 */

/** Sogamoso en la codificación Divipola. */
const MUNICIPIO = process.env.DANE_MUNICIPIO ?? '15759';
const SALIDA = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'apps', 'api', 'datos', 'direcciones-dane-sogamoso.json');

/**
 * Los municipios cercanos (15/12/2026): Nobsa, Firavitoba, Tibasosa,
 * Corrales, Monguí, Tópaga, Gámeza, Iza y Duitama. Van en otro archivo, por
 * municipio, porque la misma «calle 5 # 3-20» existe en todos.
 */
const VECINOS = new Set(['15491', '15272', '15806', '15215', '15466', '15820', '15296', '15362', '15238']);
const SALIDA_VECINOS = join(dirname(SALIDA), 'direcciones-dane-vecinos.json');

/** Una dirección: [cruce, letra, bis, cuadrante del cruce, placa, lat, lng]. */
type Fila = [number, string, 0 | 1, string, number, number, number];

interface Propiedades {
  lati_placa: number;
  long_placa: number;
  vipal_tipo: string;
  num_vipal: string;
  letr_vipal: string;
  bis_vipal: string;
  letr_bisvp: string;
  cudr_vipal: string;
  num_vigen: string;
  letr_vigen: string;
  bis_vigen: string;
  letr_bisvg: string;
  num_placa: string;
  cudr_vigen: string;
}

const soloDigitos = (v: string | null) => v !== null && /^\d+$/.test(v);
const redondear = (n: number) => Math.round(n * 1e6) / 1e6;

const FUENTE = 'DANE · Marco Geoestadístico Nacional · Nivel Geográfico Direcciones';
const VERSION = process.env.DANE_VERSION ?? 'MGN 2025';
const enOrden = (vias: Map<string, Fila[]>): Record<string, Fila[]> =>
  Object.fromEntries(
    [...vias.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'es', { numeric: true }))
      .map(([clave, filas]) => [clave, filas.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[4] - b[4])]),
  );

async function main(): Promise<void> {
  const vias = new Map<string, Fila[]>();
  const deLosVecinos = new Map<string, Map<string, Fila[]>>();
  let leidas = 0;
  let total = 0;
  let omitidas = 0;

  for await (const linea of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    leidas += 1;
    const codigo = /"mpio_cdpmp": "(\d{5})"/.exec(linea)?.[1];
    if (codigo !== MUNICIPIO && !VECINOS.has(codigo ?? '')) continue;
    const p = (JSON.parse(linea.trim().replace(/,$/, '')) as { properties: Propiedades }).properties;
    /*
     * Fuera lo que la API no sabría leer: una vía sin número, una placa que
     * no es un número, o un «bis» con letra propia (4 en todo Sogamoso).
     */
    if (!soloDigitos(p.num_vipal) || !soloDigitos(p.num_vigen) || !soloDigitos(p.num_placa) || p.letr_bisvp || p.letr_bisvg) {
      omitidas += 1;
      continue;
    }
    const clave = `${p.vipal_tipo} ${Number(p.num_vipal)}${p.letr_vipal ?? ''}${p.bis_vipal ? ' BIS' : ''}${p.cudr_vipal ? ` ${p.cudr_vipal}` : ''}`;
    const fila: Fila = [Number(p.num_vigen), p.letr_vigen ?? '', p.bis_vigen ? 1 : 0, p.cudr_vigen ?? '', Number(p.num_placa), redondear(p.lati_placa), redondear(p.long_placa)];
    if (codigo !== MUNICIPIO) {
      const suyas = deLosVecinos.get(codigo!) ?? new Map<string, Fila[]>();
      deLosVecinos.set(codigo!, suyas.set(clave, [...(suyas.get(clave) ?? []), fila]));
      continue;
    }
    vias.set(clave, [...(vias.get(clave) ?? []), fila]);
    total += 1;
  }

  if (deLosVecinos.size > 0) {
    const municipios = Object.fromEntries([...deLosVecinos.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([codigo, suyas]) => [codigo, enOrden(suyas)]));
    writeFileSync(SALIDA_VECINOS, JSON.stringify({ fuente: FUENTE, version: VERSION, generado: new Date().toISOString().slice(0, 10), municipios }));
    console.log(`${deLosVecinos.size} municipios cercanos → ${SALIDA_VECINOS}`);
  }

  if (total === 0) {
    console.error(`No llegó ninguna dirección del municipio ${MUNICIPIO} (${leidas} líneas leídas). ¿Se pasó el GeoJSON por la entrada estándar?`);
    process.exitCode = 1;
    return;
  }

  writeFileSync(
    SALIDA,
    JSON.stringify({
      fuente: FUENTE,
      version: VERSION,
      municipio: MUNICIPIO,
      generado: new Date().toISOString().slice(0, 10),
      total,
      vias: enOrden(vias),
    }),
  );
  console.log(`${total} direcciones en ${vias.size} vías (${omitidas} omitidas) → ${SALIDA}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
