import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import * as schema from '../db/schema';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { purgarTablasDeServicio } from '../modules/maintenance/retention.service';
import { CENTRO } from './coordenadas';

/**
 * Lo que corrigió la revisión antes de salir a producción (02/12/2026),
 * contra la API de verdad:
 *
 *  1. Una etapa repetida («Llegué» dos veces porque se cayó la señal) responde
 *     bien y no deja dos renglones en la bitácora.
 *  2. Al conductor que la oficina desactiva con el pasajero a bordo se le deja
 *     terminar esa carrera; después ya no entra.
 *  3. Una carrera «Pendiente» que nunca arrancó la recoge la pasada de cada
 *     minuto.
 *  4. Las claves de idempotencia vencidas y los avisos viejos ya entregados se
 *     borran; lo pendiente y lo reciente, no.
 *  5. `/ready` responde 200 con todo arriba.
 *  6. El único casco urbano no se puede quitar.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-auditoria.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
const CODIGO = 'SG4821';
const MIN_A_BORDO = Number(process.env.MIN_DURACION_CARRERA_MIN ?? 10);
const USUARIO = '01a20000-0000-7000-8000-0000000a0d17';
const SESION = `token-e2e-auditoria-${Date.now()}`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const db = drizzle(pool, { schema, casing: 'snake_case' });

let apiKey = '';
let fallos = 0;
function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 400));
  }
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean; panel?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = apiKey;
  if (o.panel) headers.cookie = `tax_session=${SESION}`;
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
    body: { code: q.code, plate: q.plate, pin: CODIGO, device: 'prueba', install: `auditoria-${q.code}` },
  });
  if (r.status >= 400) throw new Error(`el conductor ${q.code} no pudo entrar (HTTP ${r.status})`);
  return (r.body as { token: string }).token;
}

const estado = async (rideId: string) =>
  (await pool.query<{ status: string }>('select status from rides where id = $1', [rideId])).rows[0]!.status;
const veces = async (rideId: string, a: string) =>
  Number(
    (await pool.query<{ n: string }>('select count(*) n from ride_status_history where ride_id = $1 and to_status = $2', [rideId, a])).rows[0]!.n,
  );

async function pedir(nombre: string): Promise<{ id: string; code: string }> {
  const creada = await call('/v1/rides', {
    apiKey: true,
    body: { customerPhone: '+573001119933', customerName: nombre, pickup: { text: 'Carrera 21 # 24-18', point: CENTRO } },
  });
  if (creada.status !== 201) throw new Error(`no se pudo pedir la carrera (HTTP ${creada.status}): ${JSON.stringify(creada.body)}`);
  return creada.body as { id: string; code: string };
}

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  const apiKeyId = uuidv7();
  await pool.query(`insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-auditoria', $2, $3, $4)`, [
    apiKeyId,
    prefix,
    await hashSecret(secret),
    JSON.stringify(['rides:read', 'rides:write', 'rides:list']),
  ]);
  apiKey = `tax_${prefix}_${secret}`;
  await pool.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-auditoria@sogataxi.local', 'Prueba Auditoría', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await pool.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);

  let token = '';
  const carreras: string[] = [];
  const claves = [`auditoria-vencida-${prefix}`, `auditoria-viva-${prefix}`];
  const avisos = [uuidv7(), uuidv7(), uuidv7()];
  try {
    console.log('\n0. Preparación: un solo conductor en turno, en el centro');
    const activas = await call('/v1/rides?status=PENDING,NOTIFIED,ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,UNASSIGNED', { apiKey: true });
    for (const v of Array.isArray(activas.body) ? (activas.body as unknown as { id: string }[]) : []) {
      await call(`/v1/rides/${v.id}/cancel`, { apiKey: true, body: { reason: 'Limpieza de la prueba' } });
    }
    await pool.query(`update drivers set active = true, suspendido_hasta = null where code = $1`, [CONDUCTOR.code]);
    for (const otro of APARTADOS) await call('/v1/driver/shift/close', { method: 'POST', token: await entrar(otro) });
    token = await entrar(CONDUCTOR);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { token, body: { point: CENTRO } });

    /* ---------------------------------------------------------------- 1 */
    console.log('\n1. Una etapa repetida responde bien y no se anota dos veces');
    const ride = await pedir('Prueba Auditoría Uno');
    carreras.push(ride.id);
    for (let i = 0; i < 40 && (await estado(ride.id)) !== 'NOTIFIED'; i += 1) await new Promise((r) => setTimeout(r, 200));
    const acepta = await call(`/v1/driver/rides/${ride.id}/accept`, { method: 'POST', token });
    assert(acepta.status < 400, 'el conductor la acepta', acepta.body);

    const llego = await call(`/v1/driver/rides/${ride.id}/arrived`, { token, body: { at: CENTRO } });
    assert(llego.status < 400, '«Llegué»', llego.body);
    const llegoOtraVez = await call(`/v1/driver/rides/${ride.id}/arrived`, { token, body: { at: CENTRO } });
    assert(llegoOtraVez.status < 400, `«Llegué» repetido responde bien (HTTP ${llegoOtraVez.status})`, llegoOtraVez.body);
    assert(llegoOtraVez.body.status === 'DRIVER_ARRIVED', 'y devuelve la carrera como está');
    assert((await veces(ride.id, 'DRIVER_ARRIVED')) === 1, 'en la bitácora queda una sola llegada');

    const aBordo = await call(`/v1/driver/rides/${ride.id}/board`, { token, body: { at: CENTRO } });
    assert(aBordo.status < 400, '«Pasajero a bordo»', aBordo.body);
    const aBordoOtraVez = await call(`/v1/driver/rides/${ride.id}/board`, { token, body: { at: CENTRO } });
    assert(aBordoOtraVez.status < 400 && (await veces(ride.id, 'IN_PROGRESS')) === 1, 'repetido: bien, y una sola vez en la bitácora', aBordoOtraVez.body);
    const llegoTarde = await call(`/v1/driver/rides/${ride.id}/arrived`, { token, body: { at: CENTRO } });
    assert(llegoTarde.status < 400 && (await estado(ride.id)) === 'IN_PROGRESS', 'un «Llegué» que llega tarde no devuelve la carrera atrás', llegoTarde.body);

    /* ---------------------------------------------------------------- 2 */
    console.log('\n2. La oficina lo desactiva con el pasajero a bordo: termina esa carrera y después no entra');
    await pool.query(`update drivers set active = false where code = $1`, [CONDUCTOR.code]);
    const sigue = await call('/v1/driver/rides/me', { token });
    assert(sigue.status < 400, `con la carrera andando, sigue entrando (HTTP ${sigue.status})`, sigue.body);
    await pool.query(`update rides set started_at = now() - ($2::int * interval '1 minute') where id = $1`, [ride.id, MIN_A_BORDO + 1]);
    const termina = await call(`/v1/driver/rides/${ride.id}/finish`, { token, body: { at: CENTRO } });
    assert(termina.status < 400 && (await estado(ride.id)) === 'COMPLETED', 'puede finalizarla', termina.body);
    const despues = await call('/v1/driver/rides/me', { token });
    assert(despues.status === 401, `terminada la carrera, ya no entra (HTTP ${despues.status})`);
    await pool.query(`update drivers set active = true where code = $1`, [CONDUCTOR.code]);
    const terminaOtraVez = await call(`/v1/driver/rides/${ride.id}/finish`, { token, body: { at: CENTRO } });
    assert(
      terminaOtraVez.status < 400 && (await veces(ride.id, 'COMPLETED')) === 1,
      '«Finalizar» repetido: bien, y una sola vez en la bitácora',
      terminaOtraVez.body,
    );

    /* ---------------------------------------------------------------- 3 */
    console.log('\n3. Una carrera «Pendiente» que nunca arrancó (espera hasta 80 segundos a la pasada de cada minuto)');
    await call('/v1/driver/shift/close', { method: 'POST', token });
    const colgada = await pedir('Prueba Auditoría Dos');
    carreras.push(colgada.id);
    await new Promise((r) => setTimeout(r, 1500));
    // Como si la API se hubiera reiniciado justo después de guardarla: sin
    // búsqueda arrancada. Sin conductores en turno, al arrancar sigue en
    // «Pendiente», pero ya buscando.
    await pool.query(
      `update rides set status = 'PENDING', despacho_turnos = null, updated_at = now() - interval '5 minutes' where id = $1`,
      [colgada.id],
    );
    const busca = async () =>
      (await pool.query<{ busca: boolean }>(`select despacho_turnos is not null as busca from rides where id = $1`, [colgada.id])).rows[0]?.busca === true;
    let salio = false;
    for (let i = 0; i < 80 && !salio; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      salio = await busca();
    }
    assert(salio, `la pasada de cada minuto la pone a buscar taxi (${await estado(colgada.id)})`);

    /* ---------------------------------------------------------------- 4 */
    console.log('\n4. Limpieza de claves vencidas y avisos viejos');
    await pool.query(
      `insert into idempotency_keys (key, body_hash, response_status, expires_at) values
         ($1, 'x', 201, now() - interval '1 hour'), ($2, 'x', 201, now() + interval '1 hour')`,
      claves,
    );
    await pool.query(
      `insert into outbox_events (event_id, type, payload, status, created_at) values
         ($1, 'ride.created', '{}', 'delivered', now() - interval '40 days'),
         ($2, 'ride.created', '{}', 'delivered', now() - interval '2 days'),
         ($3, 'ride.created', '{}', 'pending',   now() - interval '40 days')`,
      avisos,
    );
    // El aviso viejo sin entregar no puede salir hacia n8n durante la prueba.
    await pool.query(`update outbox_events set next_attempt_at = now() + interval '1 day' where event_id = $1`, [avisos[2]]);
    // Sesiones del panel y reportes (16/12/2026): se van los viejos y solo ellos.
    const sesiones = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await pool.query(
      `insert into sessions (id, user_id, token_hash, expires_at, revoked_at) values
         ($1::uuid, $5, ($1::uuid)::text, now() - interval '40 days', null),
         ($2::uuid, $5, ($2::uuid)::text, now() + interval '1 day', now() - interval '40 days'),
         ($3::uuid, $5, ($3::uuid)::text, now() - interval '2 days', null),
         ($4::uuid, $5, ($4::uuid)::text, now() + interval '1 day', null)`,
      [...sesiones, USUARIO],
    );
    const reportes = [randomUUID(), randomUUID()];
    await pool.query(
      `insert into report_exports (id, kind, format, title, file_name, params, requested_by_name, created_at)
       select x.id, $3, 'pdf', 'Prueba', 'prueba.pdf', '{}', 'Prueba', x.en
         from (values ($1::uuid, now() - interval '8 days'), ($2::uuid, now() - interval '6 days')) as x(id, en)`,
      [...reportes, 'resumen'],
    );
    const purga = await purgarTablasDeServicio(db as never);
    assert(purga.claves >= 1 && purga.avisos >= 1, `borró ${purga.claves} clave(s) vencida(s) y ${purga.avisos} aviso(s) viejo(s)`);
    const quedan = async (tabla: string, col: string, ids: string[]) =>
      (await pool.query<{ id: string }>(`select ${col}::text id from ${tabla} where ${col}::text = any($1::text[])`, [ids])).rows.map((r) => r.id);
    const clavesQueQuedan = await quedan('idempotency_keys', 'key', claves);
    assert(clavesQueQuedan.length === 1 && clavesQueQuedan[0] === claves[1], 'la clave vencida se fue y la vigente sigue');
    const avisosQueQuedan = await quedan('outbox_events', 'event_id', avisos);
    assert(
      avisosQueQuedan.length === 2 && !avisosQueQuedan.includes(avisos[0]!),
      'el aviso entregado hace 40 días se fue; el reciente y el que sigue pendiente, no',
      avisosQueQuedan.length,
    );

    const sesionesQueQuedan = await quedan('sessions', 'id', sesiones);
    assert(
      sesionesQueQuedan.length === 2 && sesionesQueQuedan.includes(sesiones[2]!) && sesionesQueQuedan.includes(sesiones[3]!),
      'se fueron las sesiones vencidas y cerradas hace 40 días; la vencida hace 2 y la vigente, no',
      sesionesQueQuedan.length,
    );
    const reportesQueQuedan = await quedan('report_exports', 'id', reportes);
    assert(reportesQueQuedan.length === 1 && reportesQueQuedan[0] === reportes[1], 'se fue el reporte de 8 días y el de 6 sigue');
    await pool.query(`delete from report_exports where id = any($1::uuid[])`, [reportes]);

    /* ---------------------------------------------------------------- 5 */
    console.log('\n5. /ready');
    const ready = await call('/ready');
    assert(ready.status === 200 && ready.body.ok === true && ready.body.postgres === true && ready.body.redis === true, 'responde 200 con base y Redis arriba', ready.body);

    /* ---------------------------------------------------------------- 6 */
    console.log('\n6. El único casco urbano no se quita');
    const urbanas = (await pool.query<{ id: string; name: string }>(`select id, name from zones where active and kind = 'urbano'`)).rows;
    if (urbanas.length !== 1) {
      console.log(`  (hay ${urbanas.length} zonas urbanas en esta base: la comprobación solo aplica con una)`);
    } else {
      const zona = urbanas[0]!;
      const quitar = await call(`/v1/admin/zones/${zona.id}`, { method: 'DELETE', panel: true });
      const sigueAhi = (await pool.query<{ active: boolean }>('select active from zones where id = $1', [zona.id])).rows[0]!.active;
      if (!sigueAhi) {
        // No debería pasar; si pasa, se deja como estaba.
        await pool.query(`update zones set active = true, es_referencia = true, name = $2 where id = $1`, [zona.id, zona.name]);
      }
      assert(quitar.status === 400 && sigueAhi, `se niega (HTTP ${quitar.status}) y la zona sigue`, quitar.body);
      assert(JSON.stringify(quitar.body).includes('única zona de casco urbano'), 'y dice por qué');
    }

    console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  } finally {
    await pool.query(`update drivers set active = true where code = $1`, [CONDUCTOR.code]);
    for (const id of carreras) await call(`/v1/rides/${id}/cancel`, { apiKey: true, body: { reason: 'Fin de la prueba' } });
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.query(`delete from idempotency_keys where key = any($1::text[])`, [claves]);
    await pool.query(`delete from outbox_events where event_id::text = any($1::text[])`, [avisos]);
    await pool.query(`delete from sessions where user_id = $1`, [USUARIO]);
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
  process.exit(fallos === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exit(1);
});
