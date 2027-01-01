import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { eq, inArray } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { io } from 'socket.io-client';
import * as schema from '../db/schema';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { base32Decode, totp } from '../common/totp';
import { CENTRO } from './coordenadas';

/**
 * Lo del grupo B (03/12/2026), contra la API de verdad:
 *
 *  1. Sanción automática por cancelar una carrera aceptada: el turno NO se
 *     cierra, queda en pausa; `/me` dice hasta cuándo; no puede quitarse la
 *     pausa él mismo; y al cumplirse, el trabajo de cada minuto lo vuelve a
 *     poner disponible sin que haga nada.
 *  2. La oficina finaliza una carrera en curso: con motivo, queda en la
 *     bitácora y el conductor queda libre. Sin motivo, no.
 *  3. Avisos al cliente que no salieron: se listan; el que todavía sirve se
 *     reenvía y el viejo no.
 *  4. Reiniciar el segundo factor de otro: pide el código de quien lo hace,
 *     no vale sobre sí mismo, cierra las sesiones del otro y queda en la
 *     bitácora.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-grupo-b.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
const PIN = 'SG4821';
const MIN_A_BORDO = Number(process.env.MIN_DURACION_CARRERA_MIN ?? 10);
const CLAVE = 'clave-de-prueba-suficientemente-larga';
const ADMIN = 'prueba-admin-b@sogataxi.local';
const OPERADOR = 'prueba-oper-b@sogataxi.local';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const db = drizzle(pool, { schema, casing: 'snake_case' });

let apiKey = '';
let apiKeyId = '';

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ok ${msg}`);
}

async function call(
  path: string,
  o: { method?: string; body?: unknown; token?: string; apiKey?: boolean; cookie?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = apiKey;
  if (o.cookie) headers.cookie = o.cookie;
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
  return { status: r.status, body: json, setCookie: r.headers.get('set-cookie') };
}

async function entrar(q: { code: string; plate: string }): Promise<string> {
  const r = await call('/v1/auth/driver', {
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `grupo-b-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

let telefonos = 0;
async function carreraAceptada(token: string, nombre: string): Promise<{ id: string; code: string }> {
  const creada = await call('/v1/rides', {
    apiKey: true,
    body: { customerPhone: `+57300111994${telefonos++}`, customerName: nombre, pickup: { text: 'Carrera 21 # 24-18', point: CENTRO } },
  });
  assert(creada.status === 201, `se pide la carrera de ${nombre}`, creada.body);
  const ride = creada.body as { id: string; code: string };
  for (let i = 0; i < 30; i++) {
    const d = await call(`/v1/rides/${ride.id}`, { apiKey: true });
    if ((d.body as { status?: string }).status === 'NOTIFIED' && ((d.body as { offers?: unknown[] }).offers ?? []).length > 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const acepta = await call(`/v1/driver/rides/${ride.id}/accept`, { method: 'POST', token });
  assert(acepta.status < 400, 'el conductor la acepta', acepta.body);
  return ride;
}

const estadoDe = async (code: string) =>
  (
    await pool.query<{ status: string; suspendido_hasta: Date | null; motivo_suspension: string | null; turno: number }>(
      `select d.status, d.suspendido_hasta, d.motivo_suspension,
              (select count(*)::int from driver_shifts s where s.driver_id = d.id and s.ended_at is null) as turno
         from drivers d where d.code = $1`,
      [code],
    )
  ).rows[0]!;

/** Un usuario de oficina con segundo factor activo y su cookie. */
async function usuarioDeOficina(email: string, rol: 'administrador' | 'operador', nombre: string) {
  await db.insert(schema.users).values({ id: uuidv7(), email, name: nombre, passwordHash: await hashSecret(CLAVE), role: rol });
  const acceso = await call('/v1/auth/session', { body: { email, password: CLAVE } });
  let cookie = acceso.setCookie!.split(';')[0]!;
  const setup = await call('/v1/auth/totp/setup', { method: 'POST', cookie });
  const secret = (setup.body as { secret: string }).secret;
  const activar = await call('/v1/auth/totp/activate', { cookie, body: { code: totp(base32Decode(secret)) } });
  cookie = activar.setCookie?.split(';')[0] ?? cookie;
  return { cookie, secret };
}

async function limpiarUsuarios() {
  const usuarios = await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.email, [ADMIN, OPERADOR]));
  for (const u of usuarios) {
    await db.delete(schema.userRecoveryCodes).where(eq(schema.userRecoveryCodes.userId, u.id));
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, u.id));
  }
  await db.delete(schema.users).where(inArray(schema.users.email, [ADMIN, OPERADOR]));
}

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  apiKeyId = uuidv7();
  await pool.query(
    `insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-grupo-b', $2, $3, $4)`,
    [apiKeyId, prefix, await hashSecret(secret), JSON.stringify(['rides:read', 'rides:write', 'rides:list'])],
  );
  apiKey = `tax_${prefix}_${secret}`;

  let token = '';
  const carreras: string[] = [];
  const eventosDePrueba: string[] = [];
  try {
    console.log('\n0. Preparación');
    await limpiarUsuarios();
    await pool.query(
      `update drivers set suspendido_hasta = null, motivo_suspension = null where code = $1`,
      [CONDUCTOR.code],
    );
    const activas = await call('/v1/rides?status=PENDING,NOTIFIED,ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,UNASSIGNED', { apiKey: true });
    for (const v of Array.isArray(activas.body) ? (activas.body as unknown as { id: string }[]) : []) {
      await call(`/v1/rides/${v.id}/cancel`, { apiKey: true, body: { reason: 'Limpieza de la prueba' } });
    }
    for (const otro of APARTADOS) await call('/v1/driver/shift/close', { method: 'POST', token: await entrar(otro) });
    token = await entrar(CONDUCTOR);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    const { cookie: admin, secret: secretoAdmin } = await usuarioDeOficina(ADMIN, 'administrador', 'Admin B');

    /* ---------------------------------------------------------------- 1 */
    console.log('\n1. Sanción automática: pausa, y se levanta sola');
    const sancionada = await carreraAceptada(token, 'Prueba Grupo B Uno');
    carreras.push(sancionada.id);
    const cancela = await call(`/v1/driver/rides/${sancionada.id}/cancel`, {
      token,
      body: { motivo: 'otro', detalle: 'Prueba: no quise ir hasta allá' },
    });
    const sancion = (cancela.body as { sancion?: { minutos: number; hasta: string } | null }).sancion;
    assert(cancela.status < 400 && Boolean(sancion?.hasta), `queda sancionado ${sancion?.minutos} minutos`, cancela.body);

    const tras = await estadoDe(CONDUCTOR.code);
    assert(tras.status === 'PAUSED', `queda en pausa (${tras.status}), no fuera de turno`);
    assert(tras.turno === 1, 'con el turno abierto');
    assert(tras.motivo_suspension?.startsWith('Automática:') === true, 'la suspensión es la automática');

    const me = await call('/v1/driver/rides/me', { token });
    assert(me.status === 200, `su sesión sigue sirviendo (HTTP ${me.status})`, me.body);
    assert(
      typeof me.body.suspendidoHasta === 'string' && (me.body.shift as { paused?: boolean } | null)?.paused === true,
      '/me dice hasta cuándo y que está en pausa',
      { suspendidoHasta: me.body.suspendidoHasta, shift: me.body.shift },
    );

    const reanudar = await call('/v1/driver/shift/resume', { method: 'POST', token });
    assert(reanudar.status >= 400, `no puede quitarse la pausa él mismo (HTTP ${reanudar.status})`, reanudar.body);
    assert((await estadoDe(CONDUCTOR.code)).status === 'PAUSED', 'y sigue en pausa');

    // Se adelanta el reloj: la sanción ya se cumplió. La pausa también corre
    // hacia atrás: sin eso, en una prueba que va en menos de un segundo, el fin
    // de la sanción quedaba antes del inicio de su propia pausa.
    await pool.query(
      `update driver_pauses set started_at = started_at - interval '31 minutes'
        where ended_at is null and driver_id = (select id from drivers where code = $1)`,
      [CONDUCTOR.code],
    );
    await pool.query(`update drivers set suspendido_hasta = now() - interval '1 second' where code = $1`, [CONDUCTOR.code]);
    let libre = await estadoDe(CONDUCTOR.code);
    for (let i = 0; i < 80 && libre.status !== 'AVAILABLE'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      libre = await estadoDe(CONDUCTOR.code);
    }
    assert(libre.status === 'AVAILABLE', `al cumplirse, vuelve solo a disponible (${libre.status})`);
    assert(libre.suspendido_hasta === null && libre.motivo_suspension === null, 'y la suspensión queda borrada');
    const meDespues = await call('/v1/driver/rides/me', { token });
    assert(
      !meDespues.body.suspendidoHasta && (meDespues.body.shift as { paused?: boolean } | null)?.paused === false,
      '/me ya no trae la sanción',
      { suspendidoHasta: meDespues.body.suspendidoHasta, shift: meDespues.body.shift },
    );

    console.log('\n1b. La oficina levanta la sanción antes de tiempo');
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    const otraSancion = await carreraAceptada(token, 'Prueba Grupo B Uno Bis');
    carreras.push(otraSancion.id);
    const cancela2 = await call(`/v1/driver/rides/${otraSancion.id}/cancel`, {
      token,
      body: { motivo: 'otro', detalle: 'Prueba: otra vez no quise ir' },
    });
    assert(Boolean((cancela2.body as { sancion?: unknown }).sancion), 'vuelve a quedar sancionado', cancela2.body);
    assert((await estadoDe(CONDUCTOR.code)).status === 'PAUSED', 'en pausa');
    const idConductor = (await pool.query<{ id: string }>(`select id from drivers where code = $1`, [CONDUCTOR.code])).rows[0]!.id;
    // El teléfono se entera al instante (12/12/2026): antes seguía diciendo
    // «Suspendido» hasta que preguntaba solo, un minuto después.
    const telefono = io(`${BASE}/rt`, { auth: { token }, transports: ['websocket'] });
    let avisado = false;
    telefono.on('turno:changed', () => { avisado = true; });
    for (let i = 0; i < 50 && !telefono.connected; i += 1) await new Promise((r) => setTimeout(r, 100));
    const levantar = await call(`/v1/admin/drivers/${idConductor}/suspension`, { cookie: admin, method: 'DELETE' });
    assert(levantar.status === 204, `la oficina la levanta (HTTP ${levantar.status})`, levantar.body);
    for (let i = 0; i < 30 && !avisado; i += 1) await new Promise((r) => setTimeout(r, 100));
    telefono.close();
    assert(avisado, 'y el teléfono del conductor recibe el aviso al instante');
    const levantado = await estadoDe(CONDUCTOR.code);
    assert(levantado.status === 'AVAILABLE', `queda disponible de inmediato, sin tocar nada (${levantado.status})`);
    assert(levantado.suspendido_hasta === null && levantado.motivo_suspension === null, 'y sin suspensión');
    const meLevantado = await call('/v1/driver/rides/me', { token });
    assert(
      !meLevantado.body.suspendidoHasta && (meLevantado.body.shift as { paused?: boolean } | null)?.paused === false,
      '/me lo dice: ni sanción ni pausa',
    );

    /* ---------------------------------------------------------------- 2 */
    console.log('\n2. La oficina finaliza una carrera en curso');
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    const enCurso = await carreraAceptada(token, 'Prueba Grupo B Dos');
    carreras.push(enCurso.id);
    await call(`/v1/driver/rides/${enCurso.id}/arrived`, { token, body: { at: CENTRO } });
    const sube = await call(`/v1/driver/rides/${enCurso.id}/board`, { token, body: { at: CENTRO } });
    assert(sube.status < 400, 'el pasajero sube', sube.body);

    const sinMotivo = await call(`/v1/admin/rides/${enCurso.id}/finalizar`, { cookie: admin, body: { motivo: '' } });
    assert(sinMotivo.status === 400, `sin motivo, no (HTTP ${sinMotivo.status})`);
    const fin = await call(`/v1/admin/rides/${enCurso.id}/finalizar`, {
      cookie: admin,
      body: { motivo: 'Se le dañó el celular al conductor' },
    });
    assert(fin.status < 400, `la finaliza (HTTP ${fin.status})`, fin.body);
    const fila = (
      await pool.query<{ status: string; finished_at: Date | null }>(`select status, finished_at from rides where id = $1`, [enCurso.id])
    ).rows[0]!;
    assert(fila.status === 'COMPLETED' && fila.finished_at !== null, `queda finalizada (${fila.status})`);
    const nota = (
      await pool.query<{ note: string | null; actor: string }>(
        `select note, actor from ride_status_history where ride_id = $1 and to_status = 'COMPLETED'`,
        [enCurso.id],
      )
    ).rows[0];
    assert(
      nota?.note?.includes('Finalizada por la oficina (Admin B)') === true && nota.note.includes('celular'),
      `la bitácora dice quién y por qué: «${nota?.note}»`,
      nota,
    );
    assert((await estadoDe(CONDUCTOR.code)).status === 'AVAILABLE', 'el conductor queda libre');
    const otraVez = await call(`/v1/admin/rides/${enCurso.id}/finalizar`, { cookie: admin, body: { motivo: 'Otra vez' } });
    assert(otraVez.status >= 400, `una ya finalizada no se finaliza de nuevo (HTTP ${otraVez.status})`);

    // Sin pasar el mínimo a bordo no importa: es la oficina. Se deja anotado
    // el mínimo para quien lea el resultado.
    console.log(`  (mínimo a bordo para el conductor: ${MIN_A_BORDO} min; la oficina no lo necesita)`);

    /* ---------------------------------------------------------------- 3 */
    console.log('\n3. Avisos al cliente que no salieron');
    const cancelada = await call('/v1/rides', {
      apiKey: true,
      body: { customerPhone: '+573001119949', customerName: 'Prueba Grupo B Tres', pickup: { text: 'Carrera 21 # 24-18', point: CENTRO } },
    });
    const tercera = cancelada.body as { id: string; code: string };
    carreras.push(tercera.id);
    await call(`/v1/rides/${tercera.id}/cancel`, { apiKey: true, body: { reason: 'El cliente ya no la necesita' } });
    const evento = (
      await pool.query<{ event_id: string }>(
        `select event_id from outbox_events where ride_id = $1 and type = 'ride.cancelled' order by created_at desc limit 1`,
        [tercera.id],
      )
    ).rows[0];
    assert(Boolean(evento), 'la cancelación dejó su aviso al cliente');
    await pool.query(`update outbox_events set status = 'dead', attempts = 8, last_error = 'HTTP 502' where event_id = $1`, [
      evento!.event_id,
    ]);
    // La lista trae los 100 más recientes: lo que dejaron sin salir las demás
    // pruebas de hoy (no hay n8n en local) taparía al viejo de este caso.
    await pool.query(`update outbox_events set created_at = created_at - interval '1 day' where status <> 'delivered' and created_at > now() - interval '24 hours' and event_id <> $1`, [
      evento!.event_id,
    ]);
    // Uno viejo: de hace tres horas, ya no le sirve a nadie.
    const viejo = uuidv7();
    eventosDePrueba.push(viejo);
    await pool.query(
      `insert into outbox_events (event_id, type, ride_id, ride_code, payload, status, attempts, last_error, created_at)
       values ($1, 'ride.cancelled', $2, $3, '{}'::jsonb, 'dead', 8, 'HTTP 502', now() - interval '3 hours')`,
      [viejo, tercera.id, tercera.code],
    );

    const lista = await call('/v1/admin/outbox/fallidos', { cookie: admin });
    assert(lista.status === 200, 'la lista de avisos que no salieron se lee', lista.body);
    const filas = lista.body as unknown as { eventId: string; estado: string; quePaso: string }[];
    const nuevo = filas.find((f) => f.eventId === evento!.event_id);
    const delViejo = filas.find((f) => f.eventId === viejo);
    assert(nuevo?.estado === 'reenviable', `el reciente se puede reenviar (${nuevo?.estado})`, nuevo);
    assert(delViejo?.estado === 'ya_no_sirve' && delViejo.quePaso.includes('Ya no sirve'), 'el viejo no, y lo dice', delViejo);
    assert(!/HTTP 502|webhook|outbox/i.test(nuevo?.quePaso ?? ''), `sin palabras técnicas: «${nuevo?.quePaso}»`);
    assert(!(nuevo?.quePaso ?? '').includes('Ya no sirve'), 'y el que se puede reenviar no dice «Ya no sirve»');

    const reenvio = await call(`/v1/admin/outbox/${evento!.event_id}/retry`, { cookie: admin, method: 'POST' });
    assert(reenvio.status < 400, 'el reciente se reenvía', reenvio.body);
    const despues = (
      await pool.query<{ status: string }>(`select status from outbox_events where event_id = $1`, [evento!.event_id])
    ).rows[0]!;
    assert(despues.status !== 'dead', `vuelve a la cola (${despues.status})`);
    const reenvioViejo = await call(`/v1/admin/outbox/${viejo}/retry`, { cookie: admin, method: 'POST' });
    assert(reenvioViejo.status >= 400, `el viejo no se reenvía (HTTP ${reenvioViejo.status})`);

    const { cookie: operador } = await usuarioDeOficina(OPERADOR, 'operador', 'Operador B');
    const sinPermiso = await call('/v1/admin/outbox/fallidos', { cookie: operador });
    assert(sinPermiso.status === 403, `un operador no los ve: llevan datos del cliente (HTTP ${sinPermiso.status})`);

    /* ---------------------------------------------------------------- 4 */
    console.log('\n4. Reiniciar el segundo factor de otro');
    const usuarios = await call('/v1/admin/users', { cookie: admin });
    const lista4 = (usuarios.body as { users: { id: string; email: string; totpEnabled: boolean }[] }).users;
    const elOperador = lista4.find((u) => u.email === OPERADOR)!;
    const elAdmin = lista4.find((u) => u.email === ADMIN)!;
    assert(elOperador.totpEnabled === true, 'el panel ve que el operador tiene el segundo factor activo');

    const propio = await call(`/v1/admin/users/${elAdmin.id}/segundo-factor/reiniciar`, {
      cookie: admin,
      body: { codigo: totp(base32Decode(secretoAdmin), Date.now() + 30_000) },
    });
    assert(propio.status === 403, `el suyo propio no (HTTP ${propio.status})`);

    const sinCodigo = await call(`/v1/admin/users/${elOperador.id}/segundo-factor/reiniciar`, { cookie: admin, body: {} });
    assert(sinCodigo.status >= 400, `sin el código de quien lo hace, no (HTTP ${sinCodigo.status})`);
    const malo = await call(`/v1/admin/users/${elOperador.id}/segundo-factor/reiniciar`, { cookie: admin, body: { codigo: '000000' } });
    assert(malo.status >= 400, `con un código equivocado, tampoco (HTTP ${malo.status})`);

    await db.update(schema.users).set({ totpLastCounter: null }).where(eq(schema.users.email, ADMIN));
    const bien = await call(`/v1/admin/users/${elOperador.id}/segundo-factor/reiniciar`, {
      cookie: admin,
      body: { codigo: totp(base32Decode(secretoAdmin)) },
    });
    assert(bien.status === 204, `con su código, sí (HTTP ${bien.status})`, bien.body);

    const [f] = await db
      .select({ totpEnabled: schema.users.totpEnabled, secreto: schema.users.totpSecretEncrypted, id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, OPERADOR));
    assert(f?.totpEnabled === false && f.secreto === null, 'el operador queda sin segundo factor');
    const respaldos = await db.select({ id: schema.userRecoveryCodes.id }).from(schema.userRecoveryCodes).where(eq(schema.userRecoveryCodes.userId, f!.id));
    assert(respaldos.length === 0, 'sus códigos de respaldo viejos se borran');
    assert((await call('/v1/auth/me', { cookie: operador })).status === 401, 'su sesión abierta se cierra');
    const reentrada = await call('/v1/auth/session', { body: { email: OPERADOR, password: CLAVE } });
    assert(reentrada.status < 400, 'al entrar con su contraseña ya no le pide el código viejo', reentrada.body);

    const bitacora = await db
      .select({ action: schema.auditLog.action, actorName: schema.auditLog.actorName })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entityId, OPERADOR));
    assert(
      bitacora.some((e) => e.action === 'Reinició el segundo factor de un usuario' && e.actorName === 'Admin B'),
      'queda en la bitácora con quién lo hizo',
    );

    console.log('\nok Grupo B: sanción que se levanta sola, finalizar desde la oficina, avisos que no salieron y segundo factor\n');
  } finally {
    for (const id of carreras) await call(`/v1/rides/${id}/cancel`, { apiKey: true, body: { reason: 'Fin de la prueba' } });
    if (eventosDePrueba.length) await pool.query(`delete from outbox_events where event_id = any($1::uuid[])`, [eventosDePrueba]);
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.query(`update drivers set suspendido_hasta = null, motivo_suspension = null where code = $1`, [CONDUCTOR.code]);
    await pool.query(
      `delete from ride_driver_cancellations where driver_id in (select id from drivers where code = $1) and created_at >= now() - interval '1 day'`,
      [CONDUCTOR.code],
    );
    await limpiarUsuarios();
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
