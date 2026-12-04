import 'dotenv/config';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';

/**
 * El aviso al teléfono de un mensaje de la oficina (04/12/2026), contra la
 * API en marcha.
 *
 * Un iPhone con la PWA en segundo plano deja el socket colgado y el servidor
 * lo sigue viendo conectado: el mensaje salía solo por el socket y nadie se
 * enteraba. Ahora, si la aplicación no confirma el recibido en 10 s, sale
 * también el aviso push.
 *
 *  1. Socket conectado y la aplicación NO confirma: a los 10 s sale el push.
 *  2. Socket conectado y la aplicación confirma al instante: no sale push.
 *
 * Usa un servicio de push falso por HTTPS, como `e2e-push.ts` (la API tiene
 * que correr con `NODE_EXTRA_CA_CERTS=.certs/localhost.crt`).
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-aviso-de-mensaje.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const FAKE_PORT = 4556;
const OPERADOR = '01a20000-0000-7000-8000-0000000a07a2';
const TOKEN_OFICINA = `tok-aviso-msj-${Date.now().toString(36)}`;
const CONDUCTOR = { code: '101', plate: 'UBP472' };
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

async function llamar(ruta: string, o: { sesion?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.sesion) headers.cookie = `tax_session=${o.sesion}`;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.body !== undefined ? 'POST' : 'GET',
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const texto = await r.text();
  let body: Record<string, any> = {};
  try {
    body = texto ? JSON.parse(texto) : {};
  } catch {
    body = { raw: texto };
  }
  return { status: r.status, body };
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

function nuevaSuscripcion(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

async function main(): Promise<void> {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  let socket: Socket | undefined;
  let token = '';
  let envios = 0;
  const falso = createServer(
    {
      key: readFileSync(join(__dirname, '../../.certs/localhost.key')),
      cert: readFileSync(join(__dirname, '../../.certs/localhost.crt')),
    },
    (pedido, respuesta) => {
      pedido.resume();
      pedido.on('end', () => {
        envios += 1;
        respuesta.writeHead(201).end();
      });
    },
  );
  await new Promise<void>((r) => falso.listen(FAKE_PORT, r));

  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-operador@sogataxi.local', 'Prueba Operadora', 'x', 'operador', true) on conflict (id) do nothing`,
    [OPERADOR],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [OPERADOR, sha(TOKEN_OFICINA)],
  );
  const { rows } = await db.query<{ id: string }>('select id from drivers where code = $1', [CONDUCTOR.code]);
  const driverId = rows[0]!.id;

  const escribir = (texto: string) =>
    llamar(`/v1/admin/mensajes/${driverId}`, { sesion: TOKEN_OFICINA, body: { texto, clientId: randomUUID() } });

  try {
    const entrada = await llamar('/v1/auth/driver', {
      body: { code: CONDUCTOR.code, plate: CONDUCTOR.plate, pin: PIN, device: 'prueba', install: 'aviso-mensaje-101' },
    });
    if (entrada.status >= 400) throw new Error(`El conductor no pudo entrar (${entrada.status})`);
    token = entrada.body.token as string;
    await llamar('/v1/driver/shift/close', { token, body: {} });
    const turno = await llamar('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    assert(turno.status < 400, `abre turno (${turno.status})`, turno.body);
    const sus = await llamar('/v1/driver/push/subscribe', { token, body: nuevaSuscripcion(`https://localhost:${FAKE_PORT}/push/m1`) });
    assert(sus.status < 400, 'el celular queda suscrito a los avisos', sus.body);

    const llegados: { id: string }[] = [];
    let confirmarAlLlegar = false;
    socket = io(`${BASE}/rt`, { auth: { token }, transports: ['websocket'] });
    socket.on('message:new', (m: { id: string }) => {
      llegados.push(m);
      if (confirmarAlLlegar) void llamar('/v1/driver/messages/recibidos', { token, body: { ids: [m.id] } });
    });
    await new Promise<void>((resolve, reject) => {
      socket!.once('connect', () => resolve());
      socket!.once('connect_error', reject);
    });

    console.log('\n1. Socket conectado, la aplicación no confirma');
    envios = 0;
    const a = await escribir('Prueba: ¿le llegó?');
    assert(a.status === 201, `la oficina lo envía (${a.status})`, a.body);
    await espera(3_000);
    assert(llegados.some((m) => m.id === a.body.id), 'llega por el socket');
    assert(envios === 0, 'todavía sin push: el socket aparece conectado', envios);
    for (let i = 0; i < 40 && envios === 0; i++) await espera(250);
    assert(envios === 1, `sin confirmar a los 10 s, sale el aviso push (${envios})`);

    console.log('\n2. Socket conectado, la aplicación confirma');
    confirmarAlLlegar = true;
    envios = 0;
    const b = await escribir('Prueba: este sí llega');
    assert(b.status === 201, `la oficina lo envía (${b.status})`, b.body);
    await espera(13_000);
    const [fila] = (await db.query<{ delivered_at: Date | null }>('select delivered_at from driver_messages where id = $1', [b.body.id])).rows;
    assert(Boolean(fila?.delivered_at), 'queda entregado');
    assert(envios === 0, 'y no sale ningún push', envios);
  } finally {
    socket?.disconnect();
    if (token) await llamar('/v1/driver/shift/close', { token, body: {} });
    await db.query("update driver_devices set push_subscription = null where install_id = 'aviso-mensaje-101'");
    await db.query('delete from sessions where token_hash = $1', [sha(TOKEN_OFICINA)]);
    await db.end();
    falso.close();
  }
  console.log(fallos === 0 ? '\nTodo en orden.' : `\n${fallos} fallo(s).`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
