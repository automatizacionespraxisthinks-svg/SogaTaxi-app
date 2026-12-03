import 'dotenv/config';
import { Pool } from 'pg';
import Redis from 'ioredis';

/**
 * El turno que se queda abierto sin enviar ubicación se cierra solo, contra
 * la API de verdad (30/11/2026):
 *
 *  1. Con la ubicación al día no pasa nada.
 *  2. Faltando menos de cinco minutos para el tope, se le avisa (una vez) y
 *     el turno sigue abierto.
 *  3. Pasado el tope, el turno se cierra, termina en la hora de la última
 *     ubicación, queda fuera de turno y en la bitácora.
 *  4. Uno que va en una carrera no se toca, lleve lo que lleve sin ubicación.
 *  5. Después de cerrado, abre turno otra vez sin volver a entrar.
 *
 * El barrido corre cada minuto: la prueba atrasa los relojes en la base y en
 * Redis y espera una pasada.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-turno-sin-ubicacion.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '103', plate: 'SVM903' };
const OCUPADO = { code: '102', plate: 'TQR118' };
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

async function call(path: string, o: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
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

async function entrar(q: { code: string; plate: string }): Promise<string> {
  const r = await call('/v1/auth/driver', {
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `inactivo-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

async function idDe(code: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>('select id from drivers where code = $1', [code]);
  return rows[0]!.id;
}

/** Como si la última ubicación (y el turno) fueran de hace `min` minutos. */
async function atrasar(driverId: string, min: number): Promise<Date> {
  const cuando = new Date(Date.now() - min * 60_000);
  await pool.query(
    `update driver_shifts set started_at = $2::timestamptz - interval '1 minute' where driver_id = $1 and ended_at is null`,
    [driverId, cuando],
  );
  await pool.query(
    `update driver_positions set recorded_at = $2 where driver_id = $1 and recorded_at > $2`,
    [driverId, cuando],
  );
  await redis.hset(`driver:${driverId}:meta`, 'at', String(cuando.getTime()));
  return cuando;
}

async function turnoAbierto(driverId: string) {
  const { rows } = await pool.query<{ id: string }>(
    'select id from driver_shifts where driver_id = $1 and ended_at is null',
    [driverId],
  );
  return rows[0]?.id;
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espera hasta dos pasadas del barrido a que se cumpla. */
async function hasta(cond: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 28; i++) {
    if (await cond()) return true;
    await esperar(5000);
  }
  return false;
}

async function main(): Promise<void> {
  let token = '';
  let tokenOcupado = '';
  const id = await idDe(CONDUCTOR.code);
  const idOcupado = await idDe(OCUPADO.code);
  const { rows: aj } = await pool.query<{ m: number }>('select posicion_maxima_min as m from dispatch_settings limit 1');
  const tope = aj[0]?.m ?? 20;
  console.log(`Tope sin ubicación: ${tope} min`);

  try {
    token = await entrar(CONDUCTOR);
    tokenOcupado = await entrar(OCUPADO);
    for (const [t, q] of [[token, CONDUCTOR], [tokenOcupado, OCUPADO]] as const) {
      await call('/v1/driver/shift/close', { method: 'POST', token: t });
      const a = await call('/v1/driver/shift/open', { token: t, body: { plate: q.plate } });
      assert(a.status < 400, `conductor ${q.code} abre turno`, a.body);
      await call('/v1/driver/position', { token: t, body: { point: CENTRO } });
    }

    console.log('1. Con la ubicación al día');
    await esperar(65_000);
    assert(Boolean(await turnoAbierto(id)), 'el turno sigue abierto');

    console.log('2. Faltan menos de cinco minutos: aviso, no cierre');
    const shiftId = (await turnoAbierto(id))!;
    await atrasar(id, tope - 3);
    const avisado = await hasta(async () => (await redis.keys(`tax:turno:aviso:${shiftId}:*`)).length > 0);
    assert(avisado, 'se registró el aviso previo');
    assert(Boolean(await turnoAbierto(id)), 'el turno sigue abierto tras el aviso');
    await esperar(65_000);
    assert((await redis.keys(`tax:turno:aviso:${shiftId}:*`)).length === 1, 'el aviso previo no se repite');

    console.log('3. Pasado el tope: se cierra');
    const ultima = await atrasar(id, tope + 1);
    // El ocupado lleva lo mismo, pero va en una carrera.
    await atrasar(idOcupado, tope + 30);
    await pool.query(`update drivers set status = 'ON_RIDE' where id = $1`, [idOcupado]);
    const cerrado = await hasta(async () => !(await turnoAbierto(id)));
    assert(cerrado, 'el turno se cerró solo');
    const { rows: fin } = await pool.query<{ ended_at: Date; status: string }>(
      `select s.ended_at, d.status from driver_shifts s join drivers d on d.id = s.driver_id where s.id = $1`,
      [shiftId],
    );
    const { rows: motivo } = await pool.query<{ cierre: string | null }>('select cierre from driver_shifts where id = $1', [shiftId]);
    assert(motivo[0]?.cierre === 'inactividad', 'y queda anotado que se cerró por inactividad', motivo[0]);
    assert(
      Math.abs(fin[0]!.ended_at.getTime() - ultima.getTime()) < 2000,
      'termina en la hora de la última ubicación',
      { ended: fin[0]!.ended_at, ultima },
    );
    assert(fin[0]!.status === 'OFF_SHIFT', 'queda fuera de turno');
    const { rows: bit } = await pool.query<{ action: string }>(
      `select action from audit_log where entity = 'drivers' and entity_id = $1 and action like 'Cerró el turno del móvil%sin ubicación' and at > now() - interval '3 minutes'`,
      [CONDUCTOR.code],
    );
    assert(bit.length === 1, 'queda una vez en la bitácora', bit);
    assert((await redis.exists(`driver:${id}:meta`)) === 0, 'su posición se borró del mapa');
    const me = await call('/v1/driver/rides/me', { token });
    assert(me.status === 200 && (me.body as { shift: unknown }).shift === null, 'la sesión sigue viva y sin turno', me.body);
    assert(
      String((me.body as { turnoCerrado?: string }).turnoCerrado ?? '').includes('sin enviar ubicación'),
      'al abrir la aplicación se le dice por qué se cerró',
      me.body,
    );

    console.log('4. El que va en una carrera no se toca');
    assert(Boolean(await turnoAbierto(idOcupado)), 'su turno sigue abierto');

    console.log('5. Vuelve a abrir turno sin entrar otra vez');
    const otra = await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    assert(otra.status < 400, 'abre turno con la misma sesión', otra.body);
    const luego = await call('/v1/driver/rides/me', { token });
    assert((luego.body as { turnoCerrado?: unknown }).turnoCerrado === null, 'y con turno abierto el aviso ya no sale', luego.body);

    console.log('\nTodo bien.');
  } finally {
    await pool.query(`update drivers set status = 'AVAILABLE' where id = $1 and status = 'ON_RIDE'`, [idOcupado]);
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    if (tokenOcupado) await call('/v1/driver/shift/close', { method: 'POST', token: tokenOcupado });
    await pool.end();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
