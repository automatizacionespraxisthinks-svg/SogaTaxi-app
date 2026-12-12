import 'dotenv/config';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { CENTRO } from './coordenadas';

/**
 * El cliente corrige la dirección de una carrera que ya va en camino, contra
 * la API de verdad (30/11/2026):
 *
 *  1. Recién aceptada, al conductor no le llega ningún aviso de cambio.
 *  2. El cliente agrega una indicación: la referencia se SUMA a la que había,
 *     el punto no se mueve y al conductor le llega «indicación» con el texto.
 *  3. El cliente escribe otra dirección: el punto deja de ser el de antes
 *     (se vuelve a ubicar o queda «sin ubicar», nunca el viejo), la
 *     referencia vieja ya no aplica, las notas siguen, y al conductor le
 *     llega «direccion» con la de antes y la nueva.
 *  4. Lo mismo sin tocar nada: reenviar el mismo sitio no avisa otra vez.
 *  5. Un cambio hecho ANTES de que el conductor aceptara no le avisa.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-cambio-de-direccion.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
const PIN = 'SG4821';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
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

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = apiKey;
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
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `cambio-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

interface Activa {
  id: string;
  pickupText: string;
  pickupReference: string | null;
  pickupLat: number;
  pickupLng: number;
  pickupSource: string;
  notes: string | null;
  cambioDeDireccion: { id: string; tipo: string; antes: string | null; nuevo: string } | null;
}

/** Lo que ve la aplicación del conductor: su carrera activa. */
async function loQueVeElConductor(token: string): Promise<Activa> {
  const yo = await call('/v1/driver/rides/me', { token });
  const activa = (yo.body as { activeRide?: Activa | null }).activeRide;
  assert(Boolean(activa), 'el conductor tiene la carrera activa', yo.body);
  return activa!;
}

async function esperarOferta(rideId: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const d = await call(`/v1/rides/${rideId}`, { apiKey: true });
    if ((d.body as { status?: string }).status === 'NOTIFIED' && ((d.body as { offers?: unknown[] }).offers ?? []).length > 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

const corregir = (rideId: string, body: Record<string, unknown>) =>
  call(`/v1/rides/${rideId}/address`, { method: 'PATCH', apiKey: true, body });

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  apiKeyId = uuidv7();
  await pool.query(
    `insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-cambio-direccion', $2, $3, $4)`,
    [apiKeyId, prefix, await hashSecret(secret), JSON.stringify(['rides:read', 'rides:write'])],
  );
  apiKey = `tax_${prefix}_${secret}`;

  let token = '';
  const carreras: string[] = [];
  try {
    console.log('\n0. Preparación: un solo conductor en turno, en el centro');
    // Las que dejaron otras pruebas siguen buscando taxi unos minutos: le
    // ofrecerían al único conductor en turno. Se leen de la base porque esta
    // clave no puede listar carreras.
    const { rows: activas } = await pool.query<{ id: string }>(
      `select id from rides where status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS','UNASSIGNED')`,
    );
    for (const v of activas) {
      await call(`/v1/rides/${v.id}/cancel`, { apiKey: true, body: { reason: 'Limpieza de la prueba' } });
    }
    for (const otro of APARTADOS) await call('/v1/driver/shift/close', { method: 'POST', token: await entrar(otro) });
    token = await entrar(CONDUCTOR);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { token, body: { point: CENTRO } });

    /* ---------------------------------------------------------------- 1 */
    console.log('\n1. Recién aceptada: sin aviso de cambio');
    const creada = await call('/v1/rides', {
      apiKey: true,
      body: {
        customerPhone: '+573001119933',
        customerName: 'Prueba Cambio Uno',
        pickup: { text: 'Carrera 21 # 24-18, barrio Centro', reference: 'Portón verde', point: CENTRO },
        notes: 'Lleva dos maletas. Llamar al llegar',
      },
    });
    assert(creada.status === 201, 'se pide la carrera', creada.body);
    const ride = creada.body as { id: string };
    carreras.push(ride.id);
    await esperarOferta(ride.id);
    const acepta = await call(`/v1/driver/rides/${ride.id}/accept`, { method: 'POST', token });
    assert(acepta.status < 400, 'el conductor la acepta', acepta.body);

    let ve = await loQueVeElConductor(token);
    assert(ve.pickupReference === 'Portón verde' && ve.notes === 'Lleva dos maletas. Llamar al llegar', 've la referencia y las notas');
    assert(ve.cambioDeDireccion === null, 'y ningún aviso de cambio');

    /* ---------------------------------------------------------------- 2 */
    console.log('\n2. El cliente agrega una indicación');
    const ind = await corregir(ride.id, { text: 'Carrera 21 # 24-18', reference: 'Frente a la panadería' });
    assert(ind.status < 300, `la API la acepta (HTTP ${ind.status})`, ind.body);
    ve = await loQueVeElConductor(token);
    // El catálogo puede anteponer el nombre del lugar («Plaza de la Villa. …»).
    assert(ve.pickupText.endsWith('Carrera 21 # 24-18, barrio Centro'), `el texto completo sigue: «${ve.pickupText}»`);
    assert(ve.pickupReference === 'Portón verde. Frente a la panadería', `la indicación se suma: «${ve.pickupReference}»`);
    assert(ve.pickupLat === CENTRO.lat && ve.pickupLng === CENTRO.lng && ve.pickupSource === 'compartida', 'el punto no se mueve');
    assert(
      ve.cambioDeDireccion?.tipo === 'indicacion' && ve.cambioDeDireccion.nuevo === 'Frente a la panadería',
      `al conductor le llega la indicación: «${ve.cambioDeDireccion?.nuevo}»`,
      ve.cambioDeDireccion,
    );
    const avisoDeIndicacion = ve.cambioDeDireccion!.id;

    /* ---------------------------------------------------------------- 4 */
    console.log('\n3. Reenviar lo mismo no avisa otra vez');
    await corregir(ride.id, { text: 'Carrera 21 # 24-18', reference: 'frente a la panadería' });
    ve = await loQueVeElConductor(token);
    assert(ve.cambioDeDireccion?.id === avisoDeIndicacion, 'el aviso sigue siendo el mismo, no uno nuevo');
    assert(ve.pickupReference === 'Portón verde. Frente a la panadería', 'y la referencia no se duplica');

    /* ---------------------------------------------------------------- 3 */
    console.log('\n4. El cliente escribe otra dirección');
    const dir = await corregir(ride.id, { text: 'me equivoqué, estoy donde la señora Rosita, la casa del perro bravo', reference: 'Casa blanca' });
    assert(dir.status < 300, `la API la acepta (HTTP ${dir.status})`, dir.body);
    ve = await loQueVeElConductor(token);
    assert(ve.pickupText === 'me equivoqué, estoy donde la señora Rosita, la casa del perro bravo', `lee la dirección nueva: «${ve.pickupText}»`);
    assert(ve.pickupReference === 'Casa blanca', `la referencia del sitio viejo ya no aplica: «${ve.pickupReference}»`);
    assert(ve.pickupSource !== 'compartida', `el punto ya no es el del sitio viejo (${ve.pickupSource})`);
    assert(ve.notes === 'Lleva dos maletas. Llamar al llegar', 'las notas siguen');
    assert(
      ve.cambioDeDireccion?.tipo === 'direccion' &&
        ve.cambioDeDireccion.id !== avisoDeIndicacion &&
        ve.cambioDeDireccion.antes?.endsWith('Carrera 21 # 24-18, barrio Centro. Portón verde. Frente a la panadería') === true,
      `al conductor le llega el cambio, con la de antes: «${ve.cambioDeDireccion?.antes}»`,
      ve.cambioDeDireccion,
    );

    const vacia = await corregir(ride.id, {});
    assert(vacia.status === 400, `una corrección vacía se rechaza (HTTP ${vacia.status})`);

    /* ---------------------------------------------------------------- 5 */
    console.log('\n5. Un cambio de antes de aceptar no le avisa al conductor');
    await call(`/v1/rides/${ride.id}/cancel`, { apiKey: true, body: { reason: 'Fin de la primera parte' } });
    await call('/v1/driver/shift/close', { method: 'POST', token });
    const otra = await call('/v1/rides', {
      apiKey: true,
      body: { customerPhone: '+573001119934', customerName: 'Prueba Cambio Dos', pickup: { text: 'Carrera 21 # 24-18', point: CENTRO } },
    });
    assert(otra.status === 201, 'se pide otra carrera, sin conductores en turno', otra.body);
    const segunda = otra.body as { id: string };
    carreras.push(segunda.id);
    const antes = await corregir(segunda.id, { reference: 'Timbre 2' });
    assert(antes.status < 300, 'el cliente agrega una indicación antes de que haya conductor', antes.body);
    await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    let aceptada = false;
    for (let i = 0; i < 60 && !aceptada; i++) {
      const r = await call(`/v1/driver/rides/${segunda.id}/accept`, { method: 'POST', token });
      aceptada = r.status < 400;
      if (!aceptada) {
        // Sin oferta todavía: la búsqueda sigue sola; se vuelve a intentar.
        await new Promise((r2) => setTimeout(r2, 500));
      }
    }
    assert(aceptada, 'el conductor la acepta después');
    ve = await loQueVeElConductor(token);
    assert(ve.pickupReference === 'Timbre 2', `ve la indicación en la carrera: «${ve.pickupReference}»`);
    assert(ve.cambioDeDireccion === null, 'pero sin aviso: ya venía así cuando la aceptó', ve.cambioDeDireccion);

    console.log('\nTODO BIEN');
  } finally {
    for (const id of carreras) {
      await call(`/v1/rides/${id}/cancel`, { apiKey: true, body: { reason: 'Fin de la prueba' } });
    }
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
