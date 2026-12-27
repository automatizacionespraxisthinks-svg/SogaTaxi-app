import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import type { Point } from '@tax/shared';

/**
 * «Un móvil en particular» en Nueva carrera (27/12/2026), contra la API en
 * marcha: el conductor escogido la tiene que aceptar.
 *
 *  1. Le llega solo a él, con el plazo de siempre; la acepta y es suya.
 *  2. La rechaza: no pierde su puesto ni se le sanciona, la oficina recibe el
 *     aviso y la carrera sigue con el turno del barrio.
 *  3. No contesta: lo mismo, al vencerse el plazo.
 *  4. Cambia la dirección con la oferta en pantalla: se le ofrece otra vez.
 *  5. Dos taxis: el primero es para él y el otro busca como siempre.
 *  6. Está en pausa: se sigue de una vez y el aviso dice por qué.
 *  7. Acepta al filo del plazo: es suya, sin aviso falso a la oficina.
 *  8. El mismo móvil para dos carreras: no se le enciman.
 *  9. La oficina la asigna a otro mientras le suena: se respeta.
 * 10. Sin permiso de despachar no se puede escoger.
 *
 * Deja el despacho como estaba y a sus conductores inactivos.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-movil-escogido.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SESION = `token-e2e-movil-${randomUUID()}`;
const USUARIO = '01a20000-0000-7000-8000-0000000e0e03';
const SESION_SOLO_CREA = `token-e2e-movil-crea-${randomUUID()}`;
const SOLO_CREA = '01a20000-0000-7000-8000-0000000e0e04';
const PIN = 'SG4821';
/** Dentro del barrio El Sol, y un cliente a unos 40 m. */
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
    [randomUUID(), codigo, `Escogido ${codigo}`, `+57318${codigo}111`, pinHash],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3
     on conflict do nothing`,
    [randomUUID(), placa, codigo],
  );
  const acceso = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba de móvil', install: `movil-${codigo}` } });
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

async function crear(extra: Cuerpo = {}, sesion = SESION) {
  const r = await fetch(`${BASE}/v1/admin/rides`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `tax_session=${sesion}`, 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      customerPhone: `31${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      customerName: 'Prueba de móvil',
      pickup: { text: 'Punto de la prueba de móvil', point: CLIENTE },
      ...extra,
    }),
  });
  const body = (await r.json()) as Cuerpo;
  for (const c of body.rides ?? (body.id ? [body] : [])) carreras.push(c.id as string);
  return { status: r.status, body };
}

const cancelar = (rideId: string) => llamar(`/v1/rides/${rideId}/cancel`, { body: { reason: 'Prueba de móvil' } });

/** Un conductor con la aplicación abierta: las carreras que le llegan, en orden. */
async function conectar(c: Conductor): Promise<{ socket: Socket; ofertas: { rideId: string; expiresAt: string; turno?: unknown }[] }> {
  const ofertas: { rideId: string; expiresAt: string; turno?: unknown }[] = [];
  const socket = io(`${BASE}/rt`, { auth: { token: c.token }, transports: ['websocket'] });
  socket.on('ride:offer', (o) => ofertas.push(o));
  if (!(await hasta(10, async () => socket.connected))) throw new Error(`El socket de ${c.codigo} no conecta`);
  return { socket, ofertas };
}

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  if (!/localhost|127\.0\.0\.1/.test(BASE)) {
    console.error(`Esta prueba cambia el despacho: es para una API de desarrollo, no para ${BASE}.`);
    process.exit(1);
  }
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-movil@sogataxi.local', 'Prueba Móvil', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  await db.query(
    `insert into roles (key, name, permissions) values ('e2e_solo_crea', 'Prueba: solo crea', '["carreras.crear"]'::jsonb) on conflict (key) do update set permissions = excluded.permissions`,
  );
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-movil-crea@sogataxi.local', 'Prueba Solo Crea', 'x', 'e2e_solo_crea', true) on conflict (id) do update set role = excluded.role, active = true`,
    [SOLO_CREA],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    SOLO_CREA,
    createHash('sha256').update(SESION_SOLO_CREA, 'utf8').digest('hex'),
  ]);
  const ajustesDeAntes = (await llamar('/v1/admin/dispatch', { panel: true })).body;
  const sockets: Socket[] = [];

  try {
    console.log('\n0. Preparación');
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
    await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);
    await db.query(`delete from turnos`);
    const prender = await llamar('/v1/admin/dispatch', {
      method: 'PATCH',
      panel: true,
      body: { ...ajustesDeAntes, turnos: { ...(ajustesDeAntes.turnos as object), turnos: true } },
    });
    assert(prender.status === 200, `los turnos del barrio están prendidos (${prender.status})`, prender.body);
    const plazo = Number(prender.body.turnos.turnoSeg);
    const a = await preparar('9671', 'MVL001');
    const b = await preparar('9672', 'MVL002');
    await alistar(a, SITIO);
    await alistar(b, SITIO);
    await llamar('/v1/driver/turno/entrar', { token: b.token, body: {} });
    await llamar('/v1/driver/turno/entrar', { token: a.token, body: {} });
    const deA = await conectar(a);
    sockets.push(deA.socket);
    const deB = await conectar(b);
    sockets.push(deB.socket);
    const avisos: { kind: string; rideId?: string; message: string }[] = [];
    const oficina = io(`${BASE}/rt`, { extraHeaders: { cookie: `tax_session=${SESION}` }, transports: ['websocket'] });
    sockets.push(oficina);
    oficina.on('alert', (x) => avisos.push(x));
    assert((await hasta(10, async () => oficina.connected)) === true, 'la oficina está conectada');

    const puesto = async (c: Conductor) => (await llamar('/v1/driver/rides/me', { token: c.token })).body.turno?.turno?.puesto as number | undefined;
    const leLlego = (d: typeof deA, rideId: string, segundos: number) => hasta(segundos, async () => d.ofertas.find((o) => o.rideId === rideId));
    const aviso = (rideId: string) => hasta(4, async () => avisos.find((x) => x.kind === 'movil_no_tomo' && x.rideId === rideId));
    const libre = (c: Conductor) => hasta(6, async () => {
      await ubicar(c, SITIO);
      return (await llamar('/v1/driver/rides/me', { token: c.token })).body.activeRide === null;
    });
    assert((await puesto(b)) === 1 && (await puesto(a)) === 2, 'el escogido es el segundo de la cola, no el primero');

    console.log('\n1. Le llega solo a él, y la acepta');
    const r1 = (await crear({ movil: a.id })).body.id as string;
    const o1 = await leLlego(deA, r1, 6);
    assert(Boolean(o1), 'le llega la oferta');
    const falta = o1 ? (Date.parse(o1.expiresAt) - Date.now()) / 1000 : 0;
    assert(falta > plazo - 3 && falta <= plazo + 0.5, `con el mismo plazo de las demás (${falta.toFixed(1)} de ${plazo} s)`);
    await esperar(1500);
    assert(!deB.ofertas.some((o) => o.rideId === r1), 'y al primero de la cola no');
    const antes = (await db.query<{ status: string }>(`select status from rides where id = $1`, [r1])).rows[0]?.status;
    assert(antes === 'NOTIFIED', `no queda asignada hasta que acepte (${antes})`);
    const acepta = await llamar(`/v1/driver/rides/${r1}/accept`, { method: 'POST', token: a.token });
    assert(acepta.status < 400, `la acepta (${acepta.status})`, acepta.body);
    const suya = (await db.query<{ status: string; driver_id: string }>(`select status, driver_id from rides where id = $1`, [r1])).rows[0];
    assert(suya?.status === 'ASSIGNED' && suya.driver_id === a.id, 'y es suya', suya);
    assert(!avisos.some((x) => x.rideId === r1), 'sin aviso a la oficina');
    await cancelar(r1);
    await libre(a);
    if ((await puesto(a)) === undefined) await llamar('/v1/driver/turno/entrar', { token: a.token, body: {} });
    assert((await puesto(a)) === 2, 'vuelve a la cola para lo que sigue', await puesto(a));

    console.log('\n2. La rechaza');
    const r2 = (await crear({ movil: a.id })).body.id as string;
    assert(Boolean(await leLlego(deA, r2, 6)), 'le llega');
    await llamar(`/v1/driver/rides/${r2}/reject`, { method: 'POST', token: a.token });
    const o2 = await leLlego(deB, r2, 4);
    assert(Boolean(o2?.turno), 'sigue de una vez con el turno del barrio', o2);
    assert(/móvil MVL001 no aceptó/.test((await aviso(r2))?.message ?? ''), `la oficina lo sabe: «${(await aviso(r2))?.message}»`);
    assert((await puesto(a)) === 2, 'no pierde su puesto');
    const sancion = (await db.query<{ s: boolean }>(`select coalesce(suspendido_hasta > now(), false) as s from drivers where id = $1`, [a.id])).rows[0]?.s;
    assert(sancion === false, 'ni queda sancionado');
    await cancelar(r2);
    await libre(b);

    console.log('\n3. No contesta');
    const r3 = (await crear({ movil: a.id })).body.id as string;
    assert(Boolean(await leLlego(deA, r3, 6)), 'le llega');
    assert(!(await leLlego(deB, r3, plazo - 3)), 'mientras tanto no le suena a nadie más');
    assert(Boolean(await leLlego(deB, r3, 9)), 'al vencerse, sigue con el turno del barrio');
    assert(/no contestó/.test((await aviso(r3))?.message ?? ''), `la oficina lo sabe: «${(await aviso(r3))?.message}»`);
    assert((await puesto(a)) === 2, 'no pierde su puesto');
    await cancelar(r3);
    await libre(b);

    console.log('\n4. Cambia la dirección con la oferta en pantalla');
    const r4 = (await crear({ movil: a.id })).body.id as string;
    assert(Boolean(await leLlego(deA, r4, 6)), 'le llega');
    deA.ofertas.length = 0;
    const cambio = await llamar(`/v1/rides/${r4}/address`, {
      method: 'PATCH',
      body: { pickup: { text: 'Otro punto de la prueba de móvil', point: { lat: CLIENTE.lat + 0.0005, lng: CLIENTE.lng } } },
    });
    assert(cambio.status < 400, `se corrige el punto (${cambio.status})`, cambio.body);
    assert(Boolean(await leLlego(deA, r4, 6)), 'se le ofrece otra vez a él');
    assert(!deB.ofertas.some((o) => o.rideId === r4) && !avisos.some((x) => x.rideId === r4), 'y no a otro, ni con aviso a la oficina');
    await cancelar(r4);
    await libre(a);

    console.log('\n5. Dos taxis');
    const dos = await crear({ movil: a.id, cantidad: 2 });
    const [primera, segunda] = (dos.body.rides ?? []) as Cuerpo[];
    assert(Boolean(primera && segunda), 'salen las dos', dos.body);
    assert(Boolean(await leLlego(deA, primera?.id, 6)), 'la primera es para él');
    assert(Boolean(await leLlego(deB, segunda?.id, 6)), 'y la otra busca como siempre');
    await cancelar(primera?.id);
    await cancelar(segunda?.id);
    await libre(a);
    await libre(b);

    console.log('\n6. Está en pausa');
    await llamar('/v1/driver/turno/entrar', { token: b.token, body: {} });
    const pausa = await llamar('/v1/driver/shift/pause', { token: a.token, body: {} });
    assert(pausa.status < 400, `el conductor se pone en pausa (${pausa.status})`, pausa.body);
    const r6 = (await crear({ movil: a.id })).body.id as string;
    assert(Boolean(await leLlego(deB, r6, 4)), 'sigue de una vez con los demás');
    assert(/en pausa/.test((await aviso(r6))?.message ?? ''), `la oficina sabe por qué: «${(await aviso(r6))?.message}»`);
    assert(!deA.ofertas.some((o) => o.rideId === r6), 'y a él no le suena');
    const registro = (await db.query<{ wave_log: Cuerpo[] }>(`select wave_log from rides where id = $1`, [r6])).rows[0]?.wave_log ?? [];
    assert(registro[0]?.etapa === 'movil' && registro[0].candidates === 0, 'y queda en el detalle de la carrera', registro[0]);
    await cancelar(r6);

    await llamar('/v1/driver/shift/resume', { method: 'POST', token: a.token });
    assert((await libre(a)) === true, 'el conductor vuelve de la pausa');

    console.log('\n7. Acepta en el último instante');
    const r7 = (await crear({ movil: a.id })).body.id as string;
    const o7 = await leLlego(deA, r7, 6);
    await esperar(Math.max(0, Date.parse(o7?.expiresAt ?? '') - Date.now() - 60));
    const justo = await llamar(`/v1/driver/rides/${r7}/accept`, { method: 'POST', token: a.token });
    assert(justo.status < 400, `la acepta al filo del plazo (${justo.status})`, justo.body);
    await esperar(4000);
    assert(!avisos.some((x) => x.rideId === r7), 'la oficina no recibe un aviso falso');
    assert(!deB.ofertas.some((o) => o.rideId === r7), 'y no se le ofrece a nadie más');
    await cancelar(r7);
    await libre(a);

    console.log('\n8. La oficina escoge el mismo móvil para dos carreras');
    const r8 = (await crear({ movil: a.id })).body.id as string;
    assert(Boolean(await leLlego(deA, r8, 6)), 'le llega la primera');
    const r9 = (await crear({ movil: a.id })).body.id as string;
    assert(/oferta de otro cliente/.test((await aviso(r9))?.message ?? ''), `de la segunda la oficina sabe por qué: «${(await aviso(r9))?.message}»`);
    assert(!deA.ofertas.some((o) => o.rideId === r9), 'y no se le enciman las dos');

    console.log('\n9. La oficina la asigna a otro mientras le suena');
    const otro = await llamar(`/v1/admin/rides/${r8}/assign`, { panel: true, body: { driverId: b.id } });
    assert(otro.status < 400, `la asigna a mano (${otro.status})`, otro.body);
    await esperar((plazo + 3) * 1000);
    assert(!avisos.some((x) => x.rideId === r8), 'sin aviso de que el móvil no la tomó');
    const deQuien = (await db.query<{ status: string; driver_id: string }>(`select status, driver_id from rides where id = $1`, [r8])).rows[0];
    assert(deQuien?.status === 'ASSIGNED' && deQuien.driver_id === b.id, 'y sigue siendo del que asignó la oficina', deQuien);
    await cancelar(r8);
    await cancelar(r9);

    console.log('\n10. Sin permiso de despachar');
    const niega = await crear({ movil: a.id }, SESION_SOLO_CREA);
    assert(niega.status === 403, `no puede escoger el móvil (${niega.status})`, niega.body);
    const normal = await crear({}, SESION_SOLO_CREA);
    assert(normal.status === 201, `pero sí crear la carrera (${normal.status})`, normal.body);
  } finally {
    console.log('\nLimpieza');
    await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: ajustesDeAntes }).catch(() => undefined);
    for (const s of sockets) s.disconnect();
    for (const id of carreras) await cancelar(id).catch(() => undefined);
    const ids = flota.map((c) => c.id);
    for (const c of flota) await llamar('/v1/driver/shift/close', { token: c.token, body: {} }).catch(() => undefined);
    await db.query(`delete from turnos where driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update drivers set status = 'OFF_SHIFT', active = false where id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`delete from sessions where user_id = any($1)`, [[USUARIO, SOLO_CREA]]).catch(() => undefined);
    // Un usuario activo de más ocupa uno de los cupos de la oficina, y el rol sobraría en la lista.
    await db.query(`update users set active = false, role = 'operador' where id = $1`, [SOLO_CREA]).catch(() => undefined);
    await db.query(`delete from roles where key = 'e2e_solo_crea'`).catch(() => undefined);
    await db.end();
  }

  console.log(fallos === 0 ? '\n✓ El móvil escogido tiene que aceptar, y si no la toma se busca otro\n' : `\n✗ ${fallos} comprobaciones fallaron\n`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('\nLa prueba se cayó:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
