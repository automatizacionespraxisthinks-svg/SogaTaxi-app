import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { AJUSTES_DESPACHO_DE_FABRICA } from '@tax/shared';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { CENTRO } from './coordenadas';

/**
 * Casco urbano y veredas (03/12/2026), de extremo a extremo.
 *
 *  - toda carrera queda en uno de los dos, y en uno solo: con ubicación
 *    compartida, con la vereda escrita por su nombre y sin ubicar;
 *  - a cada una se le busca taxi con las rondas de su lado;
 *  - lo que cae fuera de Sogamoso se sigue rechazando;
 *  - en los informes, las de vereda cuentan como vereda aunque no tengan
 *    zona dibujada.
 *
 * Con la API corriendo y las veredas cargadas (`datos/carga-veredas.sql`):
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-rural.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
/** Duitama, plaza de los Libertadores: otro municipio. */
const DUITAMA = { lat: 5.8245, lng: -73.0341 };

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let apiKey = '';
let fallos = 0;

function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 400));
  }
}

async function call(path: string, o: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'x-api-key': apiKey };
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    json = { raw: t };
  }
  return { status: r.status, body: json };
}

interface Ronda {
  wave: number;
  radiusKm: number | null;
}

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  const apiKeyId = uuidv7();
  await pool.query(`insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-rural', $2, $3, $4)`, [
    apiKeyId,
    prefix,
    await hashSecret(secret),
    JSON.stringify(['rides:read', 'rides:write']),
  ]);
  apiKey = `tax_${prefix}_${secret}`;

  // La vereda de la prueba sale del mismo archivo que se carga en producción.
  const veredas = JSON.parse(readFileSync('datos/veredas-sogamoso.geojson', 'utf8')) as {
    features: { geometry: { coordinates: [number, number] }; properties: { nombre: string } }[];
  };
  const morca = veredas.features.find((f) => f.properties.nombre === 'Vereda Morcá')!;
  const EN_MORCA = { lat: morca.geometry.coordinates[1], lng: morca.geometry.coordinates[0] };

  const { rows: ajustes } = await pool.query<{ rondas: Ronda[]; rondas_rurales: Ronda[] | null }>(
    'select rondas, rondas_rurales from dispatch_settings limit 1',
  );
  const primera = (rondas: Ronda[]) => [...rondas].sort((a, b) => a.wave - b.wave)[0]!.radiusKm;
  const rangoUrbano = primera(ajustes[0]?.rondas ?? AJUSTES_DESPACHO_DE_FABRICA.rondas);
  const rangoRural = primera(ajustes[0]?.rondas_rurales ?? AJUSTES_DESPACHO_DE_FABRICA.rondasRurales);

  const carreras: string[] = [];
  let n = 0;
  const pedir = async (pickup: Record<string, unknown>) => {
    n += 1;
    const r = await call('/v1/rides', {
      body: { customerPhone: `+57300111${String(9900 + n)}`, customerName: `Prueba Rural ${n}`, pickup },
    });
    if (r.status === 201) carreras.push(r.body.id as string);
    return r;
  };
  const ambitoDe = async (id: string) =>
    (await pool.query<{ ambito: string; zone_id: string | null }>('select ambito, zone_id from rides where id = $1', [id])).rows[0]!;
  /** El rango con que salió la primera ronda. */
  const rangoDe = async (id: string): Promise<number | null> => {
    for (let i = 0; i < 40; i++) {
      const d = (await call(`/v1/rides/${id}`)).body as { waveLog?: Ronda[] };
      const una = d.waveLog?.find((w) => w.wave === 1);
      if (una) return una.radiusKm;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  };

  try {
    assert(rangoRural !== rangoUrbano, `las veredas tienen su propio rango (${rangoRural} km) distinto del casco (${rangoUrbano} km)`);

    console.log('\n1. Ubicación compartida en el casco urbano');
    const urbana = await pedir({ text: 'Carrera 11 # 15-20', point: CENTRO });
    assert(urbana.status === 201, `se crea (HTTP ${urbana.status})`, urbana.body);
    assert((await ambitoDe(urbana.body.id as string)).ambito === 'urbano', 'queda como casco urbano');
    assert((await rangoDe(urbana.body.id as string)) === rangoUrbano, `se le busca taxi con la ronda del casco (${rangoUrbano} km)`);

    console.log('\n2. Ubicación compartida en una vereda, sin zona dibujada');
    const rural = await pedir({ text: 'Finca El Recuerdo', point: EN_MORCA });
    assert(rural.status === 201, `se crea (HTTP ${rural.status})`, rural.body);
    const filaRural = await ambitoDe(rural.body.id as string);
    assert(filaRural.ambito === 'rural', 'queda como vereda', filaRural);
    assert((await rangoDe(rural.body.id as string)) === rangoRural, `se le busca taxi con la ronda de las veredas (${rangoRural} km)`);

    console.log('\n3. La vereda escrita por su nombre');
    const escrita = await pedir({ text: 'Vereda Morcá, frente a la escuela' });
    assert(escrita.status === 201, `se crea (HTTP ${escrita.status})`, escrita.body);
    assert(escrita.body.pickupSource === 'catalogo', `se ubica sola por el catálogo (${String(escrita.body.pickupSource)})`, escrita.body.pickupSource);
    assert(
      Math.abs((escrita.body.pickupLat as number) - EN_MORCA.lat) < 0.001 && Math.abs((escrita.body.pickupLng as number) - EN_MORCA.lng) < 0.001,
      'en el punto de la vereda, no en el centro',
      [escrita.body.pickupLat, escrita.body.pickupLng],
    );
    assert((await ambitoDe(escrita.body.id as string)).ambito === 'rural', 'queda como vereda');
    assert((await rangoDe(escrita.body.id as string)) === rangoRural, 'y se despacha con la ronda de las veredas');

    // Decisión del 03/12/2026: una vereda que no se encuentra no sale desde la
    // plaza (antes se creaba «sin ubicar» y se le ofrecía a media flota): se
    // pide la ubicación. Una dirección urbana sin ubicar sí sale, como siempre.
    console.log('\n4. Una vereda que no está en el catálogo: se pide la ubicación');
    const sinUbicar = await pedir({ text: 'Vereda Inventada de la Prueba, finca La Esperanza' });
    assert(
      sinUbicar.status >= 400 && sinUbicar.body.code === 'MISSING_LOCATION',
      `no se crea: pide la ubicación (${String(sinUbicar.body.code)}, HTTP ${sinUbicar.status})`,
      sinUbicar.body,
    );
    const conUbicacion = await pedir({ text: 'Vereda Inventada de la Prueba, finca La Esperanza', point: EN_MORCA });
    assert(conUbicacion.status === 201, `con la ubicación compartida sí se crea (HTTP ${conUbicacion.status})`, conUbicacion.body);
    assert((await ambitoDe(conUbicacion.body.id as string)).ambito === 'rural', 'y queda como vereda');
    const urbanaSinUbicar = await pedir({ text: 'Calle Inventada 999 de la Prueba' });
    assert(
      urbanaSinUbicar.status === 201 && urbanaSinUbicar.body.pickupSource === 'sin_ubicar',
      `una dirección urbana sin ubicar sí se crea, como antes (HTTP ${urbanaSinUbicar.status})`,
      urbanaSinUbicar.body,
    );

    console.log('\n5. Corregir la dirección la cambia de lado');
    const corregida = await call(`/v1/rides/${rural.body.id as string}/address`, {
      method: 'PATCH',
      body: { pickup: { text: 'Carrera 11 # 15-20', point: CENTRO } },
    });
    assert(corregida.status < 400, `se corrige al centro (HTTP ${corregida.status})`, corregida.body);
    assert((await ambitoDe(rural.body.id as string)).ambito === 'urbano', 'la de la vereda pasa a casco urbano');

    console.log('\n6. Fuera de Sogamoso se sigue rechazando');
    const fuera = await pedir({ text: 'Plaza de los Libertadores', point: DUITAMA });
    assert(fuera.status >= 400 && fuera.body.code === 'OUT_OF_COVERAGE', `Duitama: ${String(fuera.body.code)} (HTTP ${fuera.status})`, fuera.body);

    console.log('\n6b. En Nobsa, Nazareth y Firavitoba sí se recoge (pieza 6)');
    for (const [pueblo, point] of [
      ['Nobsa', { lat: 5.7697, lng: -72.9401 }],
      ['Nazareth', { lat: 5.7682, lng: -72.8965 }],
      ['Firavitoba', { lat: 5.6689, lng: -72.9936 }],
    ] as const) {
      const r = await pedir({ text: `Parque principal, ${pueblo}`, point });
      assert(r.status === 201, `${pueblo}: la carrera se crea (HTTP ${r.status} ${String(r.body.code ?? '')})`, r.body);
      if (r.status === 201) {
        assert(r.body.pickupLat === point.lat && r.body.pickupLng === point.lng, `${pueblo}: con el punto del cliente`);
        assert((await ambitoDe(r.body.id as string)).ambito === 'rural', `${pueblo}: se despacha con el rango de fuera del casco`);
      }
    }
    // Escrita y sin punto: la «calle 5 # 3-20» de Nobsa no puede acabar en la de Sogamoso.
    const deNobsa = await pedir({ text: 'Calle 5 # 3-20, Nobsa' });
    const enSogamoso = deNobsa.status === 201 && typeof deNobsa.body.pickupLat === 'number' && (deNobsa.body.pickupLat as number) < 5.744 && deNobsa.body.pickupSource !== 'sin_ubicar';
    assert(!enSogamoso, `una dirección escrita de Nobsa no se ubica en Sogamoso (HTTP ${deNobsa.status}, ${String(deNobsa.body.pickupSource ?? deNobsa.body.code)})`, deNobsa.body);
    const tibasosa = await pedir({ text: 'Parque principal', point: { lat: 5.7472, lng: -72.9997 } });
    assert(tibasosa.status >= 400 && tibasosa.body.code === 'OUT_OF_COVERAGE', `Tibasosa se sigue rechazando: ${String(tibasosa.body.code)} (HTTP ${tibasosa.status})`);
    assert(/Nobsa, Nazareth y Firavitoba/.test(String(tibasosa.body.detail ?? tibasosa.body.message ?? JSON.stringify(tibasosa.body))), 'y el mensaje dice dónde sí se recoge', tibasosa.body);

    console.log('\n7. Ninguna carrera de la prueba quedó sin lado');
    const { rows: lados } = await pool.query<{ ambito: string; n: number }>(
      'select ambito, count(*)::int n from rides where id = any($1::uuid[]) group by 1',
      [carreras],
    );
    assert(lados.every((l) => l.ambito === 'urbano' || l.ambito === 'rural'), 'todas son casco urbano o vereda', lados);
    const { rows: nulos } = await pool.query<{ n: number }>(`select count(*)::int n from rides where ambito not in ('urbano', 'rural')`);
    assert(nulos[0]!.n === 0, 'y en toda la base no hay ninguna con otro valor');

    console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  } finally {
    for (const id of carreras) await call(`/v1/rides/${id}/cancel`, { body: { reason: 'Fin de la prueba' } });
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
  process.exit(fallos === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exit(1);
});
