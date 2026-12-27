import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import type { Point } from '@tax/shared';

/**
 * A quién se le dice «otro conductor tomó la carrera» (27/12/2026), contra la
 * API en marcha y con dos conductores conectados por el socket:
 *
 *  1. La oficina le asigna la carrera a uno mientras la oferta está en
 *     pantalla: a ese no le llega el retiro, sí el cambio de su carrera, y su
 *     sesión ya la trae como propia. Al otro sí le llega, con el motivo.
 *  2. Uno toca «Aceptar»: lo mismo.
 *  3. La oficina cancela la carrera: el retiro les llega a los dos, sin
 *     motivo.
 *
 * Deja a sus conductores inactivos.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-asignada-por-la-oficina.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SESION = `token-e2e-asignada-${randomUUID()}`;
const USUARIO = '01a20000-0000-7000-8000-0000000e0e02';
const PIN = 'SG4821';
/** Una oferta por cercanía, que les llega a los dos: dentro de Sogamoso y a unos 40 m. */
const SITIO: Point = { lat: 5.70819, lng: -72.92323 };
const CLIENTE: Point = { lat: 5.70855, lng: -72.92323 };

let fallos = 0;
function assert(condicion: boolean, mensaje: string, contexto?: unknown): void {
  if (condicion) {
    console.log(`  ✓ ${mensaje}`);
    return;
  }
  fallos += 1;
  console.error(`  ✗ ${mensaje}`);
  if (contexto !== undefined) console.error('   ', JSON.stringify(contexto).slice(0, 500));
}

type Cuerpo = Record<string, any>;

async function llamar(
  ruta: string,
  o: { method?: string; body?: unknown; panel?: boolean; token?: string; anonimo?: boolean; crudo?: string } = {},
): Promise<{ status: number; body: Cuerpo; texto: string }> {
  const cabeceras: Record<string, string> = {};
  if (o.body !== undefined || o.crudo !== undefined) cabeceras['content-type'] = 'application/json';
  if (o.anonimo) void 0;
  else if (o.token) cabeceras.authorization = `Bearer ${o.token}`;
  else if (o.panel) cabeceras.cookie = `tax_session=${SESION}`;
  else cabeceras['x-api-key'] = API_KEY!;
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined || o.crudo !== undefined ? 'POST' : 'GET'),
    headers: cabeceras,
    body: o.crudo ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
  });
  const texto = await r.text();
  let body: Cuerpo = {};
  try {
    body = texto ? (JSON.parse(texto) as Cuerpo) : {};
  } catch {
    body = { crudo: texto.slice(0, 200) };
  }
  return { status: r.status, body, texto };
}

const esperar = (ms: number) => new Promise((listo) => setTimeout(listo, ms));
async function hasta<T>(segundos: number, mirar: () => Promise<T | null | undefined | false>): Promise<T | null> {
  const fin = Date.now() + segundos * 1000;
  for (;;) {
    const v = await mirar();
    if (v) return v;
    if (Date.now() > fin) return null;
    await esperar(200);
  }
}

interface Conductor {
  codigo: string;
  placa: string;
  id: string;
  token: string;
}

let db: Pool;
const flota: Conductor[] = [];
const carreras: string[] = [];

async function preparar(codigo: string, placa: string): Promise<Conductor> {
  const base = await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  const pinHash = base.rows[0]?.pin_hash;
  if (!pinHash) throw new Error('No existe el conductor 101: ¿falta sembrar la base?');
  await db.query(`insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) where eliminado_at is null do nothing`, [randomUUID(), placa]);
  await db.query(
    `insert into drivers (id, code, name, phone, pin_hash, es_prueba)
     values ($1, $2, $3, $4, $5, true)
     on conflict (code) do update
       set name = excluded.name, active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, motivo_suspension = null, en_emergencia = false, pin_hash = excluded.pin_hash`,
    [randomUUID(), codigo, `Asignada ${codigo}`, `+57318${codigo}111`, pinHash],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3
     on conflict do nothing`,
    [randomUUID(), placa, codigo],
  );
  const acceso = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba de asignación', install: `asignada-${codigo}` } });
  if (!acceso.body.token) throw new Error(`El conductor ${codigo} no pudo entrar (${acceso.status})`);
  const id = (await db.query<{ id: string }>(`select id from drivers where code = $1`, [codigo])).rows[0]!.id;
  const c = { codigo, placa, id, token: acceso.body.token as string };
  flota.push(c);
  return c;
}

async function alistar(c: Conductor, punto: Point): Promise<void> {
  await llamar('/v1/driver/shift/close', { token: c.token, body: {} });
  const abrir = await llamar('/v1/driver/shift/open', { token: c.token, body: { plate: c.placa } });
  if (abrir.status >= 400) throw new Error(`El conductor ${c.codigo} no pudo abrir turno (${abrir.status} ${abrir.body.code})`);
  await ubicar(c, punto);
}

const ubicar = (c: Conductor, punto: Point) => llamar('/v1/driver/position', { token: c.token, body: { point: punto } });

async function pedir(punto: Point): Promise<string> {
  const r = await llamar('/v1/rides', {
    body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: 'Punto de la prueba de asignación', point: punto }, passengers: 1 },
  });
  if (r.status >= 400) throw new Error(`No se creó la carrera (${r.status} ${JSON.stringify(r.body).slice(0, 200)})`);
  carreras.push(r.body.id as string);
  return r.body.id as string;
}

const cancelar = (rideId: string) => llamar(`/v1/rides/${rideId}/cancel`, { body: { reason: 'Prueba de asignación' } });

interface Aviso {
  nombre: 'ride:offer' | 'ride:offer_revoked' | 'ride:changed';
  rideId?: string;
  motivo?: string;
}

/** Un conductor con la aplicación abierta: anota en orden lo que le llega. */
async function conectar(c: Conductor): Promise<{ socket: Socket; avisos: Aviso[] }> {
  const avisos: Aviso[] = [];
  const socket = io(`${BASE}/rt`, { auth: { token: c.token }, transports: ['websocket'] });
  socket.on('ride:offer', (o: { rideId: string }) => avisos.push({ nombre: 'ride:offer', rideId: o.rideId }));
  socket.on('ride:offer_revoked', (o: { rideId: string; motivo?: string }) => avisos.push({ nombre: 'ride:offer_revoked', ...o }));
  socket.on('ride:changed', (o: { id: string }) => avisos.push({ nombre: 'ride:changed', rideId: o.id }));
  if (!(await hasta(10, async () => socket.connected))) throw new Error(`El socket de ${c.codigo} no conecta`);
  return { socket, avisos };
}

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  if (!/localhost|127\.0\.0\.1/.test(BASE)) {
    console.error(`Esta prueba cierra turnos: es para una API de desarrollo, no para ${BASE}.`);
    process.exit(1);
  }
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-asignada@sogataxi.local', 'Prueba Asignada', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  const sockets: Socket[] = [];

  try {
    console.log('\n0. Preparación');
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
    await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);
    await db.query(`delete from turnos`);
    const a = await preparar('9661', 'ASG001');
    const b = await preparar('9662', 'ASG002');
    await alistar(a, SITIO);
    await alistar(b, SITIO);
    const deA = await conectar(a);
    sockets.push(deA.socket);
    const deB = await conectar(b);
    sockets.push(deB.socket);

    const retiro = (avisos: Aviso[], rideId: string) => avisos.find((x) => x.nombre === 'ride:offer_revoked' && x.rideId === rideId);
    const conOferta = async (): Promise<string> => {
      await ubicar(a, SITIO);
      await ubicar(b, SITIO);
      const rideId = await pedir(CLIENTE);
      const llego = await hasta(15, async () => [deA, deB].every((d) => d.avisos.some((x) => x.nombre === 'ride:offer' && x.rideId === rideId)));
      assert(llego === true, 'la oferta les llega a los dos', { a: deA.avisos, b: deB.avisos });
      return rideId;
    };
    const quedaPara = async (rideId: string, titulo: string): Promise<void> => {
      const perdio = await hasta(5, async () => retiro(deB.avisos, rideId));
      assert(perdio?.motivo === 'tomada', 'al otro se le retira, y sabe que alguien la tomó', deB.avisos);
      const cambio = await hasta(5, async () => deA.avisos.some((x) => x.nombre === 'ride:changed' && x.rideId === rideId));
      assert(cambio === true, `${titulo}: le llega el cambio de su carrera`, deA.avisos);
      await esperar(1000);
      assert(retiro(deA.avisos, rideId) === undefined, 'y no que otro la tomó', deA.avisos);
      const yo = (await llamar('/v1/driver/rides/me', { token: a.token })).body;
      // Con esto la aplicación quita la oferta de la pantalla y apaga la alarma.
      assert(yo.activeRide?.id === rideId && !yo.pendingOffer, 'su sesión la trae como propia y sin oferta pendiente', {
        activa: yo.activeRide?.id,
        pendiente: yo.pendingOffer,
      });
    };

    console.log('\n1. La oficina se la asigna a uno');
    const r1 = await conOferta();
    const asignada = await llamar(`/v1/admin/rides/${r1}/assign`, { panel: true, body: { driverId: a.id } });
    assert(asignada.status < 400, `la oficina la asigna (${asignada.status})`, asignada.body);
    await quedaPara(r1, 'al asignado');
    await cancelar(r1);
    await hasta(5, async () => (await llamar('/v1/driver/rides/me', { token: a.token })).body.activeRide === null);

    console.log('\n2. Uno la acepta en su teléfono');
    const r2 = await conOferta();
    const acepta = await llamar(`/v1/driver/rides/${r2}/accept`, { method: 'POST', token: a.token });
    assert(acepta.status < 400, `la acepta (${acepta.status})`, acepta.body);
    await quedaPara(r2, 'al que aceptó');
    await cancelar(r2);
    await hasta(5, async () => (await llamar('/v1/driver/rides/me', { token: a.token })).body.activeRide === null);

    console.log('\n3. La cancelan antes de que alguien la tome');
    const r3 = await conOferta();
    await cancelar(r3);
    const losDos = await hasta(5, async () => Boolean(retiro(deA.avisos, r3) && retiro(deB.avisos, r3)));
    assert(losDos === true, 'el retiro les llega a los dos');
    assert(!retiro(deA.avisos, r3)?.motivo && !retiro(deB.avisos, r3)?.motivo, 'y a ninguno se le dice que otro la tomó');
  } finally {
    console.log('\nLimpieza');
    for (const s of sockets) s.disconnect();
    for (const id of carreras) await cancelar(id).catch(() => undefined);
    const ids = flota.map((c) => c.id);
    for (const c of flota) await llamar('/v1/driver/shift/close', { token: c.token, body: {} }).catch(() => undefined);
    await db.query(`delete from turnos where driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update drivers set status = 'OFF_SHIFT', active = false where id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`delete from sessions where user_id = $1`, [USUARIO]).catch(() => undefined);
    await db.end();
  }

  console.log(fallos === 0 ? '\n✓ Solo a los demás se les dice que otro la tomó\n' : `\n✗ ${fallos} comprobaciones fallaron\n`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('\nLa prueba se cayó:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
