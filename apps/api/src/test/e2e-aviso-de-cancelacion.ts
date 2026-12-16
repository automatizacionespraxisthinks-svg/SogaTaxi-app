import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { CENTRO } from './coordenadas';

/**
 * Le cierran la carrera al conductor mientras va en camino, contra la API de
 * verdad (16/12/2026). Antes no le sonaba nada: solo se enteraba al volver a
 * la aplicación.
 *
 *  1. La cancela el cliente: le llega el aviso con quién fue, y llega ANTES
 *     de `ride:changed`, para que la aplicación no lo tape con el genérico.
 *  2. La cancela la oficina cuando ya llegó al punto: lo dice así.
 *  3. La oficina la da por terminada: también se le dice.
 *  4. La cancela él mismo: no se le avisa lo que él hizo.
 *  5. La cancela el cliente sin que nadie la haya tomado: a nadie le llega.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-aviso-de-cancelacion.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [{ code: '102', plate: 'TQR118' }, { code: '103', plate: 'SVM903' }];
const PIN = 'SG4821';
const USUARIO = randomUUID();
const SESION = `token-e2e-aviso-cancelacion-${randomUUID()}`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let apiKey = '';
const apiKeyId = uuidv7();

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ✓ ${msg}`);
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean; panel?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = apiKey;
  if (o.panel) {
    headers.cookie = `tax_session=${SESION}`;
    headers.origin = (process.env.PUBLIC_ORIGINS ?? 'http://localhost:5173').split(',')[0]!.trim();
  }
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let body: Record<string, unknown> = {};
  try {
    body = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    body = { raw: t };
  }
  return { status: r.status, body };
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function entrar(q: { code: string }): Promise<string> {
  const r = await call('/v1/auth/driver', { body: { code: q.code, pin: PIN, device: 'prueba', install: `aviso-cancelacion-${q.code}` } });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

interface Recibido {
  evento: string;
  datos: { rideId?: string; id?: string; titulo?: string; texto?: string; soltada?: boolean };
}

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  await pool.query(`insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-aviso-cancelacion', $2, $3, $4)`, [
    apiKeyId,
    prefix,
    await hashSecret(secret),
    JSON.stringify(['rides:read', 'rides:write', 'rides:list']),
  ]);
  apiKey = `tax_${prefix}_${secret}`;
  await pool.query(`insert into users (id, email, name, password_hash, role, totp_enabled) values ($1, $2, 'Prueba aviso', '!', 'administrador', true)`, [
    USUARIO,
    `aviso-cancelacion-${USUARIO.slice(0, 8)}@prueba.local`,
  ]);
  await pool.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION).digest('hex'),
  ]);

  let socket: Socket | undefined;
  let token = '';
  const recibidos: Recibido[] = [];
  try {
    console.log('\n0. Preparación: un solo conductor en turno, con el socket abierto');
    for (const otro of APARTADOS) await call('/v1/driver/shift/close', { method: 'POST', token: await entrar(otro) });
    await pool.query(`update drivers set suspendido_hasta = null where code = $1`, [CONDUCTOR.code]);
    token = await entrar(CONDUCTOR);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    socket = io(`${BASE}/rt`, { transports: ['websocket'], auth: { token } });
    await new Promise<void>((listo, falla) => {
      socket!.once('connect', () => listo());
      socket!.once('connect_error', falla);
    });
    for (const evento of ['driver:aviso', 'ride:changed']) {
      socket.on(evento, (datos: Recibido['datos']) => recibidos.push({ evento, datos }));
    }

    const pedir = async () => {
      const creada = await call('/v1/rides', {
        apiKey: true,
        body: { customerPhone: '+573001119933', customerName: 'Prueba Aviso', pickup: { text: 'Carrera 21 # 24-18', point: CENTRO } },
      });
      assert(creada.status === 201, 'se pide una carrera', creada.body);
      return creada.body as { id: string; code: string };
    };
    const aceptada = async () => {
      const ride = await pedir();
      let r = await call(`/v1/driver/rides/${ride.id}/accept`, { method: 'POST', token });
      for (let i = 0; i < 60 && r.status >= 400; i++) {
        await dormir(250);
        r = await call(`/v1/driver/rides/${ride.id}/accept`, { method: 'POST', token });
      }
      assert(r.status < 400, 'el conductor la acepta', r.body);
      await dormir(300);
      recibidos.length = 0;
      return ride;
    };
    const avisosDe = (id: string) => recibidos.filter((x) => x.evento === 'driver:aviso' && x.datos.rideId === id);

    console.log('\n1. La cancela el cliente');
    const una = await aceptada();
    assert((await call(`/v1/rides/${una.id}/cancel`, { apiKey: true, body: { reason: 'Ya no lo necesito' } })).status < 400, 'el cliente cancela');
    await dormir(700);
    const [aviso] = avisosDe(una.id);
    assert(avisosDe(una.id).length === 1, 'al conductor le llega un aviso, y uno solo', recibidos);
    assert(aviso!.datos.titulo === 'Carrera cancelada' && aviso!.datos.texto!.startsWith(`El cliente canceló la carrera ${una.code}. Ya no tienes que ir.`), `dice quién fue: «${aviso!.datos.texto}»`);
    assert(aviso!.datos.soltada === true, 'y calla el genérico de la aplicación');
    const cambio = recibidos.findIndex((x) => x.evento === 'ride:changed' && x.datos.id === una.id);
    assert(cambio > recibidos.indexOf(aviso!), 'llega antes que el cambio de la carrera', recibidos.map((x) => x.evento));
    assert(((await call('/v1/driver/rides/me', { token })).body as { activeRide?: unknown }).activeRide === null, 'y queda sin carrera');

    console.log('\n2. La cancela la oficina');
    const dos = await aceptada();
    await call(`/v1/driver/rides/${dos.id}/arrived`, { token, body: { at: CENTRO } });
    recibidos.length = 0;
    const porOficina = await call(`/v1/admin/rides/${dos.id}/cancel`, { panel: true, body: { reason: 'El cliente llamó' } });
    assert(porOficina.status < 400, 'la oficina cancela', porOficina.body);
    await dormir(700);
    assert(avisosDe(dos.id).length === 1 && avisosDe(dos.id)[0]!.datos.texto!.startsWith(`La oficina canceló la carrera ${dos.code}. Ya no tienes que esperar.`), `«${avisosDe(dos.id)[0]?.datos.texto}»`, recibidos);

    console.log('\n3. La oficina la da por terminada');
    const tres = await aceptada();
    const termina = await call(`/v1/admin/rides/${tres.id}/finalizar`, { panel: true, body: { motivo: 'Se le dañó el celular' } });
    assert(termina.status < 400, 'la oficina la finaliza', termina.body);
    await dormir(700);
    assert(avisosDe(tres.id).length === 1 && avisosDe(tres.id)[0]!.datos.titulo === 'Carrera terminada', `«${avisosDe(tres.id)[0]?.datos.texto}»`, recibidos);

    console.log('\n4. La cancela él mismo');
    const cuatro = await aceptada();
    await call(`/v1/driver/rides/${cuatro.id}/arrived`, { token, body: { at: CENTRO } });
    const suya = await call(`/v1/driver/rides/${cuatro.id}/cancel`, { token, body: { motivo: 'cliente_no_aparece' } });
    assert(suya.status < 400, 'el conductor cancela', suya.body);
    await dormir(700);
    assert(avisosDe(cuatro.id).length === 0, 'no se le avisa lo que él hizo', recibidos);

    console.log('\n5. Sin conductor todavía');
    recibidos.length = 0;
    const cinco = await pedir();
    assert((await call(`/v1/rides/${cinco.id}/cancel`, { apiKey: true, body: { reason: 'Ya no' } })).status < 400, 'el cliente cancela antes de que la tomen');
    await dormir(700);
    assert(avisosDe(cinco.id).length === 0, 'a nadie le llega «carrera cancelada»', recibidos);

    console.log('\nTodo bien.');
  } finally {
    socket?.disconnect();
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.query(`delete from users where id = $1`, [USUARIO]);
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
