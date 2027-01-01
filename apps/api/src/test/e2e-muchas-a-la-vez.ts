import 'dotenv/config';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { hashSecret, randomHex, randomToken } from '../common/crypto';
import { CENTRO } from './coordenadas';

/**
 * Hora pico (31/12/2026): treinta clientes piden en el mismo instante, y
 * después cancelan todos a la vez. El número de la carrera y la bitácora los
 * comparte toda la empresa: ni se repiten, ni se rompen, ni hacen fila.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-muchas-a-la-vez.ts
 */
const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CLIENTES = 30;
/** Los dos primeros piden tres taxis cada uno, en un solo pedido. */
const taxisDe = (i: number) => (i < 2 ? 3 : 1);
const TAXIS = Array.from({ length: CLIENTES }, (_, i) => taxisDe(i)).reduce((a, b) => a + b, 0);

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let fallos = 0;
function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 400));
  }
}

async function main(): Promise<void> {
  const prefijo = randomHex(4);
  const secreto = randomToken(32);
  const claveId = uuidv7();
  await pool.query(`insert into api_keys (id, name, prefix, key_hash, scopes) values ($1, 'prueba-muchas', $2, $3, $4)`, [
    claveId,
    prefijo,
    await hashSecret(secreto),
    JSON.stringify(['rides:read', 'rides:write']),
  ]);
  const enviar = async (ruta: string, body: unknown) => {
    const r = await fetch(`${BASE}${ruta}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': `tax_${prefijo}_${secreto}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as unknown };
  };
  const [inicio] = (await pool.query<{ seq: string }>('select coalesce(max(seq), 0) as seq from audit_log')).rows;
  /** Los eslabones de la bitácora escritos por esta prueba que no siguen al anterior. */
  const eslabonesRotos = async () =>
    Number(
      (
        await pool.query<{ n: string }>(
          `select count(*) n from (select prev_hash, lag(hash) over (order by seq) as anterior from audit_log where seq >= $1) t
            where anterior is not null and prev_hash <> anterior`,
          [inicio!.seq],
        )
      ).rows[0]!.n,
    );
  const telefonos = Array.from({ length: CLIENTES }, (_, i) => `+5730077${String(10_000 + i)}`);
  const suyas = async () =>
    (
      await pool.query<{ id: string; code: string; status: string }>(
        `select r.id, r.code, r.status from rides r join customers c on c.id = r.customer_id
          where c.phone = any($1) and r.created_at > now() - interval '5 minutes' order by r.code`,
        [telefonos],
      )
    ).rows;

  try {
    await pool.query(
      `update rides set status = 'CANCELLED', cancelled_by = 'system', finished_at = now(), created_at = created_at - interval '1 hour'
        where customer_id in (select id from customers where phone = any($1))`,
      [telefonos],
    );

    console.log(`\n1. ${CLIENTES} clientes piden ${TAXIS} taxis en el mismo instante`);
    const desde = Date.now();
    const pedidos = await Promise.all(
      telefonos.map((customerPhone, i) =>
        enviar('/v1/rides', {
          customerPhone,
          customerName: `Prueba Muchas ${i}`,
          pickup: { text: 'Carrera 21 # 24-18', point: CENTRO },
          ...(taxisDe(i) > 1 ? { cantidad: taxisDe(i) } : {}),
        }),
      ),
    );
    const tardo = Date.now() - desde;
    assert(pedidos.every((p) => p.status === 201), 'entran todos', pedidos.filter((p) => p.status !== 201));
    assert(tardo < 10_000, `sin hacer fila (${tardo} ms)`);
    const creadas = await suyas();
    assert(creadas.length === TAXIS, `quedan ${TAXIS} carreras (${creadas.length})`);
    assert(new Set(creadas.map((c) => c.code)).size === creadas.length, 'ningún número se repite');
    const anotadas = await pool.query<{ n: string }>(
      `select count(*) n from audit_log where seq > $1 and action = 'Creó carrera' and entity_id = any($2)`,
      [inicio!.seq, creadas.map((c) => c.code)],
    );
    assert(Number(anotadas.rows[0]!.n) === TAXIS, `cada una quedó una vez en la bitácora (${anotadas.rows[0]!.n})`);
    assert((await eslabonesRotos()) === 0, 'y la bitácora sigue completa');

    console.log('\n2. Todos cancelan a la vez');
    const canceladas = await Promise.all(creadas.map((c) => enviar(`/v1/rides/${c.id}/cancel`, { reason: 'Prueba de hora pico' })));
    assert(canceladas.every((c) => c.status < 300), 'todas se cancelan', canceladas.filter((c) => c.status >= 300));
    assert((await suyas()).every((c) => c.status === 'CANCELLED'), 'y quedan canceladas');
    assert((await eslabonesRotos()) === 0, 'la bitácora sigue completa');
  } finally {
    await pool.query('delete from api_keys where id = $1', [claveId]);
    await pool.end();
  }
  console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  process.exit(fallos === 0 ? 0 : 1);
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
