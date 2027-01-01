import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { io } from 'socket.io-client';
import { haversineKm, type Point } from '@tax/shared';
import { Barrios, type DatosDeBarrios } from '../modules/pricing/barrios';
import { Colas, type Cola } from '../modules/fleet/colas';

/**
 * El despacho por turnos de punta a punta (etapa 2 del plan de arranque),
 * contra la API en marcha. Una regla aprobada, un caso:
 *
 *  - enturnarse solo dentro de un barrio, y en una sola cola;
 *  - la carrera del barrio va primero al turno 1, y a nadie más;
 *  - quien no acepta su turno sale de la cola y queda en pausa;
 *  - a quien no le llegó la oferta se le salta sin sanción y conserva el puesto;
 *  - pasados los turnos que se llaman, va por cercanía a todos, y gana uno solo;
 *  - si el cliente o la oficina cancelan, el conductor recupera su puesto;
 *  - el que está al lado del cliente va antes que la cola;
 *  - un taxi no tiene dos ofertas a la vez;
 *  - la oficina puede sacar a alguien de la cola, sin sanción;
 *  - quien sale del barrio conserva el puesto unos minutos y luego sale;
 *  - sin taxi, la carrera se cierra sola a los minutos de «seguir buscando»;
 *  - con el regreso de emergencia vuelve el despacho de siempre.
 *
 * Deja los ajustes del despacho como estaban y a sus conductores inactivos.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-turnos.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SESION = `token-e2e-turnos-${randomUUID()}`;
const USUARIO = '01a20000-0000-7000-8000-0000000c01a5';
const PIN = 'SG4821';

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
  o: { method?: string; body?: unknown; panel?: boolean; token?: string } = {},
): Promise<{ status: number; body: Cuerpo }> {
  const cabeceras: Record<string, string> = {};
  if (o.body !== undefined) cabeceras['content-type'] = 'application/json';
  if (o.token) cabeceras.authorization = `Bearer ${o.token}`;
  else if (o.panel) cabeceras.cookie = `tax_session=${SESION}`;
  else cabeceras['x-api-key'] = API_KEY!;
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers: cabeceras,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const texto = await r.text();
  let body: Cuerpo = {};
  try {
    body = texto ? (JSON.parse(texto) as Cuerpo) : {};
  } catch {
    body = { crudo: texto.slice(0, 200) };
  }
  return { status: r.status, body };
}

const esperar = (ms: number) => new Promise((listo) => setTimeout(listo, ms));

/** Repite `mirar` hasta que devuelva algo o pasen los segundos. */
async function hasta<T>(segundos: number, mirar: () => Promise<T | null | undefined | false>): Promise<T | null> {
  const fin = Date.now() + segundos * 1000;
  for (;;) {
    const v = await mirar();
    if (v) return v;
    if (Date.now() > fin) return null;
    await esperar(200);
  }
}

const mover = (p: Point, norteM: number, esteM: number): Point => ({
  lat: p.lat + norteM / 111_320,
  lng: p.lng + esteM / (111_320 * Math.cos((p.lat * Math.PI) / 180)),
});

/* ------------------------------------------------------------ conductores */

interface Conductor {
  codigo: string;
  placa: string;
  id: string;
  token: string;
  punto: Point | null;
}

let db: Pool;
let redis: Redis;
const flota: Conductor[] = [];

async function prepararFlota(cuantos: number): Promise<void> {
  const base = await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  const pinHash = base.rows[0]?.pin_hash;
  if (!pinHash) throw new Error('No existe el conductor 101: ¿falta sembrar la base?');
  for (let i = 0; i < cuantos; i += 1) {
    const codigo = String(9601 + i);
    const placa = `TRN${String(i + 1).padStart(3, '0')}`;
    await db.query(
      `insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) where eliminado_at is null do nothing`,
      [randomUUID(), placa],
    );
    await db.query(
      `insert into drivers (id, code, name, phone, pin_hash, es_prueba)
       values ($1, $2, $3, $4, $5, true)
       on conflict (code) do update
         set active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, motivo_suspension = null, pin_hash = excluded.pin_hash`,
      [randomUUID(), codigo, `Turnos ${codigo}`, `+57318${codigo}000`, pinHash],
    );
    await db.query(
      `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
       select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3
       on conflict do nothing`,
      [randomUUID(), placa, codigo],
    );
    const acceso = await llamar('/v1/auth/driver', {
      body: { code: codigo, pin: PIN, device: 'prueba de turnos', install: `turnos-${codigo}` },
    });
    const id = (await db.query<{ id: string }>(`select id from drivers where code = $1`, [codigo])).rows[0]!.id;
    if (!acceso.body.token) throw new Error(`El conductor ${codigo} no pudo entrar (${acceso.status})`);
    flota.push({ codigo, placa, id, token: acceso.body.token as string, punto: null });
  }
}

/** Deja al conductor en turno, disponible, sin sanción ni cola, parado en `punto` (o sin ubicación). */
async function alistar(c: Conductor, punto: Point | null): Promise<void> {
  await db.query(`update drivers set suspendido_hasta = null, motivo_suspension = null where id = $1`, [c.id]);
  await llamar('/v1/driver/shift/close', { token: c.token, body: {} });
  c.punto = null;
  if (!punto) return;
  const abrir = await llamar('/v1/driver/shift/open', { token: c.token, body: { plate: c.placa } });
  if (abrir.status >= 400) throw new Error(`El conductor ${c.codigo} no pudo abrir turno (${abrir.status} ${abrir.body.code})`);
  await ubicar(c, punto);
}

async function ubicar(c: Conductor, punto: Point): Promise<void> {
  c.punto = punto;
  const r = await llamar('/v1/driver/position', { token: c.token, body: { point: punto } });
  if (r.status >= 400) throw new Error(`El conductor ${c.codigo} no pudo mandar su ubicación (${r.status})`);
}

const turnoDe = async (c: Conductor) => (await llamar('/v1/driver/turno', { token: c.token })).body;
const entrar = (c: Conductor) => llamar('/v1/driver/turno/entrar', { token: c.token, body: {} });

/* --------------------------------------------------------------- carreras */

const carreras: string[] = [];

async function pedir(punto: Point): Promise<string> {
  const r = await llamar('/v1/rides', {
    body: {
      customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      pickup: { text: 'Punto de la prueba de turnos', point: punto },
      passengers: 1,
    },
  });
  if (r.status >= 400) throw new Error(`No se creó la carrera (${r.status} ${JSON.stringify(r.body).slice(0, 200)})`);
  carreras.push(r.body.id as string);
  return r.body.id as string;
}

interface Oferta {
  id: string;
  driver_id: string;
  wave: number;
  response: string;
  de_turno: string | null;
  recordatorios: number;
}

async function ofertasDe(rideId: string): Promise<Oferta[]> {
  const r = await db.query<Oferta>(
    `select id, driver_id, wave, response, de_turno, recordatorios from ride_offers where ride_id = $1 order by sent_at, id`,
    [rideId],
  );
  return r.rows;
}

/** Espera la oferta pendiente de un conductor en una carrera. */
const ofertaViva = (rideId: string, c: Conductor, segundos = 8) =>
  hasta(segundos, async () => (await ofertasDe(rideId)).find((o) => o.driver_id === c.id && o.response === 'pending'));

/** Lo que hace el teléfono al recibir la oferta: confirma que le llegó. */
const acusar = (oferta: Oferta) => db.query(`update ride_offers set recibida_at = now() where id = $1`, [oferta.id]);

const carrera = async (rideId: string) =>
  (await db.query<{ status: string; driver_id: string | null; cancel_code: string | null; cola_id: string | null; despacho_turnos: Cuerpo | null; wave_log: Cuerpo[] }>(
    `select status, driver_id, cancel_code, cola_id, despacho_turnos, wave_log from rides where id = $1`,
    [rideId],
  )).rows[0]!;

async function cancelarLasAbiertas(): Promise<void> {
  const abiertas = await db.query<{ id: string }>(
    `select id from rides where status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS','UNASSIGNED')`,
  );
  for (const { id } of abiertas.rows) await llamar(`/v1/rides/${id}/cancel`, { body: { reason: 'Limpieza de la prueba de turnos' } });
  // Una corrida anterior que se cayó pudo dejar a un conductor de esta prueba con el cliente a bordo: eso no se cancela, se cierra.
  await db.query(
    `update rides set status = 'COMPLETED', finished_at = now()
      where status = 'IN_PROGRESS' and driver_id in (select id from drivers where es_prueba and code like '96__')`,
  );
}

/* ------------------------------------------------------------------ prueba */

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  if (!/localhost|127\.0\.0\.1/.test(BASE)) {
    console.error(`Esta prueba cambia los ajustes del despacho: es para una API de desarrollo, no para ${BASE}.`);
    process.exit(1);
  }
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379', { keyPrefix: 'tax:' });

  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-turnos@sogataxi.local', 'Prueba Turnos', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [USUARIO, createHash('sha256').update(SESION, 'utf8').digest('hex')],
  );

  // Dos barrios del plano, a más de un kilómetro uno del otro, y un punto dentro de cada uno.
  const datos = JSON.parse(readFileSync(join(__dirname, '..', '..', 'datos', 'barrios-sogamoso.json'), 'utf8')) as DatosDeBarrios;
  const colas = new Colas(new Barrios(datos), datos.barrios.filter((b) => !b.aproximado).map((b) => b.nombre));
  const conSitio = colas
    .todas()
    .filter((c) => c.tipo === 'barrio')
    .map((cola) => {
      const centro = colas.centroDe(cola.id);
      if (!centro || colas.colaDe(centro)?.id !== cola.id) return null;
      // Un segundo punto del mismo barrio, a más de 250 m del centro: ahí pide el cliente.
      for (const [n, e] of [[300, 0], [-300, 0], [0, 300], [0, -300], [220, 220], [-220, -220]] as const) {
        const otro = mover(centro, n, e);
        if (colas.colaDe(otro)?.id === cola.id) return { cola, centro, cliente: otro };
      }
      return null;
    })
    .filter((x): x is { cola: Cola; centro: Point; cliente: Point } => x !== null);
  const uno = conSitio[0];
  const dos = uno ? conSitio.find((x) => haversineKm(x.centro, uno.cliente) > 1.3 && haversineKm(x.centro, uno.cliente) < 2.5) : undefined;
  if (!uno || !dos) throw new Error('No se hallaron dos barrios que sirvan para la prueba');
  // Fuera de todo barrio y de todo alcance: unos 19 km al norte.
  const LEJOS: Point = { lat: 5.95, lng: -72.9279 };

  /*
   * Los ajustes que había, para dejarlos igual al final. Se guardan también
   * en Redis: si esta prueba se corta a la mitad (se cae la base, se cierra
   * la terminal), la siguiente corrida restaura los de verdad y no los que
   * dejó la prueba a medias.
   */
  const RESPALDO = 'e2e:turnos:ajustes-de-antes';
  const pendiente = await redis.get(RESPALDO);
  const ajustesDeAntes = pendiente ? (JSON.parse(pendiente) as Cuerpo) : (await llamar('/v1/admin/dispatch', { panel: true })).body;
  if (pendiente) console.log('Una corrida anterior se cortó: se restauran los ajustes que había antes de ella.');
  else await redis.set(RESPALDO, JSON.stringify(ajustesDeAntes), 'EX', 7 * 24 * 3600);
  const sostener = setInterval(() => {
    // Los teléfonos siguen reportando: quien calla hace rato cuenta como sin señal.
    for (const c of flota) if (c.punto) void llamar('/v1/driver/position', { token: c.token, body: { point: c.punto } }).catch(() => undefined);
  }, 15_000);

  try {
    console.log('\n0. Preparación');
    await cancelarLasAbiertas();
    // Nadie más en turno: los conductores de otras pruebas cambiarían a quién le toca.
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
    await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);
    await db.query(`delete from turnos`);
    await redis.del('turnos:de');
    await prepararFlota(7);
    const [a, b, c, d, e, f, g] = flota as [Conductor, Conductor, Conductor, Conductor, Conductor, Conductor, Conductor];

    const turnos = {
      alLadoM: 150,
      turnos: true,
      turnoSeg: 5,
      turnosQueSeLlaman: 2,
      esperaFueraMin: 1,
      sancionMin: 30,
      cercaniaPasoM: 1000,
      cercaniaEsperaSeg: 5,
      cercaniaMaxKm: 3,
      seguirBuscandoMin: 1,
    };
    const guardar = await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: { ...ajustesDeAntes, turnos: { ...ajustesDeAntes.turnos, ...turnos } } });
    assert(guardar.status === 200, `los ajustes de turnos se guardan (${guardar.status})`, guardar.body);
    assert(guardar.body.turnos?.motor === undefined, 'y ya no existe el motor: el despacho por turnos es el único', guardar.body.turnos);

    /* ---------------------------------------------------------------- 1 */
    console.log(`\n1. Enturnarse (${uno.cola.nombre})`);
    await alistar(a, uno.centro);
    await alistar(b, mover(uno.centro, 15, 0));
    await alistar(c, mover(uno.centro, 0, 15));
    await alistar(d, LEJOS);
    for (const x of [e, f, g]) await alistar(x, null);
    const antes = await turnoDe(a);
    assert(antes.activos === true && antes.aqui?.id === uno.cola.id && antes.turno === null, 'el conductor ve en qué barrio está y que no tiene turno', antes);
    for (const x of [a, b, c]) await entrar(x);
    const [ta, tb, tc] = [await turnoDe(a), await turnoDe(b), await turnoDe(c)];
    assert(ta.turno?.puesto === 1 && tb.turno?.puesto === 2 && tc.turno?.puesto === 3, `quedan en el orden en que llegaron (${ta.turno?.puesto}, ${tb.turno?.puesto}, ${tc.turno?.puesto})`);
    assert(ta.turno?.de === 3 && ta.turno?.cola === uno.cola.nombre, 'y cada uno ve su puesto y de cuántos');
    const repetido = await entrar(a);
    assert((await turnoDe(a)).turno?.puesto === 1, `enturnarse dos veces no le cambia el puesto (${repetido.status})`);
    const fuera = await entrar(d);
    assert(fuera.status === 409 && fuera.body.code === 'CANNOT_QUEUE', `fuera de todo barrio no se puede enturnar (${fuera.status} ${fuera.body.code})`, fuera.body);
    const lista = await llamar(`/v1/admin/colas/${uno.cola.id}`, { panel: true });
    assert(lista.status === 200 && lista.body.puestos?.length === 3 && lista.body.puestos[0].codigo === a.codigo, 'la oficina ve quién ocupa cada puesto', lista.body);
    const resumen = await llamar('/v1/admin/colas', { panel: true });
    assert(resumen.status === 200 && resumen.body.enturnados === 3, `y el total de enturnados (${resumen.body.enturnados})`, resumen.body);

    /* ---------------------------------------------------------------- 2 */
    console.log('\n2. La carrera del barrio va por turnos');
    const r1 = await pedir(uno.cliente);
    const oa = await ofertaViva(r1, a);
    assert(Boolean(oa) && oa!.de_turno === uno.cola.id && oa!.wave === 2, 'la recibe el turno 1, como oferta de su turno', oa);
    assert((await ofertasDe(r1)).length === 1, 'y nadie más mientras tanto');
    assert((await carrera(r1)).cola_id === uno.cola.id, 'la carrera queda anotada en la cola de su barrio');
    await acusar(oa!);
    // No contesta: a los 5 segundos pasa al turno 2.
    const ob = await ofertaViva(r1, b, 9);
    assert(Boolean(ob) && ob!.de_turno === uno.cola.id, 'como no aceptó, pasa al turno 2');
    const sancionA = (await db.query<{ suspendido_hasta: Date | null; motivo_suspension: string | null; status: string }>(
      `select suspendido_hasta, motivo_suspension, status from drivers where id = $1`, [a.id])).rows[0]!;
    const minutosDeSancion = sancionA.suspendido_hasta ? (sancionA.suspendido_hasta.getTime() - Date.now()) / 60_000 : 0;
    assert(minutosDeSancion > 28 && minutosDeSancion <= 30, `el que no aceptó queda en pausa 30 minutos (${minutosDeSancion.toFixed(1)})`, sancionA);
    assert((sancionA.motivo_suspension ?? '').startsWith('Automática: no aceptó su turno'), `con el motivo dicho (${sancionA.motivo_suspension})`);
    assert((await turnoDe(a)).turno === null, 'y sale de la cola');
    const turnoAbierto = await db.query(`select 1 from driver_shifts where driver_id = $1 and ended_at is null`, [a.id]);
    assert(turnoAbierto.rowCount === 1, 'pero su turno de trabajo sigue abierto: vuelve solo');

    await acusar(ob!);
    const rechazo = await llamar(`/v1/driver/rides/${r1}/reject`, { token: b.token, body: {} });
    assert(rechazo.status < 300, `el turno 2 la rechaza (${rechazo.status})`);
    // Ya se llamaron los dos turnos: sigue la cercanía, sin esperar el reloj.
    const oc = await ofertaViva(r1, c, 4);
    assert(Boolean(oc) && oc!.wave === 3 && oc!.de_turno === null, 'llamados los dos turnos, sigue por cercanía sin esperar', oc);
    assert((await turnoDe(b)).turno === null, 'el que rechazó su turno también sale de la cola');
    assert((await turnoDe(c)).turno?.puesto === 1, 'el que la recibe por cercanía no pierde su turno');
    const aceptar = await llamar(`/v1/driver/rides/${r1}/accept`, { token: c.token, body: {} });
    assert(aceptar.status < 300 && (await carrera(r1)).status === 'ASSIGNED', `y la acepta (${aceptar.status})`, aceptar.body);
    assert((await turnoDe(c)).turno === null, 'con la carrera sale de la cola');
    const registro = (await carrera(r1)).wave_log;
    assert(registro.some((x) => x.etapa === 'turno' && x.puesto === 1) && registro.some((x) => x.etapa === 'cercania'), 'el registro de la carrera cuenta por dónde pasó', registro);

    console.log('\n3. La oficina cancela: recupera el puesto');
    await alistar(e, mover(uno.centro, -15, 0));
    await entrar(e);
    // Un solo aviso en la barra del teléfono (16/12/2026): el de la cancelación, completado con el puesto.
    const socketC = io(`${BASE}/rt`, { transports: ['websocket'], auth: { token: c.token } });
    const avisosC: { evento: string; texto?: string }[] = [];
    socketC.on('driver:aviso', (d: { texto: string }) => avisosC.push({ evento: 'carrera', texto: d.texto }));
    socketC.on('turno:changed', (d: { aviso?: { texto: string } }) => d.aviso && avisosC.push({ evento: 'turno', texto: d.aviso.texto }));
    await new Promise<void>((listo, falla) => {
      socketC.once('connect', () => listo());
      socketC.once('connect_error', falla);
    });
    await llamar(`/v1/rides/${r1}/cancel`, { body: { reason: 'El cliente ya no la necesita' } });
    const vuelve = await hasta(4, async () => {
      const t = await turnoDe(c);
      return t.turno ? t : null;
    });
    assert(vuelve?.turno?.puesto === 1, `vuelve al puesto 1, delante del que llegó después (${vuelve?.turno?.puesto})`, vuelve);
    assert((await turnoDe(e)).turno?.puesto === 2, 'y el otro queda de segundo');
    await hasta(3, async () => (avisosC.length >= 2 ? true : null));
    socketC.disconnect();
    assert(
      avisosC.length === 2 && avisosC.every((a) => a.evento === 'carrera' && a.texto!.includes('canceló la carrera')),
      'los dos avisos son el mismo, el de la carrera: ninguno aparte por el turno',
      avisosC,
    );
    assert(avisosC[1]!.texto!.includes('tu puesto'), `y el segundo dice también su puesto: «${avisosC[1]!.texto}»`);

    /* ---------------------------------------------------------------- 4 */
    console.log('\n4. Al que no le llega la oferta se le salta sin sanción');
    const r2 = await pedir(uno.cliente);
    const oc2 = await ofertaViva(r2, c);
    assert(Boolean(oc2) && oc2!.de_turno === uno.cola.id, 'la recibe el turno 1');
    // Su teléfono no confirma que le llegó.
    const oe = await ofertaViva(r2, e, 9);
    assert(Boolean(oe) && oe!.de_turno === uno.cola.id, 'sin confirmación, pasa al siguiente turno');
    const sinSancion = (await db.query<{ suspendido_hasta: Date | null }>(`select suspendido_hasta from drivers where id = $1`, [c.id])).rows[0]!;
    assert(sinSancion.suspendido_hasta === null, 'al que no le llegó no se le sanciona');
    const guardado = await turnoDe(c);
    assert(guardado.turno?.puesto === 1 && guardado.turno?.conservaHasta, 'y conserva su puesto unos minutos', guardado.turno);
    await ubicar(c, c.punto!);
    assert((await turnoDe(c)).turno?.conservaHasta === null, 'al volver a reportar desde el barrio, sigue en la cola como si nada');
    // Lo que ve la aplicación al abrirse con la oferta viva (etapa 3).
    const yoE = (await llamar('/v1/driver/rides/me', { token: e.token })).body;
    assert(
      yoE.pendingOffer?.porTurnos === true && yoE.pendingOffer?.turno?.cola === uno.cola.nombre && typeof yoE.pendingOffer?.turno?.sancionMin === 'number',
      'la oferta le dice que es su turno, en qué barrio y cuánto pierde si no acepta',
      yoE.pendingOffer && { porTurnos: yoE.pendingOffer.porTurnos, turno: yoE.pendingOffer.turno, barrio: yoE.pendingOffer.barrio },
    );
    assert(yoE.pendingOffer?.barrio === uno.cola.nombre, `y el barrio del cliente, para decirlo en voz alta (${yoE.pendingOffer?.barrio})`);
    assert(yoE.turno?.activos === true && Array.isArray(yoE.turno?.colas), 'y al entrar ya trae su turno y las colas por barrio');
    const aceptaE = await llamar(`/v1/driver/rides/${r2}/accept`, { token: e.token, body: {} });
    assert(aceptaE.status < 300, `el siguiente turno la acepta (${aceptaE.status})`, aceptaE.body);
    await llamar(`/v1/driver/rides/${r2}/arrived`, { token: e.token, body: { point: uno.cliente } });
    const abordo = await llamar(`/v1/driver/rides/${r2}/board`, { token: e.token, body: {} });
    assert(abordo.status < 300, `recoge al cliente (${abordo.status})`, abordo.body);
    await esperar(500);
    const guardados = await db.query(`select 1 from turnos where driver_id = $1`, [e.id]);
    assert(guardados.rowCount === 0, 'con el cliente ya a bordo no se le guarda más el puesto: al terminar se enturna de nuevo');
    // Corregir una dirección (etapa 3, pantalla 4): elige el servicio de hoy y avisa.
    const deHoy = await llamar('/v1/driver/rides/hoy', { token: e.token });
    const suServicio = Array.isArray(deHoy.body) ? (deHoy.body as Cuerpo[]).find((x) => x.rideId === r2) : undefined;
    assert(Boolean(suServicio) && suServicio!.avisada === false, 'el servicio aparece en «servicios de hoy» del conductor', deHoy.body);
    const ajeno = await llamar(`/v1/driver/rides/${r2}/direccion-mal`, { token: c.token, body: {} });
    assert(ajeno.status === 404, `otro conductor no puede avisar de un servicio que no hizo (${ajeno.status})`);
    const avisa = await llamar(`/v1/driver/rides/${r2}/direccion-mal`, { token: e.token, body: {} });
    assert(avisa.status === 204, `avisa que la dirección estaba mal ubicada (${avisa.status})`, avisa.body);
    const enLista = (
      await db.query<{ conductor_aviso: boolean; resuelta_en: Date | null }>(
        `select conductor_aviso, resuelta_en from direcciones_con_problemas where ultima_carrera_id = $1`,
        [r2],
      )
    ).rows[0];
    assert(enLista?.conductor_aviso === true && enLista.resuelta_en === null, 'la dirección queda en la lista de la oficina, marcada «Conductor avisó»', enLista);
    const revisar = (await llamar('/v1/admin/direcciones/por-revisar', { panel: true })).body;
    const listaDeOficina: Cuerpo[] = Array.isArray(revisar) ? (revisar as Cuerpo[]) : (revisar.direcciones ?? revisar.filas ?? []);
    assert(listaDeOficina.some((d) => d.conductorAviso === true && d.ultimaCarrera), 'y la oficina la ve sin esperar a un segundo conductor', revisar);
    const otraVez = (await llamar('/v1/driver/rides/hoy', { token: e.token })).body as Cuerpo[];
    assert(otraVez.find((x) => x.rideId === r2)?.avisada === true, 'y al conductor le sale como ya avisada');
    await db.query(`delete from direcciones_con_problemas where ultima_carrera_id = $1`, [r2]);
    // Sigue con su cliente hasta el final de la prueba (una carrera no se finaliza antes del tiempo mínimo).
    e.punto = null;
    const hoy = (await llamar('/v1/admin/colas', { panel: true })).body.colas?.find((x: Cuerpo) => x.id === uno.cola.id);
    assert(hoy?.serviciosHoy >= 2, `la cola cuenta los servicios de hoy (${hoy?.serviciosHoy})`, hoy);

    /* ---------------------------------------------------------------- 5 */
    console.log('\n5. El que está al lado del cliente va antes que la cola');
    await alistar(f, mover(uno.cliente, 40, 0));
    const r3 = await pedir(uno.cliente);
    const of = await ofertaViva(r3, f);
    assert(Boolean(of) && of!.wave === 1 && of!.de_turno === null, 'la recibe el taxi libre que está a 40 metros', of);
    assert((await ofertasDe(r3)).length === 1, 'y el turno 1 todavía no');
    await llamar(`/v1/driver/rides/${r3}/reject`, { token: f.token, body: {} });
    const oc3 = await ofertaViva(r3, c, 4);
    assert(Boolean(oc3) && oc3!.de_turno === uno.cola.id, 'si la rechaza, sigue el turno 1 sin esperar');
    const sinSancionF = (await db.query<{ suspendido_hasta: Date | null }>(`select suspendido_hasta from drivers where id = $1`, [f.id])).rows[0]!;
    assert(sinSancionF.suspendido_hasta === null, 'rechazar sin estar enturnado no trae sanción');

    /* ---------------------------------------------------------------- 6 */
    console.log('\n6. Un taxi no tiene dos ofertas a la vez');
    const r4 = await pedir(uno.cliente);
    await esperar(2500);
    const deR4 = await ofertasDe(r4);
    assert(!deR4.some((o) => o.driver_id === c.id), 'la segunda carrera no le suena al que ya tiene la primera', deR4);
    const aceptaC = await llamar(`/v1/driver/rides/${r3}/accept`, { token: c.token, body: {} });
    assert(aceptaC.status < 300, `acepta la primera (${aceptaC.status})`, aceptaC.body);
    await llamar(`/v1/rides/${r4}/cancel`, { body: { reason: 'Fin del caso' } });
    await llamar(`/v1/rides/${r3}/cancel`, { body: { reason: 'Fin del caso' } });

    /* ---------------------------------------------------------------- 7 */
    console.log('\n7. Por cercanía la reciben todos, y se la queda uno solo');
    for (const x of [a, b, c, f]) await alistar(x, null);
    await db.query(`delete from turnos`);
    await redis.del('turnos:de');
    // Sin cola en el barrio: cuatro libres a unos 400 m.
    const cerca = [a, b, f, g];
    for (const [i, x] of cerca.entries()) await alistar(x, mover(dos.centro, 400, i * 12));
    const r5 = await pedir(dos.centro);
    const todas = await hasta(6, async () => {
      const o = await ofertasDe(r5);
      return o.filter((x) => x.response === 'pending').length === 4 ? o : null;
    });
    assert(Boolean(todas) && todas!.every((o) => o.wave === 3), 'los cuatro libres del rango la reciben a la vez', await ofertasDe(r5));
    const respuestas = await Promise.all(cerca.map((x) => llamar(`/v1/driver/rides/${r5}/accept`, { token: x.token, body: {} })));
    const ganaron = respuestas.filter((r) => r.status < 300).length;
    assert(ganaron === 1, `aceptan los cuatro en el mismo instante y gana uno solo (${ganaron})`, respuestas.map((r) => r.status));
    const asignadas = await db.query(`select 1 from drivers where status = 'ON_RIDE' and id = any($1)`, [cerca.map((x) => x.id)]);
    assert(asignadas.rowCount === 1, 'y solo ese queda en carrera');
    await llamar(`/v1/rides/${r5}/cancel`, { body: { reason: 'Fin del caso' } });

    /* -------------------------------------------------------------- 7 b */
    console.log('\n7 b. Una sola oferta por taxi, aunque un paso se atrase o Redis se reinicie (01/01/2027)');
    // Nadie más libre: si no, la segunda carrera le suena a otro, que es lo correcto.
    for (const x of flota) await alistar(x, null);
    await alistar(a, mover(dos.centro, 400, 0));
    await alistar(f, mover(dos.centro, 400, 12));
    const primera = await pedir(dos.centro);
    assert(Boolean((await ofertaViva(primera, a)) && (await ofertaViva(primera, f))), 'los dos libres reciben la primera carrera', await ofertasDe(primera));
    // A uno se le venció el apartado y ya lo tomó otra carrera; el del otro se perdió con el reinicio.
    await redis.set(`turnos:oferta:${a.id}`, 'otra-carrera', 'PX', 60_000);
    await redis.del(`turnos:oferta:${f.id}`);
    const segunda = await pedir(dos.centro);
    const cerradaA = await hasta(12, async () => (await ofertasDe(primera)).find((o) => o.driver_id === a.id && o.response === 'expired'));
    assert(Boolean(cerradaA) && cerradaA!.recordatorios === 0, 'a quien ya contesta la de otro cliente no se le alarga la primera: se le quita', await ofertasDe(primera));
    assert((await redis.get(`turnos:oferta:${a.id}`)) === 'otra-carrera', 'y sigue apartado para la otra');
    const sigueF = (await ofertasDe(primera)).find((o) => o.driver_id === f.id);
    assert(sigueF?.response === 'pending' && sigueF.recordatorios >= 1, 'al que no tiene otra sí se le recuerda', sigueF);
    assert((await ofertasDe(segunda)).every((o) => o.driver_id !== f.id && o.driver_id !== a.id), 'y la segunda carrera no le suena a ninguno de los dos mientras tanto', await ofertasDe(segunda));
    await llamar(`/v1/rides/${primera}/cancel`, { body: { reason: 'Fin del caso' } });
    assert(Boolean(await ofertaViva(segunda, f, 20)), 'cuando se libera, la segunda sí le llega', await ofertasDe(segunda));
    await llamar(`/v1/rides/${segunda}/cancel`, { body: { reason: 'Fin del caso' } });
    await redis.del(`turnos:oferta:${a.id}`);

    /* ---------------------------------------------------------------- 8 */
    console.log('\n8. De la cola de otro barrio, solo el de mejor turno; y recordatorios');
    for (const x of [a, b, c, d, f, g]) await alistar(x, null);
    await alistar(a, dos.centro);
    await alistar(b, mover(dos.centro, 12, 0));
    // Uno libre, sin cola, en el mismo sitio: a él sí se le recuerda.
    await alistar(c, mover(dos.centro, -12, 0));
    await entrar(a);
    await entrar(b);
    // El cliente está en el otro barrio, a más de un kilómetro: los alcanza la cercanía.
    const r6 = await pedir(uno.cliente);
    const oa6 = await ofertaViva(r6, a, 12);
    assert(Boolean(oa6) && oa6!.wave === 3 && oa6!.de_turno === null, 'le llega al turno 1 de la otra cola, como oferta de cercanía', await ofertasDe(r6));
    const recordada = await hasta(12, async () => (await ofertasDe(r6)).find((o) => o.driver_id === c.id && o.recordatorios >= 1));
    assert(Boolean(recordada), 'al crecer el rango se le recuerda al libre que no ha respondido');
    const delTurno1 = (await ofertasDe(r6)).find((o) => o.driver_id === a.id);
    assert(delTurno1?.recordatorios === 0, 'al turno 1 de la otra cola no se le recuerda: su oferta dura solo su plazo (12/12/2026)', delTurno1);
    assert(!(await ofertasDe(r6)).some((o) => o.driver_id === b.id), 'al turno 2 de esa cola no se le avisa');
    await llamar(`/v1/rides/${r6}/cancel`, { body: { reason: 'Fin del caso' } });
    await alistar(c, null);
    const sigueA = (await db.query<{ suspendido_hasta: Date | null }>(`select suspendido_hasta from drivers where id = $1`, [a.id])).rows[0]!;
    assert(sigueA.suspendido_hasta === null && (await turnoDe(a)).turno?.puesto === 1, 'no responder una oferta de otro barrio no sanciona ni saca de la cola');

    /* ---------------------------------------------------------------- 9 */
    console.log('\n9. La oficina saca a alguien de la cola');
    const sacar = await llamar(`/v1/admin/colas/conductores/${a.id}/sacar`, { method: 'POST', panel: true, body: {} });
    assert(sacar.status < 300 && sacar.body.puestos?.length === 1 && sacar.body.puestos[0].codigo === b.codigo, `lo saca y la cola se corre (${sacar.status})`, sacar.body);
    const trasSacar = (await db.query<{ suspendido_hasta: Date | null; status: string }>(`select suspendido_hasta, status from drivers where id = $1`, [a.id])).rows[0]!;
    assert(trasSacar.suspendido_hasta === null && trasSacar.status === 'AVAILABLE', 'sin sanción: sigue disponible');
    assert(Boolean(sacar.body.hoy?.some((x: Cuerpo) => x.codigo === a.codigo && x.tipo === 'sacado' && x.actor === 'Prueba Turnos')), 'y queda el registro de quién lo sacó', sacar.body.hoy);

    /* --------------------------------------------------------------- 10 */
    console.log('\n10. Sale del barrio; y una carrera sin taxi se cierra sola (un minuto largo)');
    await ubicar(b, LEJOS);
    const afuera = await turnoDe(b);
    assert(afuera.turno?.puesto === 1 && Boolean(afuera.turno?.conservaHasta), 'al salir del barrio conserva el puesto por un rato', afuera.turno);
    for (const x of [a, c, d, f, g]) await alistar(x, null);
    const r7 = await pedir(uno.cliente);
    await esperar(3000);
    const buscando = await carrera(r7);
    assert(['PENDING', 'NOTIFIED'].includes(buscando.status) && buscando.despacho_turnos?.etapa === 'mas_cercanos', `los rangos vacíos se saltan al instante: en tres segundos ya recorrió hasta el tope (${buscando.despacho_turnos?.etapa})`, buscando.despacho_turnos);
    const lejana = await ofertaViva(r7, b, 1);
    assert(Boolean(lejana) || (await ofertasDe(r7)).some((o) => o.driver_id === b.id && o.wave === 4), 'sin nadie hasta el tope, avisa al más cercano que exista', await ofertasDe(r7));
    const cerrada = await hasta(130, async () => {
      const x = await carrera(r7);
      return x.status === 'CANCELLED' ? x : null;
    });
    assert(cerrada?.cancel_code === 'sin_conductor', `al minuto de seguir buscando se cierra sola (${cerrada?.status} ${cerrada?.cancel_code})`, cerrada);
    const salio = await hasta(30, async () => ((await turnoDe(b)).turno === null ? true : null));
    assert(salio === true, 'y el que no volvió al barrio en el minuto de espera sale de la cola');
    const sinSancionB = (await db.query<{ suspendido_hasta: Date | null }>(`select suspendido_hasta from drivers where id = $1`, [b.id])).rows[0]!;
    assert(sinSancionB.suspendido_hasta === null, 'sin sanción');

    /* ------------------------------------------------------------- 10 b */
    console.log(`\n10 b. El 1 de la cola con una oferta de otro barrio (decisión del 12/12/2026)`);
    await cancelarLasAbiertas();
    await db.query(`delete from turnos`);
    await redis.del('turnos:de');
    await alistar(a, uno.centro);
    await alistar(b, mover(uno.centro, 15, 0));
    for (const x of [c, d, e, f, g]) await alistar(x, null);
    await entrar(a);
    await entrar(b);
    const lejos = await pedir(dos.cliente);
    const deLejos = await ofertaViva(lejos, a, 25);
    assert(Boolean(deLejos) && deLejos!.wave === 3 && deLejos!.de_turno === null, 'la carrera de otro barrio le llega al 1 de la cola por cercanía', deLejos);
    const plazoLejos = (await db.query<{ sent_at: Date; expires_at: Date }>(`select sent_at, expires_at from ride_offers where id = $1`, [deLejos!.id])).rows[0]!;
    const segundosLejos = (plazoLejos.expires_at.getTime() - plazoLejos.sent_at.getTime()) / 1000;
    assert(Math.abs(segundosLejos - turnos.cercaniaEsperaSeg) < 0.5, `y la tiene solo su plazo, sin alargarse toda la vuelta (${segundosLejos.toFixed(1)} s)`);
    const mientras = await pedir(uno.cliente);
    const alDos = await ofertaViva(mientras, b, 8);
    assert(Boolean(alDos) && alDos!.de_turno === uno.cola.id, 'una de su barrio que entra mientras la tiene pasa al 2', alDos);
    await llamar(`/v1/rides/${mientras}/cancel`, { body: { reason: 'Fin del caso' } });
    // No la contesta: pasados su plazo y la gracia de la red, vuelve a ser el primero que se llama.
    await new Promise((r) => setTimeout(r, Math.max(0, plazoLejos.expires_at.getTime() + 3_500 - Date.now())));
    const despues = await pedir(uno.cliente);
    const alUno = await ofertaViva(despues, a, 8);
    assert(Boolean(alUno) && alUno!.de_turno === uno.cola.id, 'si no la contesta, la siguiente de su barrio vuelve a ser suya', alUno);
    const sinSancionA = (await db.query<{ suspendido_hasta: Date | null }>(`select suspendido_hasta from drivers where id = $1`, [a.id])).rows[0]!;
    assert(sinSancionA.suspendido_hasta === null && (await turnoDe(a)).turno?.puesto === 1, 'sin sanción y sin perder el puesto');
    await llamar(`/v1/rides/${despues}/cancel`, { body: { reason: 'Fin del caso' } });
    await llamar(`/v1/rides/${lejos}/cancel`, { body: { reason: 'Fin del caso' } });

    /* --------------------------------------------------------------- 11 */
    console.log('\n11. Apagar los turnos del barrio');
    await alistar(a, uno.centro);
    await entrar(a);
    const sinTurnos = { ...ajustesDeAntes, turnos: { ...ajustesDeAntes.turnos, ...turnos, turnos: false } };
    const noAdmin = await llamar('/v1/admin/dispatch', { method: 'PATCH', body: sinTurnos });
    assert(noAdmin.status === 401 || noAdmin.status === 403, `sin sesión de la oficina no se toca (${noAdmin.status})`);
    const volver = await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: sinTurnos });
    assert(volver.status === 200 && volver.body.turnos?.turnos === false, `la oficina apaga los turnos del barrio (${volver.status})`, volver.body);
    const apagado = await turnoDe(a);
    assert(apagado.activos === false, 'los conductores dejan de ver los turnos');
    const noEntra = await entrar(a);
    assert(noEntra.status === 409, `y no se pueden enturnar (${noEntra.status})`);
    const r8 = await pedir(uno.cliente);
    // A quien esté más cerca, el que sea: lo que importa es que no pase por la cola.
    const oa8 = await hasta(8, async () => (await ofertasDe(r8)).find((o) => o.response === 'pending'));
    const deSiempre = await carrera(r8);
    assert(
      Boolean(oa8) && deSiempre.despacho_turnos !== null && !deSiempre.wave_log.some((x) => x.etapa === 'turno'),
      'la carrera nueva se busca al lado y por cercanía, sin llamar a los turnos',
      deSiempre.wave_log,
    );
    await llamar(`/v1/rides/${r8}/cancel`, { body: { reason: 'Fin del caso' } });
    const vacia = await hasta(25, async () => ((await db.query(`select 1 from turnos`)).rowCount === 0 ? true : null));
    assert(vacia === true, 'y las colas quedan vacías');
  } finally {
    clearInterval(sostener);
    console.log('\nLimpieza');
    const ajustes = await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: ajustesDeAntes }).catch(() => null);
    if (ajustes?.status === 200) await redis.del(RESPALDO).catch(() => undefined);
    else console.error('  ✗ No se pudieron restaurar los ajustes del despacho: la próxima corrida lo intenta de nuevo.');
    for (const id of carreras) await llamar(`/v1/rides/${id}/cancel`, { body: { reason: 'Fin de la prueba' } }).catch(() => undefined);
    // La que quedó con el cliente a bordo se cierra a mano: es de un conductor de prueba.
    await db
      .query(
        `update rides set status = 'COMPLETED', finished_at = now()
          where status = 'IN_PROGRESS' and driver_id in (select id from drivers where es_prueba and code like '96__')`,
      )
      .catch(() => undefined);
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id = any($1)`, [flota.map((c) => c.id)]).catch(() => undefined);
    await db.query(`update drivers set status = 'OFF_SHIFT' where id = any($1)`, [flota.map((c) => c.id)]).catch(() => undefined);
    for (const c of flota) await llamar('/v1/driver/shift/close', { token: c.token, body: {} }).catch(() => undefined);
    await db.query(`delete from turnos where driver_id = any($1)`, [flota.map((c) => c.id)]).catch(() => undefined);
    await db.query(`update drivers set active = false, suspendido_hasta = null, motivo_suspension = null where code like '96__' and es_prueba`).catch(() => undefined);
    await db.query(`delete from sessions where user_id = $1`, [USUARIO]).catch(() => undefined);
    await redis.quit().catch(() => undefined);
    await db.end();
  }

  console.log(fallos === 0 ? '\n✓ El despacho por turnos cumple las reglas\n' : `\n✗ ${fallos} comprobaciones fallaron\n`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('\nLa prueba se cayó:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
