import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { CENTRO } from './coordenadas';

/**
 * Nueva carrera (01/01/2027): de un mismo celular piden varias personas. Cada
 * carrera conserva el nombre de quien la pidió, la oficina ve los últimos
 * cinco, y cada lugar vuelve con su referencia.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-nombres-y-lugares.ts
 */
const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const TELEFONO = '+573007712345';
const USUARIO = '01a20000-0000-7000-8000-0000000a0d27';
const SESION = `token-e2e-nombres-${Date.now()}`;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let fallos = 0;
function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 500));
  }
}

async function panel<T>(ruta: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${BASE}${ruta}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `tax_session=${SESION}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as T };
}

interface Cliente {
  nombre: string | null;
  nombres: { nombre: string; ultima: string | null }[];
  recogidas: { texto: string; referencia: string | null; punto: unknown; veces: number }[];
}
const cliente = async () => (await panel<{ cliente: Cliente | null }>('/v1/admin/rides/cliente', { telefono: TELEFONO })).body.cliente;

/** Pide y cancela: lo que importa es lo que queda recordado. */
async function pedir(nombre: string, texto: string, referencia?: string): Promise<string> {
  const r = await panel<{ id: string }>('/v1/admin/rides', {
    customerPhone: TELEFONO,
    customerName: nombre,
    pickup: { text: texto, point: CENTRO, ...(referencia ? { reference: referencia } : {}) },
    vehicleType: 'sedan',
    passengers: 1,
    cantidad: 1,
    pagoElectronico: false,
    medioPago: 'efectivo',
  });
  if (r.status !== 201) throw new Error(`no se pudo crear la carrera (HTTP ${r.status}): ${JSON.stringify(r.body)}`);
  const c = await panel(`/v1/admin/rides/${r.body.id}/cancel`, { reason: 'Prueba de nombres' });
  if (c.status >= 300) throw new Error(`no se pudo cancelar (HTTP ${c.status})`);
  return r.body.id;
}
const nombreDe = async (id: string) => (await panel<{ customerName: string | null; nombreCliente?: string }>(`/v1/admin/rides/${id}`)).body;

async function limpiar() {
  const ids = (await pool.query<{ id: string }>(`select r.id from rides r join customers c on c.id = r.customer_id where c.phone = $1`, [TELEFONO])).rows.map((r) => r.id);
  await pool.query(`update rides set status = 'CANCELLED', finished_at = coalesce(finished_at, now()) where id = any($1)`, [ids]);
  // El celular de prueba empieza como nuevo; sus carreras viejas quedan con otro.
  await pool.query(`update customers set phone = 'prueba-nombres:' || id where phone = $1`, [TELEFONO]);
}

async function main(): Promise<void> {
  await pool.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-nombres@sogataxi.local', 'Prueba Nombres', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await pool.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  try {
    await limpiar();
    console.log('\n1. Cada carrera conserva el nombre de quien la pidió');
    assert((await cliente()) === null, 'un celular nuevo no trae nada');
    const deMarta = await pedir('Marta Gómez', 'Calle 11 # 10-45', 'portón verde');
    const deCarlos = await pedir('Carlos Gómez', 'Carrera 10 # 14-20', 'frente al parque');
    const marta = await nombreDe(deMarta);
    assert(marta.customerName === 'Marta Gómez', 'la de Marta sigue siendo de Marta después de que pidió Carlos', marta.customerName);
    assert(!('nombreCliente' in marta), 'y el nombre no va dos veces en la respuesta');
    assert((await nombreDe(deCarlos)).customerName === 'Carlos Gómez', 'la de Carlos es de Carlos');
    const buscadas = (await panel<{ id: string }[]>(`/v1/admin/rides?q=${encodeURIComponent('marta gomez')}&limit=200`)).body;
    assert(buscadas.some((r) => r.id === deMarta) && !buscadas.some((r) => r.id === deCarlos), 'buscando «marta gomez» sale la suya y no la de Carlos');

    console.log('\n2. Los últimos cinco nombres');
    let c = (await cliente())!;
    assert(c.nombre === 'Carlos Gómez', 'el que se pone solo es el último');
    assert(c.nombres.map((n) => n.nombre).join() === 'Carlos Gómez,Marta Gómez', 'del más reciente al más viejo', c.nombres);
    await pedir('Luz Pérez', 'Calle 20 # 9-15');
    await pedir('Andrés Gómez', 'Calle 21 # 9-15');
    await pedir('Rosa Pérez', 'Calle 22 # 9-15');
    await pedir('marta gomez', 'cl 11 no 10 45');
    await pedir('Pedro Ruiz', 'Calle 23 # 9-15');
    c = (await cliente())!;
    assert(c.nombres.map((n) => n.nombre).join() === 'Pedro Ruiz,marta gomez,Rosa Pérez,Andrés Gómez,Luz Pérez', 'salen cinco, sin repetir a Marta, y el más viejo se va', c.nombres);
    assert(c.nombres.every((n) => n.ultima), 'cada uno con cuándo fue la última vez');

    console.log('\n3. Cada lugar con su referencia');
    const casa = c.recogidas.find((r) => r.veces === 2);
    assert(Boolean(casa?.texto.endsWith('cl 11 no 10 45')), '«cl 11 no 10 45» y «Calle 11 # 10-45» son el mismo lugar', c.recogidas);
    assert(casa?.referencia === 'portón verde', 'pedirla un día sin referencia no borra la que tenía', casa);
    assert(c.recogidas.find((r) => r.texto.includes('Carrera 10'))?.referencia === 'frente al parque', 'cada lugar lleva la suya');
    await pedir('Marta Gómez', 'Calle 11 # 10-45', 'portón azul');
    c = (await cliente())!;
    assert(c.recogidas[0]?.referencia === 'portón azul' && c.recogidas[0].veces === 3, 'al corregirla, la próxima vez sale la corregida', c.recogidas[0]);

    console.log('\n4. El titular puede pedir que se borren');
    const [fila] = (await pool.query<{ id: string }>('select id from customers where phone = $1', [TELEFONO])).rows;
    const datos = (await panel<{ carreras: { aNombreDe: string | null }[] }>(`/v1/admin/customers/${fila!.id}/datos`)).body;
    assert(datos.carreras.some((r) => r.aNombreDe === 'Luz Pérez'), 'la consulta de sus datos incluye los nombres');
    const borrado = await panel(`/v1/admin/customers/${fila!.id}/suprimir`, { motivo: 'Prueba: el titular lo pidió' });
    assert(borrado.status < 300, 'se suprimen', borrado);
    const quedan = (await pool.query<{ n: string }>('select count(*) n from rides where customer_id = $1 and nombre_cliente is not null', [fila!.id])).rows[0]!.n;
    assert(Number(quedan) === 0, 'y ningún nombre queda en sus carreras', quedan);
    assert((await cliente()) === null, 'el celular vuelve a salir como nuevo');
  } finally {
    await limpiar().catch(() => undefined);
    await pool.query('delete from sessions where user_id = $1', [USUARIO]);
    await pool.end();
  }
  console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  process.exit(fallos === 0 ? 0 : 1);
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
