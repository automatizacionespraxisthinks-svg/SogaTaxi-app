import 'dotenv/config';
import { Pool } from 'pg';
import Redis from 'ioredis';

/**
 * Correcciones del 02/12/2026, contra la API de verdad:
 *
 *  1. La posición 0,0 se rechaza y no renueva la «última ubicación».
 *  2. El código de la carrera lleva el año de Colombia y un consecutivo por
 *     año, que sube de uno en uno.
 *  3. Con el vehículo del turno desactivado, la oferta no se puede aceptar y
 *     la carrera sigue buscando conductor.
 *  4. Con todo en orden, la acepta; y con la carrera tomada el turno no se
 *     cierra.
 *  5. Un conductor que quedó «en carrera» sin carrera se libera solo en la
 *     pasada de cada minuto.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-estados-del-conductor.ts <clave>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const CONDUCTOR = { code: '103', plate: 'SVM903' };
const PIN = 'SG4821';
const CENTRO = { lat: 5.7148, lng: -72.9279 };

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379', {
  keyPrefix: process.env.REDIS_PREFIX ?? 'tax:',
});

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ok ${msg}`);
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = API_KEY!;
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

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hasta<T>(leer: () => Promise<T | undefined | null | false>, veces = 60, cadaMs = 250): Promise<T | undefined> {
  for (let i = 0; i < veces; i++) {
    const v = await leer();
    if (v) return v;
    await esperar(cadaMs);
  }
  return undefined;
}

async function pedirCarrera(): Promise<{ id: string; code: string }> {
  const r = await call('/v1/rides', {
    apiKey: true,
    body: {
      customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      customerName: 'Prueba de estados',
      pickup: { text: 'Carrera 21 # 24-18', point: CENTRO },
      vehicleType: 'sedan',
      passengers: 1,
    },
  });
  assert(r.status === 201, `carrera creada (HTTP ${r.status})`, r.body);
  const cuerpo = (r.body as { ride?: { id: string; code: string } }).ride ?? (r.body as { id: string; code: string });
  return { id: cuerpo.id, code: cuerpo.code };
}

async function main(): Promise<void> {
  if (!API_KEY) throw new Error('Falta la clave de API');
  let token = '';
  let vehiculo: string | undefined;
  const { rows } = await pool.query<{ id: string }>('select id from drivers where code = $1', [CONDUCTOR.code]);
  const driverId = rows[0]!.id;
  const ofertaViva = (rideId: string) =>
    hasta(async () => {
      const o = await pool.query(
        `select 1 from ride_offers where ride_id = $1 and driver_id = $2 and response = 'pending' and expires_at > now()`,
        [rideId, driverId],
      );
      return o.rowCount ? true : undefined;
    });
  const estado = async () =>
    (await pool.query<{ status: string }>('select status from drivers where id = $1', [driverId])).rows[0]!.status;

  try {
    const entrada = await call('/v1/auth/driver', {
      body: { code: CONDUCTOR.code, plate: CONDUCTOR.plate, pin: PIN, device: 'prueba', install: 'estados-103' },
    });
    assert(entrada.status < 400, 'el conductor entra', entrada.body);
    token = (entrada.body as { token: string }).token;
    await call('/v1/driver/shift/close', { method: 'POST', token });
    const turno = await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    assert(turno.status < 400, 'abre turno', turno.body);
    await call('/v1/driver/position', { token, body: { point: CENTRO } });

    console.log('1. La posición 0,0 se rechaza');
    const antes = await redis.hget(`driver:${driverId}:meta`, 'at');
    await esperar(50);
    const cero = await call('/v1/driver/position', { token, body: { point: { lat: 0, lng: 0 } } });
    assert(cero.status >= 400 && cero.status < 500, `responde ${cero.status}`, cero.body);
    assert((await redis.hget(`driver:${driverId}:meta`, 'at')) === antes, 'no renueva la última ubicación');
    const exacta = await redis.hmget(`driver:${driverId}:meta`, 'lat', 'lng');
    assert(Number(exacta[0]) === CENTRO.lat && Number(exacta[1]) === CENTRO.lng, 'guarda el punto exacto que mandó el teléfono', exacta);

    console.log('2. Código por año');
    const anio = (await pool.query<{ a: number }>(`select extract(year from now() at time zone 'America/Bogota')::int as a`)).rows[0]!.a;
    const a = await pedirCarrera();
    assert(new RegExp(`^R-${anio}-\\d{6}$`).test(a.code), `lleva el año de Colombia (${a.code})`);

    console.log('3. Con el vehículo del turno desactivado no se acepta');
    assert(Boolean(await ofertaViva(a.id)), 'le llega la oferta');
    vehiculo = (
      await pool.query<{ vehicle_id: string }>('select vehicle_id from driver_shifts where driver_id = $1 and ended_at is null', [driverId])
    ).rows[0]!.vehicle_id;
    await pool.query('update vehicles set active = false where id = $1', [vehiculo]);
    const negada = await call(`/v1/driver/rides/${a.id}/accept`, { method: 'POST', token });
    assert(negada.status >= 400 && negada.status < 500, `la aceptación se rechaza (${negada.status})`, negada.body);
    const sigue = await pool.query<{ status: string; driver_id: string | null }>('select status, driver_id from rides where id = $1', [a.id]);
    assert(sigue.rows[0]!.status === 'NOTIFIED' && sigue.rows[0]!.driver_id === null, 'la carrera sigue buscando conductor', sigue.rows[0]);
    assert((await estado()) === 'AVAILABLE', 'el conductor sigue disponible');
    await pool.query('update vehicles set active = true where id = $1', [vehiculo]);
    vehiculo = undefined;

    console.log('4. Con todo en orden la acepta, y el turno no se cierra con la carrera tomada');
    const aceptada = await call(`/v1/driver/rides/${a.id}/accept`, { method: 'POST', token });
    assert(aceptada.status < 400, 'acepta la carrera', aceptada.body);
    assert((await estado()) === 'ON_RIDE', 'queda en carrera');
    const cierre = await call('/v1/driver/shift/close', { method: 'POST', token });
    assert(cierre.status >= 400, `cerrar turno se rechaza (${cierre.status})`, cierre.body);
    const b = await pedirCarrera();
    assert(Number(b.code.slice(-6)) === Number(a.code.slice(-6)) + 1, `el consecutivo sube de uno en uno (${a.code} → ${b.code})`);
    const contador = await pool.query<{ last: number }>('select last from ride_code_counters where year = $1', [anio]);
    assert(Number(contador.rows[0]?.last) >= Number(b.code.slice(-6)), 'el contador del año va al día', contador.rows[0]);

    console.log('5. «En carrera» sin carrera: se libera solo');
    // Como si la API se hubiera caído entre cerrar la carrera y liberarlo.
    await pool.query(
      `update rides set status = 'COMPLETED', finished_at = now(), updated_at = now() - interval '5 minutes' where id = $1`,
      [a.id],
    );
    assert((await estado()) === 'ON_RIDE', 'quedó en carrera sin carrera');
    const libre = await hasta(async () => (await estado()) === 'AVAILABLE', 30, 5000);
    assert(Boolean(libre), 'la pasada de cada minuto lo deja disponible');

    console.log('\nTodo bien.');
  } finally {
    if (vehiculo) await pool.query('update vehicles set active = true where id = $1', [vehiculo]);
    await pool.query(`update drivers set status = 'AVAILABLE' where id = $1 and status = 'ON_RIDE' and not exists (select 1 from rides r where r.driver_id = $1 and r.status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS'))`, [driverId]);
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.end();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
