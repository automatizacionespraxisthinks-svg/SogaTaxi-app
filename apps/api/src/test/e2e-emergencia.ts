import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { Point } from '@tax/shared';

/**
 * La campana de emergencia de punta a punta (etapa 4 del plan de arranque),
 * contra la API en marcha. Una regla aprobada, un caso:
 *
 *  - solo el conductor la activa, y la respuesta no dice nada;
 *  - oprimirla varias veces, o reintentar sin señal, abre una sola alerta;
 *  - la oficina la ve con conductor, placa, ubicación y carrera;
 *  - mientras esté abierta no recibe servicios, ni por despacho ni a mano;
 *  - no pierde su puesto en la cola ni queda sancionado;
 *  - se cierra diciendo qué pasó, y vuelve a recibir servicios.
 *
 * Deja el despacho como estaba y a sus conductores inactivos.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-emergencia.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SESION = `token-e2e-emergencia-${randomUUID()}`;
const USUARIO = '01a20000-0000-7000-8000-0000000e0e01';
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
    [randomUUID(), codigo, `Alerta ${codigo}`, `+57318${codigo}111`, pinHash],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3
     on conflict do nothing`,
    [randomUUID(), placa, codigo],
  );
  const acceso = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba de emergencia', install: `emergencia-${codigo}` } });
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
    body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: 'Punto de la prueba de emergencia', point: punto }, passengers: 1 },
  });
  if (r.status >= 400) throw new Error(`No se creó la carrera (${r.status} ${JSON.stringify(r.body).slice(0, 200)})`);
  carreras.push(r.body.id as string);
  return r.body.id as string;
}

const ofertaDe = async (rideId: string, c: Conductor) =>
  (await db.query<{ id: string; response: string }>(`select id, response from ride_offers where ride_id = $1 and driver_id = $2 order by sent_at desc limit 1`, [rideId, c.id])).rows[0];
const conductorEnBase = async (c: Conductor) =>
  (await db.query<{ status: string; en_emergencia: boolean; suspendido: boolean }>(
    `select status, en_emergencia, (suspendido_hasta is not null and suspendido_hasta > now()) as suspendido from drivers where id = $1`,
    [c.id],
  )).rows[0]!;
const abiertas = async () => (await llamar('/v1/admin/emergencias', { panel: true })).body as unknown as Cuerpo[];
const cancelar = (rideId: string) => llamar(`/v1/rides/${rideId}/cancel`, { body: { reason: 'Prueba de emergencia' } });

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
     values ($1, 'e2e-emergencia@sogataxi.local', 'Prueba Emergencia', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  const ajustesDeAntes = (await llamar('/v1/admin/dispatch', { panel: true })).body;
  let sostener: ReturnType<typeof setInterval> | undefined;

  try {
    console.log('\n0. Preparación');
    // Nada abierto de corridas anteriores, y nadie más en turno: cambiarían a quién se le ofrece.
    await db.query(`update emergencias set cerrada_at = now(), resultado = 'sin_querer', nota = 'Limpieza de la prueba', cerrada_por = 'Prueba' where cerrada_at is null and driver_id in (select id from drivers where es_prueba)`);
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
    await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);
    await db.query(`delete from turnos`);
    const a = await preparar('9651', 'EMG001');
    const b = await preparar('9652', 'EMG002');
    await alistar(a, SITIO);
    await alistar(b, SITIO);
    sostener = setInterval(() => {
      for (const c of flota) void ubicar(c, SITIO).catch(() => undefined);
    }, 15_000);
    assert((await abiertas()).length === 0, 'no hay emergencias abiertas al empezar');

    console.log('\n1. Quién puede');
    const sinNadie = await llamar('/v1/driver/avisos/campana', { anonimo: true, body: {} });
    assert(sinNadie.status === 401, `sin sesión de conductor no se activa (${sinNadie.status})`);
    const panelSinSesion = await llamar('/v1/admin/emergencias', { anonimo: true });
    assert(panelSinSesion.status === 401, `y sin sesión de oficina no se ven (${panelSinSesion.status})`);
    const conClave = await llamar('/v1/admin/emergencias');
    assert(conClave.status === 401, `ni con la clave de n8n (${conClave.status})`);

    console.log('\n2. El conductor la oprime');
    const clave = randomUUID();
    const oprime = await llamar('/v1/driver/avisos/campana', { token: a.token, body: { clave, point: SITIO, haceSeg: 0 } });
    assert(oprime.status === 204 && oprime.texto === '', `la respuesta va vacía: no le dice nada al teléfono (${oprime.status})`, oprime.body);
    const yo = await llamar('/v1/driver/rides/me', { token: a.token });
    assert(yo.body.campana === true, 'y su sesión sabe que el aviso llegó', { campana: yo.body.campana });
    const dice = /.{0,60}emergenc.{0,40}/i.exec(JSON.stringify(yo.body));
    assert(dice === null, 'sin que la palabra «emergencia» viaje al teléfono', dice?.[0]);
    let lista = await abiertas();
    const e1 = lista[0];
    assert(lista.length === 1 && e1?.conductor?.id === a.id, 'la oficina la ve', lista);
    assert(e1?.placa === a.placa && e1?.movil && e1?.conductor?.nombre === `Alerta ${a.codigo}`, 'con el conductor, el móvil y la placa', e1);
    assert(e1?.ubicacion?.barrio === 'El Sol' && Math.abs(e1.ubicacion.lat - SITIO.lat) < 0.001, 'con la ubicación y el barrio', e1?.ubicacion);
    assert(e1?.atendidaPor === null && e1?.carrera === null, 'sonando: nadie la atiende todavía, y sin carrera', e1);
    const bitacora = await db.query(`select 1 from audit_log where entity = 'emergencias' and entity_id = $1 and action = 'Oprimió la campana de emergencia'`, [e1?.id]);
    assert(bitacora.rowCount === 1, 'y queda en la bitácora');

    console.log('\n3. Una sola alerta');
    const otraVez = await llamar('/v1/driver/avisos/campana', { token: a.token, body: { clave, point: SITIO } });
    const yOtra = await llamar('/v1/driver/avisos/campana', { token: a.token, body: { clave: randomUUID() } });
    assert(otraVez.status === 204 && yOtra.status === 204, 'reintentar y volver a oprimir responde igual');
    assert((await abiertas()).length === 1, 'y sigue habiendo una sola');
    const malArmado = await llamar('/v1/driver/avisos/campana', { token: b.token, crudo: '{"point":{"lat":"x"},"haceSeg":-4}' });
    assert(malArmado.status === 204 && (await abiertas()).length === 2, `un cuerpo mal armado igual activa la alerta (${malArmado.status})`);
    const deB = (await abiertas()).find((x) => x.conductor.id === b.id);
    assert(deB?.ubicacion?.barrio === 'El Sol', 'con la última ubicación que se le conocía', deB?.ubicacion);
    const cierraB = await llamar(`/v1/admin/emergencias/${deB?.id}/cerrar`, { panel: true, body: { resultado: 'sin_querer', nota: 'La oprimió probando.' } });
    assert(cierraB.status === 204 && !(await conductorEnBase(b)).en_emergencia, `se cierra como «sin querer» (${cierraB.status})`);

    console.log('\n4. No recibe servicios');
    await llamar('/v1/driver/shift/close', { token: b.token, body: {} });
    const r1 = await pedir(CLIENTE);
    await esperar(4000);
    assert((await ofertaDe(r1, a)) === undefined, 'una carrera a 40 metros no se le ofrece');
    const aMano = await llamar(`/v1/admin/rides/${r1}/assign`, { panel: true, body: { driverId: a.id } });
    assert(aMano.status >= 400 && aMano.body.code === 'DRIVER_BUSY', `y tampoco se le puede asignar a mano (${aMano.status} ${aMano.body.code})`, aMano.body);
    assert((await conductorEnBase(a)).status === 'AVAILABLE', 'su estado no cambia: sigue disponible para la oficina');
    await cancelar(r1);

    console.log('\n5. La oficina la atiende y la cierra');
    const atiende = await llamar(`/v1/admin/emergencias/${e1?.id}/atender`, { panel: true, body: {} });
    assert(atiende.status < 300 && atiende.body.atendidaPor === 'Prueba Emergencia', `queda a nombre de quien la atiende (${atiende.status})`, atiende.body);
    const sinNota = await llamar(`/v1/admin/emergencias/${e1?.id}/cerrar`, { panel: true, body: { resultado: 'real', nota: '  ' } });
    assert(sinNota.status === 400, `no se cierra sin contar qué pasó (${sinNota.status})`);
    const sinResultado = await llamar(`/v1/admin/emergencias/${e1?.id}/cerrar`, { panel: true, body: { nota: 'Algo' } });
    assert(sinResultado.status === 400 && (await abiertas()).length === 1, `ni sin decir si fue real (${sinResultado.status})`);
    const cierra = await llamar(`/v1/admin/emergencias/${e1?.id}/cerrar`, { panel: true, body: { resultado: 'real', nota: 'Intento de atraco; llegó la policía.' } });
    assert(cierra.status === 204 && (await abiertas()).length === 0, `se cierra con resultado y nota (${cierra.status})`);
    const guardada = (await db.query<{ resultado: string; nota: string; cerrada_por: string }>(`select resultado, nota, cerrada_por from emergencias where id = $1`, [e1?.id])).rows[0];
    assert(guardada?.resultado === 'real' && guardada.cerrada_por === 'Prueba Emergencia' && guardada.nota.includes('atraco'), 'y queda guardado quién la cerró y qué pasó', guardada);
    const otraCierre = await llamar(`/v1/admin/emergencias/${e1?.id}/cerrar`, { panel: true, body: { resultado: 'real', nota: 'Otra vez' } });
    assert(otraCierre.status === 404, `cerrarla dos veces no hace nada (${otraCierre.status})`);
    assert((await llamar('/v1/driver/rides/me', { token: a.token })).body.campana === false, 'el teléfono deja de tenerla abierta');
    const r2 = await pedir(CLIENTE);
    const vuelve = await hasta(8, () => ofertaDe(r2, a));
    assert(vuelve !== null, 'y vuelve a recibir servicios');

    console.log('\n6. Con una carrera encima');
    const acepta = await llamar(`/v1/driver/rides/${r2}/accept`, { token: a.token, body: {} });
    assert(acepta.status < 300, `acepta la carrera (${acepta.status})`, acepta.body);
    await llamar('/v1/driver/avisos/campana', { token: a.token, body: { clave: randomUUID(), haceSeg: 90 } });
    lista = await abiertas();
    assert(lista.length === 1 && lista[0]?.carrera?.id === r2, 'la alerta dice qué carrera lleva', lista[0]?.carrera);
    assert(Date.now() - new Date(lista[0]?.desde).getTime() > 80_000, 'y si estuvo sin señal, cuenta desde que la oprimió', lista[0]?.desde);
    const suelta = await llamar(`/v1/driver/rides/${r2}/cancel`, { token: a.token, body: { motivo: 'otro', detalle: 'Prueba de la campana' } });
    assert(suelta.status < 300 && !(await conductorEnBase(a)).suspendido, `si suelta la carrera no queda sancionado (${suelta.status})`, suelta.body);
    await cancelar(r2);
    await llamar(`/v1/admin/emergencias/${lista[0]?.id}/cerrar`, { panel: true, body: { resultado: 'real', nota: 'Cierre de la prueba.' } });

    console.log('\n7. En la cola: ni pierde el puesto ni queda sancionado');
    const prender = await llamar('/v1/admin/dispatch', {
      method: 'PATCH',
      panel: true,
      body: { ...ajustesDeAntes, turnos: { ...(ajustesDeAntes.turnos as object), turnos: true } },
    });
    assert(prender.status === 200, `se prenden los turnos del barrio (${prender.status})`, prender.body);
    await alistar(a, SITIO);
    const entra = await llamar('/v1/driver/turno/entrar', { token: a.token, body: {} });
    assert(entra.body.turno?.puesto === 1, 'se enturna de primero en su barrio', entra.body);
    await llamar('/v1/driver/avisos/campana', { token: a.token, body: { clave: randomUUID(), point: SITIO } });
    const r3 = await pedir(CLIENTE);
    await esperar(5000);
    assert((await ofertaDe(r3, a)) === undefined, 'su turno no lo llama mientras esté abierta');
    const sigue = await llamar('/v1/driver/turno', { token: a.token });
    assert(sigue.body.turno?.puesto === 1 && !(await conductorEnBase(a)).suspendido, 'conserva el puesto 1 y no queda en pausa', sigue.body.turno);
    await cancelar(r3);
    const ultima = (await abiertas())[0];
    await llamar(`/v1/admin/emergencias/${ultima?.id}/cerrar`, { panel: true, body: { resultado: 'sin_querer', nota: 'Cierre de la prueba.' } });
    const r4 = await pedir(CLIENTE);
    const leToca = await hasta(8, () => ofertaDe(r4, a));
    assert(leToca !== null, 'cerrada la emergencia, el siguiente servicio del barrio es suyo');
    await cancelar(r4);
  } finally {
    if (sostener) clearInterval(sostener);
    console.log('\nLimpieza');
    await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: ajustesDeAntes }).catch(() => undefined);
    for (const id of carreras) await cancelar(id).catch(() => undefined);
    const ids = flota.map((c) => c.id);
    for (const c of flota) await llamar('/v1/driver/shift/close', { token: c.token, body: {} }).catch(() => undefined);
    await db.query(`update emergencias set cerrada_at = now(), resultado = 'sin_querer', nota = 'Limpieza de la prueba', cerrada_por = 'Prueba' where cerrada_at is null and driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`delete from turnos where driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`update drivers set status = 'OFF_SHIFT', active = false, en_emergencia = false, suspendido_hasta = null, motivo_suspension = null where id = any($1)`, [ids]).catch(() => undefined);
    await db.query(`delete from sessions where user_id = $1`, [USUARIO]).catch(() => undefined);
    await db.end();
  }

  console.log(fallos === 0 ? '\n✓ La campana de emergencia cumple las reglas\n' : `\n✗ ${fallos} comprobaciones fallaron\n`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('\nLa prueba se cayó:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
