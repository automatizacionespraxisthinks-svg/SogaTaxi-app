import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { MapaDeTaxis, Point } from '@tax/shared';

/**
 * El mapa de taxis conectados de la aplicación del conductor (12/12/2026),
 * contra la API en marcha:
 *
 *  1. Sale cada taxi con turno abierto, en el estado de su carrera: libre,
 *     en camino, en el lugar y en carrera. El de pausa no sale.
 *  2. El propio va aparte («yo»), no en la lista.
 *  3. No dice quién es cada uno: ni código, ni nombre, ni placa.
 *  4. El rumbo sale de hacia dónde se movió.
 *  5. Un conductor de verdad no ve los de prueba.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-mapa-de-taxis.ts <clave-de-api> [--dejar]
 *
 * Con `--dejar` los taxis de prueba quedan en la calle para mirar el mapa en
 * la aplicación; se limpian corriendo la prueba otra vez sin él.
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const DEJAR = process.argv.includes('--dejar');
const PIN = 'SG4821';
const SOL: Point = { lat: 5.70819, lng: -72.92323 };
const cerca = (dLat: number, dLng: number): Point => ({ lat: SOL.lat + dLat, lng: SOL.lng + dLng });

const CODIGOS = ['9671', '9672', '9673', '9674', '9675', '9676', '9677'];

interface Conductor {
  codigo: string;
  placa: string;
  token: string;
}

let db: Pool;
let fallos = 0;
const carreras: string[] = [];
/** Las sesiones de la prueba: entrar otra vez para limpiar choca con el límite de intentos. */
const sesiones = new Map<string, string>();

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (cond) {
    console.log(`  ok ${msg}`);
    return;
  }
  fallos += 1;
  console.error(`  x ${msg}`);
  if (ctx !== undefined) console.error('    ', JSON.stringify(ctx).slice(0, 500));
}

async function llamar(ruta: string, o: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  else headers['x-api-key'] = API_KEY!;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const texto = await r.text();
  return { status: r.status, body: (texto ? JSON.parse(texto) : {}) as Record<string, unknown> };
}

async function preparar(codigo: string): Promise<Conductor> {
  const placa = `MAP${codigo.slice(-3)}`;
  const base = await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  const pinHash = base.rows[0]?.pin_hash;
  if (!pinHash) throw new Error('No existe el conductor 101: ¿falta sembrar la base?');
  await db.query(
    `insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) where eliminado_at is null do nothing`,
    [randomUUID(), placa],
  );
  await db.query(
    `insert into drivers (id, code, name, phone, pin_hash, es_prueba)
     values ($1, $2, $3, $4, $5, true)
     on conflict (code) do update
       set name = excluded.name, active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, motivo_suspension = null, en_emergencia = false, pin_hash = excluded.pin_hash`,
    [randomUUID(), codigo, `Mapa ${codigo}`, `+57318${codigo}111`, pinHash],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3
     on conflict do nothing`,
    [randomUUID(), placa, codigo],
  );
  const acceso = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba del mapa', install: `mapa-${codigo}` } });
  if (!acceso.body.token) throw new Error(`El conductor ${codigo} no pudo entrar (${acceso.status})`);
  sesiones.set(codigo, acceso.body.token as string);
  return { codigo, placa, token: acceso.body.token as string };
}

const ubicar = (c: Conductor, punto: Point) => llamar('/v1/driver/position', { token: c.token, body: { point: punto } });

async function alistar(c: Conductor, punto: Point): Promise<void> {
  await llamar('/v1/driver/shift/close', { token: c.token, body: {} });
  const abrir = await llamar('/v1/driver/shift/open', { token: c.token, body: { plate: c.placa } });
  if (abrir.status >= 400) throw new Error(`El conductor ${c.codigo} no pudo abrir turno (${abrir.status})`);
  await ubicar(c, punto);
}

/** Una carrera que acepta `c`: se pide junto a él y se espera su oferta. */
async function carreraDe(c: Conductor, punto: Point): Promise<string> {
  const r = await llamar('/v1/rides', {
    body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: 'Punto de la prueba del mapa', point: punto }, passengers: 1 },
  });
  const id = r.body.id as string;
  if (!id) throw new Error(`No se creó la carrera (${r.status})`);
  carreras.push(id);
  for (let i = 0; i < 40; i++) {
    const acepta = await llamar(`/v1/driver/rides/${id}/accept`, { method: 'POST', token: c.token });
    if (acepta.status < 400) return id;
    await new Promise((listo) => setTimeout(listo, 250));
  }
  throw new Error(`El conductor ${c.codigo} no pudo aceptar la carrera`);
}

async function limpiar(): Promise<void> {
  for (const id of carreras) await llamar(`/v1/rides/${id}/cancel`, { body: { reason: 'Limpieza de la prueba del mapa' } });
  const vivas = await db.query<{ id: string; code: string; status: string }>(
    `select r.id, d.code, r.status from rides r join drivers d on d.id = r.driver_id
      where d.code = any($1) and r.status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`,
    [CODIGOS],
  );
  const tokens = new Map<string, string>(sesiones);
  // Solo se entra con los que quedaron con turno o carrera: cada entrada cuenta para el límite.
  const abiertos = await db.query<{ code: string }>(
    `select distinct d.code from drivers d join driver_shifts s on s.driver_id = d.id and s.ended_at is null where d.code = any($1)`,
    [CODIGOS],
  );
  const pendientes = new Set([...abiertos.rows.map((r) => r.code), ...vivas.rows.map((v) => v.code)]);
  for (const codigo of pendientes) {
    if (tokens.has(codigo)) continue;
    const acceso = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba del mapa', install: `mapa-${codigo}` } });
    if (acceso.body.token) tokens.set(codigo, acceso.body.token as string);
  }
  for (const v of vivas.rows) {
    // Con el pasajero a bordo ya no se cancela: la termina el conductor.
    // El tiempo mínimo a bordo no deja terminarla recién empezada: se corre la hora de subida.
    if (v.status === 'IN_PROGRESS') await db.query(`update rides set started_at = now() - interval '1 hour' where id = $1`, [v.id]);
    if (v.status === 'IN_PROGRESS') await llamar(`/v1/driver/rides/${v.id}/finish`, { token: tokens.get(v.code), body: {} });
    else await llamar(`/v1/rides/${v.id}/cancel`, { body: { reason: 'Limpieza de la prueba del mapa' } });
  }
  for (const token of tokens.values()) await llamar('/v1/driver/shift/close', { token, body: {} });
  await db.query(`update drivers set active = false where code = any($1) and es_prueba`, [CODIGOS]);
}

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  try {
    console.log('\n0. Preparación: siete taxis de prueba alrededor de El Sol');
    await limpiar();
    const [yo, quieto, andando, enCamino, enLugar, enCurso, enPausa] = await Promise.all(CODIGOS.map(preparar));
    await alistar(yo!, SOL);
    await alistar(quieto!, cerca(0.004, -0.003));
    await alistar(andando!, cerca(-0.003, 0.002));
    await alistar(enPausa!, cerca(0.001, 0.004));
    // Los que van a tener carrera: cada uno solo en su sitio, lejos del resto
    // de los libres, para que la oferta le llegue a él.
    await alistar(enCamino!, cerca(-0.006, -0.006));
    await llamar('/v1/driver/shift/pause', { token: enPausa!.token, body: {} });
    for (const otro of [yo!, quieto!, andando!]) await llamar('/v1/driver/shift/pause', { token: otro.token, body: {} });
    await carreraDe(enCamino!, cerca(-0.0062, -0.0061));
    await alistar(enLugar!, cerca(0.006, 0.005));
    const deLugar = await carreraDe(enLugar!, cerca(0.0061, 0.0052));
    await llamar(`/v1/driver/rides/${deLugar}/arrived`, { token: enLugar!.token, body: {} });
    await alistar(enCurso!, cerca(-0.001, -0.007));
    const deCurso = await carreraDe(enCurso!, cerca(-0.0012, -0.0071));
    await llamar(`/v1/driver/rides/${deCurso}/arrived`, { token: enCurso!.token, body: {} });
    await llamar(`/v1/driver/rides/${deCurso}/board`, { token: enCurso!.token, body: {} });
    for (const otro of [yo!, quieto!, andando!]) await llamar('/v1/driver/shift/resume', { token: otro.token, body: {} });
    // `andando` sube hacia el norte: su rumbo debe ser 0. Los dos puntos van
    // seguidos: con más de un minuto entre ellos el servidor lo toma por parado.
    await ubicar(andando!, cerca(-0.003, 0.002));
    await ubicar(andando!, cerca(-0.0025, 0.002));

    console.log('\n1. Lo que ve el primero');
    const mapa = await llamar('/v1/driver/mapa', { token: yo!.token });
    assert(mapa.status === 200, `responde (HTTP ${mapa.status})`, mapa.body);
    const datos = mapa.body as unknown as MapaDeTaxis;
    const estados = datos.taxis.map((t) => t.estado).sort();
    assert(
      JSON.stringify(estados) === JSON.stringify(['en_camino', 'en_curso', 'en_el_lugar', 'libre', 'libre']),
      `salen los cinco con turno y sin pausa, cada uno en su estado (${estados.join(', ')})`,
      datos.taxis,
    );
    assert(Boolean(datos.yo) && Math.abs(datos.yo!.lat - SOL.lat) < 1e-6, 'el propio sale aparte, en su sitio');
    assert(!datos.taxis.some((t) => Math.abs(t.lat - SOL.lat) < 1e-6 && Math.abs(t.lng - SOL.lng) < 1e-6), 'y no se repite en la lista');
    assert(
      !datos.taxis.some((t) => Math.abs(t.lat - cerca(0.001, 0.004).lat) < 1e-6),
      'el de pausa no sale',
    );

    console.log('\n2. Sin decir quién es cada uno');
    const crudo = JSON.stringify(mapa.body);
    assert(!CODIGOS.some((c) => crudo.includes(c)) && !crudo.includes('MAP') && !crudo.includes('Mapa '), 'ni código, ni placa, ni nombre');
    assert(datos.taxis.every((t) => /^[0-9a-f]{12}$/.test(t.id)), 'cada uno con un nombre de doce letras que no dice nada');
    assert(
      datos.taxis.every((t) => Object.keys(t).sort().join() === 'estado,id,lat,lng,rumbo'),
      'y nada más que posición, rumbo y estado',
    );
    const otraVez = (await llamar('/v1/driver/mapa', { token: yo!.token })).body as unknown as MapaDeTaxis;
    assert(
      JSON.stringify(otraVez.taxis.map((t) => t.id).sort()) === JSON.stringify(datos.taxis.map((t) => t.id).sort()),
      'el nombre se mantiene de una consulta a otra (para que el carro se deslice)',
    );

    console.log('\n3. El rumbo');
    const elQueAnda = datos.taxis.find((t) => Math.abs(t.lat - cerca(-0.0025, 0.002).lat) < 1e-6);
    assert(elQueAnda?.rumbo === 0, `el que subió hacia el norte lleva rumbo 0 (${elQueAnda?.rumbo})`, elQueAnda);
    const elQuieto = datos.taxis.find((t) => Math.abs(t.lat - cerca(0.004, -0.003).lat) < 1e-6);
    assert(elQuieto !== undefined && elQuieto.rumbo === null, `el que no se ha movido no tiene rumbo (${elQuieto?.rumbo})`);
    await ubicar(quieto!, cerca(0.004, -0.00299));
    const temblor = ((await llamar('/v1/driver/mapa', { token: yo!.token })).body as unknown as MapaDeTaxis).taxis.find(
      (t) => Math.abs(t.lat - cerca(0.004, -0.003).lat) < 1e-6,
    );
    assert(temblor?.rumbo === null, 'un movimiento de un metro (el GPS que tiembla) no le pone rumbo');

    console.log('\n3b. Con la velocidad y el rumbo del GPS del teléfono (15/12/2026)');
    const aqui = cerca(0.004, -0.00298);
    // La API lee el mapa una vez cada dos segundos para todos (24/12/2026).
    const verlo = async () => {
      await new Promise((listo) => setTimeout(listo, 2_100));
      return ((await llamar('/v1/driver/mapa', { token: yo!.token })).body as unknown as MapaDeTaxis).taxis.find((t) => Math.abs(t.lat - aqui.lat) < 1e-6);
    };
    const conGps = (speedMps: unknown, headingDegrees: unknown) =>
      llamar('/v1/driver/position', { token: quieto!.token, body: { point: aqui, accuracyMeters: 5, speedMps, headingDegrees } });
    await conGps(5, 91.4);
    assert((await verlo())?.rumbo === 91, 'andando, el carro toma el rumbo del teléfono sin esperar 15 m');
    await conGps(0, 270);
    assert((await verlo())?.rumbo === 91, 'quieto, no gira');
    const raro = await conGps(-1, 'norte');
    assert(raro.status < 400, 'un valor raro no cuesta la posición', raro.body);
    const ocupado = await llamar('/v1/driver/shift/ocupado', { token: quieto!.token, body: {} });
    assert(ocupado.status < 400 && (await verlo())?.estado === 'en_curso', 'y «Ocupado» sale como en curso');
    await llamar('/v1/driver/shift/resume', { token: quieto!.token, body: {} });

    console.log('\n4. Un conductor de verdad no ve los de prueba');
    const real = await llamar('/v1/auth/driver', { body: { code: '101', plate: 'UBP472', pin: PIN, device: 'prueba del mapa', install: 'mapa-101' } });
    if (real.body.token) {
      const suyo = (await llamar('/v1/driver/mapa', { token: real.body.token as string })).body as unknown as MapaDeTaxis;
      const deprueba = new Set(datos.taxis.map((t) => `${t.lat},${t.lng}`));
      assert(!suyo.taxis.some((t) => deprueba.has(`${t.lat},${t.lng}`)), 'el 101 no ve ninguno de los siete');
    } else {
      assert(false, 'el conductor 101 entra', real.body);
    }

    console.log('\n5. Sin sesión de conductor no se puede');
    const sinSesion = await fetch(`${BASE}/v1/driver/mapa`);
    assert(sinSesion.status === 401, `sin sesión: 401 (HTTP ${sinSesion.status})`);
  } finally {
    if (DEJAR) console.log('\nLos taxis de prueba quedan en la calle (--dejar). Para quitarlos, corre la prueba sin --dejar.');
    else await limpiar();
    await db.end();
  }
  console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} fallos.`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
