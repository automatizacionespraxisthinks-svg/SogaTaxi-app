import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * «App en segundo plano» (04/12/2026), contra la API en marcha.
 *
 * La PWA no puede leer el GPS tapada. Avisa al salir y al volver
 * (`POST /v1/driver/pantalla`) y el panel dice «App en segundo plano» en vez
 * de «Sin señal de GPS».
 *
 *  1. Con turno y posición: no está en segundo plano.
 *  2. Sale de la app: queda marcado.
 *  3. La posición que iba en camino al salir no lo desmarca.
 *  4. Vuelve: se desmarca.
 *  5. Sale, y pasado el margen llega una posición (se perdió el aviso de
 *     vuelta): ya no cuenta como segundo plano.
 *  6. Sin turno no se marca nada.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-segundo-plano.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const OPERADOR = '01a20000-0000-7000-8000-0000000a07a2';
const TOKEN_OFICINA = `tok-segundo-plano-${Date.now().toString(36)}`;
const CONDUCTOR = { code: '101', plate: 'UBP472' };
const PIN = 'SG4821';
const PUNTO = { lat: 5.7148, lng: -72.9279 };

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
  let body: any = {};
  try {
    body = texto ? JSON.parse(texto) : {};
  } catch {
    body = { raw: texto };
  }
  return { status: r.status, body };
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

async function main(): Promise<void> {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  let token = '';
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-operador@sogataxi.local', 'Prueba Operadora', 'x', 'operador', true) on conflict (id) do nothing`,
    [OPERADOR],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [OPERADOR, sha(TOKEN_OFICINA)],
  );

  const enElPanel = async () => {
    const r = await llamar('/v1/admin/drivers', { sesion: TOKEN_OFICINA });
    if (r.status !== 200) throw new Error(`El panel no pudo leer la flota (${r.status})`);
    return (r.body as { code: string; appEnSegundoPlano?: boolean; positionAgeSeconds?: number }[]).find(
      (d) => d.code === CONDUCTOR.code,
    );
  };
  const pantalla = (visible: boolean) => llamar('/v1/driver/pantalla', { token, body: { visible } });
  const posicion = () => llamar('/v1/driver/position', { token, body: { point: PUNTO } });

  try {
    const entrada = await llamar('/v1/auth/driver', {
      body: { code: CONDUCTOR.code, plate: CONDUCTOR.plate, pin: PIN, device: 'prueba', install: 'segundo-plano-101' },
    });
    if (entrada.status >= 400) throw new Error(`El conductor no pudo entrar (${entrada.status})`);
    token = entrada.body.token as string;
    await llamar('/v1/driver/shift/close', { token, body: {} });
    const turno = await llamar('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    assert(turno.status < 400, `abre turno (${turno.status})`, turno.body);
    assert((await posicion()).status < 400, 'manda su posición');

    console.log('\n1. En la app');
    let d = await enElPanel();
    assert(d?.appEnSegundoPlano === false, 'no está en segundo plano', d);

    console.log('\n2. Sale de la app');
    const salir = await pantalla(false);
    assert(salir.status < 400, `avisa que salió (${salir.status})`, salir.body);
    d = await enElPanel();
    assert(d?.appEnSegundoPlano === true, 'el panel lo ve en segundo plano', d);

    console.log('\n3. Llega la posición que iba en camino');
    await posicion();
    d = await enElPanel();
    assert(d?.appEnSegundoPlano === true, 'sigue en segundo plano', d);

    console.log('\n4. Vuelve a la app');
    await pantalla(true);
    d = await enElPanel();
    assert(d?.appEnSegundoPlano === false, 'ya no está en segundo plano', d);

    console.log('\n5. Sale, y se pierde el aviso de vuelta');
    await pantalla(false);
    await espera(11_000);
    await posicion();
    d = await enElPanel();
    assert(d?.appEnSegundoPlano === false, 'una posición nueva quiere decir que volvió', d);

    console.log('\n6. Sin turno');
    await llamar('/v1/driver/shift/close', { token, body: {} });
    const sinTurno = await pantalla(false);
    assert(sinTurno.status < 400, `el aviso no falla (${sinTurno.status})`, sinTurno.body);
    d = await enElPanel();
    assert(d?.appEnSegundoPlano === false, 'no se marca nada', d);

    console.log('\n7. Sin sesión de conductor');
    const ajeno = await llamar('/v1/driver/pantalla', { body: { visible: false } });
    assert(ajeno.status === 401, `se rechaza (${ajeno.status})`);
  } finally {
    if (token) await llamar('/v1/driver/shift/close', { token, body: {} });
    await db.query('delete from sessions where token_hash = $1', [sha(TOKEN_OFICINA)]);
    await db.end();
  }
  console.log(fallos === 0 ? '\nTodo en orden.' : `\n${fallos} fallo(s).`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
