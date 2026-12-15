import 'dotenv/config';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { CENTRO } from './coordenadas';

/**
 * Cambios con la carrera viva, contra la API de verdad (03/12/2026, decisión
 * del dueño): «si el taxi cumple con las condiciones, el mismo taxi sigue con
 * el servicio; si no cumple, se vuelve a lanzar».
 *
 *  1. Asignada y el conductor sigue cumpliendo: el punto se mueve 300 m y el
 *     medio de pago pasa a uno que él recibe. Sigue con ella y le llega el
 *     aviso de cambio de dirección. Cambiar solo la indicación tampoco mueve
 *     a nadie.
 *  2. Asignada y el medio de pago nuevo no lo recibe: se le suelta SIN
 *     sanción (ni suspensión ni fila de cancelación) y la carrera vuelve a
 *     buscar con un intento nuevo.
 *  3. Asignada y el punto nuevo (3,5 km) le queda más lejos de hasta donde
 *     se busca taxi (3 km): igual, se le suelta sin sanción.
 *  4. Buscando, con ofertas a dos conductores: el punto se mueve; las
 *     ofertas se retiran y la búsqueda empieza otra vez desde el punto nuevo.
 *     Luego un medio de pago que ninguno recibe: a nadie le queda la oferta y
 *     se vuelve a buscar (intento nuevo).
 *
 * Usa los conductores del seed (101 y 102) y los ajustes de turnos de fábrica
 * (cercanía hasta 3 km). Los puntos van al norte de la plaza, dentro del
 * casco. Deja las capacidades de 101 y 102 como estaban.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-cambio-con-carrera-viva.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const A = { code: '101', plate: 'UBP472' };
const B = { code: '102', plate: 'TQR118' };
const APARTADO = { code: '103', plate: 'SVM903' };
const PIN = 'SG4821';

/** Puntos al norte de la plaza: 0,009° de latitud son unos 1.000 m. */
const norte = (metros: number) => ({ lat: CENTRO.lat + (metros / 1000) * 0.009, lng: CENTRO.lng });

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

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function entrar(q: { code: string; plate: string }): Promise<string> {
  const r = await call('/v1/auth/driver', {
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `viva-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

async function idDe(q: { code: string }): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(`select id from drivers where code = $1`, [q.code]);
  return rows[0]!.id;
}

interface Oferta {
  driverId: string;
  response: string;
  intento: number;
}
interface Detalle {
  id: string;
  status: string;
  driverId: string | null;
  medioPago: string;
  intentoDespacho: number;
  offers: Oferta[];
  history: { toStatus: string; note: string | null }[];
}

async function detalle(rideId: string): Promise<Detalle> {
  const d = await call(`/v1/rides/${rideId}`, { apiKey: true });
  return d.body as unknown as Detalle;
}

/** Espera a que la carrera tenga ofertas vivas para estos conductores. */
async function esperarOfertas(rideId: string, conductores: string[]): Promise<Detalle> {
  let d = await detalle(rideId);
  // La cercanía amplía de a 200 m cada 10 s: hasta 30 s para llegar a todos.
  for (let i = 0; i < 150; i++) {
    const vivas = d.offers.filter((o) => o.response === 'pending' && o.intento === d.intentoDespacho).map((o) => o.driverId);
    if (d.status === 'NOTIFIED' && conductores.every((c) => vivas.includes(c))) return d;
    await dormir(200);
    d = await detalle(rideId);
  }
  return d;
}

async function pedir(telefono: string, nombre: string, punto = CENTRO): Promise<string> {
  const creada = await call('/v1/rides', {
    apiKey: true,
    body: { customerPhone: telefono, customerName: nombre, pickup: { text: 'Carrera 11 # 12-30, Centro', point: punto } },
  });
  assert(creada.status === 201, `se pide la carrera de ${nombre}`, creada.body);
  return (creada.body as { id: string }).id;
}

async function enTurno(token: string, plate: string, punto: { lat: number; lng: number }): Promise<void> {
  await call('/v1/driver/shift/close', { method: 'POST', token });
  const abrir = await call('/v1/driver/shift/open', { token, body: { plate } });
  assert(abrir.status < 400, `abre turno con ${plate}`, abrir.body);
  await call('/v1/driver/position', { token, body: { point: punto } });
}

const corregir = (rideId: string, body: Record<string, unknown>) =>
  call(`/v1/rides/${rideId}/address`, { method: 'PATCH', apiKey: true, body });
const pagar = (rideId: string, medioPago: string) =>
  call(`/v1/rides/${rideId}/payment`, { method: 'PATCH', apiKey: true, body: { medioPago } });

/** Lo que importa de que no hubo sanción: ni suspensión ni cancelación anotada. */
async function sinSancion(driverId: string, rideId: string): Promise<void> {
  const { rows } = await pool.query<{ status: string; suspendido_hasta: Date | null }>(
    `select status, suspendido_hasta from drivers where id = $1`,
    [driverId],
  );
  assert(rows[0]?.status === 'AVAILABLE', `el conductor quedó disponible (${rows[0]?.status})`);
  assert(rows[0]?.suspendido_hasta === null, 'sin suspensión');
  const canceladas = await pool.query(`select 1 from ride_driver_cancellations where ride_id = $1 and driver_id = $2`, [rideId, driverId]);
  assert(canceladas.rowCount === 0, 'y sin cancelación a su nombre');
}

async function main(): Promise<void> {
  const prefix = randomHex(4);
  const secret = randomToken(32);
  apiKeyId = uuidv7();
  await pool.query(
    `insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-cambio-carrera-viva', $2, $3, $4)`,
    [apiKeyId, prefix, await hashSecret(secret), JSON.stringify(['rides:read', 'rides:write', 'rides:list'])],
  );
  apiKey = `tax_${prefix}_${secret}`;

  const carreras: string[] = [];
  const tokens: string[] = [];
  const idA = await idDe(A);
  const idB = await idDe(B);
  // Para dejarlos como estaban.
  const antes = await pool.query<{ id: string; capacidades: string[]; acepta_pago_electronico: boolean }>(
    `select id, capacidades, acepta_pago_electronico from drivers where id = any($1::uuid[])`,
    [[idA, idB]],
  );

  try {
    console.log('\n0. Preparación: 101 en la plaza con Nequi; 102 sin medios electrónicos');
    const activas = await call('/v1/rides?status=PENDING,NOTIFIED,ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,UNASSIGNED', { apiKey: true });
    for (const v of Array.isArray(activas.body) ? (activas.body as unknown as { id: string }[]) : []) {
      await call(`/v1/rides/${v.id}/cancel`, { apiKey: true, body: { reason: 'Limpieza de la prueba' } });
    }
    await pool.query(`update drivers set capacidades = '{nequi}', acepta_pago_electronico = false where id = $1`, [idA]);
    await pool.query(`update drivers set capacidades = '{}', acepta_pago_electronico = false where id = $1`, [idB]);
    const apartado = await entrar(APARTADO);
    await call('/v1/driver/shift/close', { method: 'POST', token: apartado });
    const tokenB = await entrar(B);
    tokens.push(tokenB);
    await call('/v1/driver/shift/close', { method: 'POST', token: tokenB });
    const tokenA = await entrar(A);
    tokens.push(tokenA);
    await enTurno(tokenA, A.plate, CENTRO);

    /* ---------------------------------------------------------------- 1 */
    console.log('\n1. Asignada y el conductor sigue cumpliendo');
    const uno = await pedir('+573001229901', 'Prueba Viva Uno');
    carreras.push(uno);
    await esperarOfertas(uno, [idA]);
    const acepta = await call(`/v1/driver/rides/${uno}/accept`, { method: 'POST', token: tokenA });
    assert(acepta.status < 400, '101 la acepta', acepta.body);

    const cerca = await corregir(uno, { text: 'Calle 14 # 11-20', point: norte(300) });
    assert(cerca.status < 300, `el punto se mueve 300 m (HTTP ${cerca.status})`, cerca.body);
    let d = await detalle(uno);
    assert(d.status === 'ASSIGNED' && d.driverId === idA, 'sigue asignada a 101', { status: d.status, driverId: d.driverId });
    const yo = await call('/v1/driver/rides/me', { token: tokenA });
    const activa = (yo.body as { activeRide?: { id: string; cambioDeDireccion: { tipo: string } | null } | null }).activeRide;
    assert(activa?.id === uno && activa.cambioDeDireccion?.tipo === 'direccion', 'y le llega el aviso de cambio de dirección', yo.body);

    const nequi = await pagar(uno, 'nequi');
    assert(nequi.status < 300, `el cliente pasa a Nequi (HTTP ${nequi.status})`, nequi.body);
    d = await detalle(uno);
    assert(d.status === 'ASSIGNED' && d.driverId === idA && d.medioPago === 'nequi', '101 recibe Nequi: sigue con ella', d);

    const indicacion = await corregir(uno, { reference: 'Portón negro' });
    assert(indicacion.status < 300, 'el cliente agrega solo una indicación');
    d = await detalle(uno);
    assert(d.status === 'ASSIGNED' && d.driverId === idA, 'una indicación no mueve a nadie');

    /* ---------------------------------------------------------------- 3 */
    console.log('\n2. Asignada y el medio de pago nuevo no lo recibe');
    const intentoAntes = d.intentoDespacho;
    const davi = await pagar(uno, 'daviplata');
    assert(davi.status < 300, `el cliente pasa a Daviplata (HTTP ${davi.status})`, davi.body);
    d = await detalle(uno);
    assert(d.driverId !== idA && ['NOTIFIED', 'UNASSIGNED'].includes(d.status), `se le suelta a 101 y vuelve a buscar (${d.status})`, d);
    assert(d.intentoDespacho > intentoAntes, `con un intento nuevo (${intentoAntes} → ${d.intentoDespacho})`);
    assert(
      d.history.some((h) => h.toStatus === 'NOTIFIED' && (h.note ?? '').includes('sin sanción')),
      'la bitácora dice por qué y que fue sin sanción',
      d.history,
    );
    await sinSancion(idA, uno);
    const libre = await call('/v1/driver/rides/me', { token: tokenA });
    assert((libre.body as { activeRide?: unknown }).activeRide === null, 'la aplicación de 101 ya no la muestra', libre.body);
    await call(`/v1/rides/${uno}/cancel`, { apiKey: true, body: { reason: 'Fin de la parte 2' } });

    /* ---------------------------------------------------------------- 2 */
    console.log('\n3. Asignada y el punto nuevo queda más lejos de hasta donde se busca taxi (3 km)');
    await call('/v1/driver/position', { token: tokenA, body: { point: CENTRO } });
    const dos = await pedir('+573001229902', 'Prueba Viva Dos');
    carreras.push(dos);
    await esperarOfertas(dos, [idA]);
    const acepta2 = await call(`/v1/driver/rides/${dos}/accept`, { method: 'POST', token: tokenA });
    assert(acepta2.status < 400, '101 la acepta', acepta2.body);
    const intento2 = (await detalle(dos)).intentoDespacho;
    const lejos = await corregir(dos, { text: 'Calle 30 # 11-50', point: norte(3500) });
    assert(lejos.status < 300, `el punto se mueve 3,5 km (HTTP ${lejos.status})`, lejos.body);
    d = await detalle(dos);
    assert(d.driverId !== idA && ['NOTIFIED', 'UNASSIGNED'].includes(d.status), `se le suelta y vuelve a buscar (${d.status})`, d);
    assert(d.intentoDespacho > intento2, `desde el principio, con un intento nuevo (${intento2} → ${d.intentoDespacho})`);
    await sinSancion(idA, dos);
    await call(`/v1/rides/${dos}/cancel`, { apiKey: true, body: { reason: 'Fin de la parte 3' } });

    /* ---------------------------------------------------------------- 4 */
    console.log('\n4. Buscando: si cambia el punto, se busca de nuevo desde ahí');
    await call('/v1/driver/position', { token: tokenA, body: { point: CENTRO } });
    await enTurno(tokenB, B.plate, norte(600));
    const tres = await pedir('+573001229903', 'Prueba Viva Tres', norte(300));
    carreras.push(tres);
    d = await esperarOfertas(tres, [idA, idB]);
    assert(d.status === 'NOTIFIED', 'a los dos les llega la oferta', d.offers);
    const intento3 = d.intentoDespacho;

    // Con el despacho por turnos el orden (al lado, turno, cercanía) depende
    // del punto: las ofertas de antes se retiran y la búsqueda empieza otra vez.
    const haciaB = await corregir(tres, { text: 'Calle 25 # 11-40', point: norte(1200) });
    assert(haciaB.status < 300, `el punto se mueve hacia 102 (HTTP ${haciaB.status})`, haciaB.body);
    d = await detalle(tres);
    const viejas = d.offers.filter((o) => o.intento === intento3);
    assert(viejas.length > 0 && viejas.every((o) => o.response === 'revoked'), 'las ofertas del punto viejo se retiran', d.offers);
    assert(['PENDING', 'NOTIFIED'].includes(d.status) && d.intentoDespacho > intento3, `y se busca de nuevo con un intento nuevo (${intento3} → ${d.intentoDespacho})`);

    const intento4 = d.intentoDespacho;
    await esperarOfertas(tres, [idB]);
    const davi2 = await pagar(tres, 'daviplata');
    assert(davi2.status < 300, `el cliente pasa a Daviplata, que nadie recibe (HTTP ${davi2.status})`, davi2.body);
    d = await detalle(tres);
    assert(
      !d.offers.some((o) => o.response === 'pending' && o.intento <= intento4),
      'a nadie le queda una oferta viva que no puede atender',
      d.offers,
    );
    assert(d.intentoDespacho > intento4, `y se vuelve a buscar desde el principio (${intento4} → ${d.intentoDespacho})`);

    console.log('\nTODO BIEN');
  } finally {
    for (const id of carreras) {
      await call(`/v1/rides/${id}/cancel`, { apiKey: true, body: { reason: 'Fin de la prueba' } });
    }
    for (const token of tokens) await call('/v1/driver/shift/close', { method: 'POST', token });
    for (const fila of antes.rows) {
      await pool.query(`update drivers set capacidades = $2, acepta_pago_electronico = $3 where id = $1`, [
        fila.id,
        fila.capacidades,
        fila.acepta_pago_electronico,
      ]);
    }
    await pool.query(`delete from api_keys where id = $1`, [apiKeyId]);
    await pool.end();
  }
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
