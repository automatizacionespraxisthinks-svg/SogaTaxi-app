import 'dotenv/config';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { uuidv7 } from 'uuidv7';
import { AVISO_SESION_VENCIDA } from '@tax/shared';
import { documentHash, encryptColumn, hashSecret } from '../common/crypto';

/**
 * El acceso del conductor (02/12/2026), de extremo a extremo.
 *
 *  - se entra con la cédula y un código de seis caracteres;
 *  - quien tiene cédula ya no entra con su código de conductor, y quien no
 *    la tiene cargada todavía sí;
 *  - el PIN viejo de cuatro dígitos no entra, ni siendo el correcto;
 *  - la sesión se cierra sola a los quince días sin abrir turno, con su
 *    aviso, y no antes.
 *
 * Con la API corriendo:
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-acceso.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CLAVE = process.env.ENCRYPTION_KEY!;

/** Cédulas y códigos que no existen: son de esta prueba y se borran al final. */
const CON_CEDULA = { code: '98001', cedula: '9900000001', acceso: 'AB12CD' };
const SIN_CEDULA = { code: '98002', acceso: 'ZX98YW' };
const CON_PIN_VIEJO = { code: '98003', cedula: '9900000003', acceso: '4821' };
const TODOS = [CON_CEDULA.code, SIN_CEDULA.code, CON_PIN_VIEJO.code];

let fallos = 0;
function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 400));
  }
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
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

const entrar = (usuario: string, codigo: string, celular: string) =>
  call('/v1/auth/driver', { body: { code: usuario, pin: codigo, device: 'prueba', install: `acceso-${celular}` } });

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const ids = new Map<string, string>();
  const inicio = new Date();

  const limpiar = async () => {
    const { rows } = await pool.query<{ id: string }>('select id from drivers where code = any($1::text[])', [TODOS]);
    const quienes = rows.map((r) => r.id);
    await pool.query('delete from driver_shifts where driver_id = any($1::uuid[])', [quienes]);
    await pool.query('delete from driver_devices where driver_id = any($1::uuid[])', [quienes]);
    await pool.query('delete from drivers where id = any($1::uuid[])', [quienes]);
  };

  const crear = async (q: { code: string; cedula?: string; acceso: string }) => {
    const id = uuidv7();
    ids.set(q.code, id);
    await pool.query(
      `insert into drivers (id, code, name, phone, pin_hash, document_encrypted, document_hash)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        q.code,
        `Prueba de acceso ${q.code}`,
        `+57300${q.code}00`,
        await hashSecret(q.acceso),
        q.cedula ? encryptColumn(CLAVE, q.cedula) : null,
        q.cedula ? documentHash(CLAVE, q.cedula) : null,
      ],
    );
  };

  /** Como si hubiera entrado en ese celular hace `dias` días. */
  const entroHace = (code: string, dias: number) =>
    pool.query(`update driver_devices set login_at = now() - make_interval(days => $2) where driver_id = $1 and revoked_at is null`, [
      ids.get(code),
      dias,
    ]);

  await limpiar();
  try {
    for (const q of [CON_CEDULA, SIN_CEDULA, CON_PIN_VIEJO]) await crear(q);

    console.log('\n1. Se entra con la cédula y el código de seis caracteres');
    const bien = await entrar(CON_CEDULA.cedula, CON_CEDULA.acceso, 'a');
    assert(bien.status < 400 && typeof bien.body.token === 'string', `entra (HTTP ${bien.status})`, bien.body);
    const conPuntos = await entrar('9.900.000.001', ' ab12cd ', 'a');
    assert(conPuntos.status < 400, 'también con puntos en la cédula y el código en minúscula', conPuntos.body);
    const token = conPuntos.body.token as string;
    const yo = await call('/v1/driver/rides/me', { token });
    assert(yo.status === 200, 'y la sesión sirve', yo.body);

    console.log('\n2. Lo que no entra');
    const mal = await entrar(CON_CEDULA.cedula, 'AB12CE', 'b');
    assert(mal.status === 401, `un código equivocado: 401 (${mal.status})`);
    const porCodigo = await entrar(CON_CEDULA.code, CON_CEDULA.acceso, 'b');
    assert(porCodigo.status === 401, `quien tiene cédula ya no entra con su código de conductor (${porCodigo.status})`);
    assert(porCodigo.body.detail === mal.body.detail, 'y la respuesta es la misma: no se sabe qué falló');
    const viejo = await entrar(CON_PIN_VIEJO.cedula, CON_PIN_VIEJO.acceso, 'c');
    assert(viejo.status === 401, `el PIN viejo de cuatro dígitos no entra, aunque sea el correcto (${viejo.status})`);
    const inexistente = await entrar('1234567890', 'AB12CD', 'd');
    assert(inexistente.status === 401 && inexistente.body.detail === mal.body.detail, 'una cédula que no existe responde igual');

    console.log('\n3. Sin cédula cargada todavía: entra con su código de conductor');
    const sinCedula = await entrar(SIN_CEDULA.code, SIN_CEDULA.acceso, 'e');
    assert(sinCedula.status < 400, `entra (HTTP ${sinCedula.status})`, sinCedula.body);

    console.log('\n4. Quince días sin abrir turno');
    await entroHace(CON_CEDULA.code, 14);
    assert((await call('/v1/driver/rides/me', { token })).status === 200, 'a los 14 días sigue abierta');

    const { rows: carro } = await pool.query<{ id: string }>('select id from vehicles limit 1');
    await entroHace(CON_CEDULA.code, 40);
    await pool.query(
      `insert into driver_shifts (id, driver_id, vehicle_id, started_at, ended_at, cierre)
       values ($1, $2, $3, now() - interval '3 days 4 hours', now() - interval '3 days', 'conductor')`,
      [uuidv7(), ids.get(CON_CEDULA.code), carro[0]!.id],
    );
    assert((await call('/v1/driver/rides/me', { token })).status === 200, 'entró hace 40 días pero trabajó hace 3: sigue abierta');

    await pool.query(`update driver_shifts set started_at = now() - interval '20 days', ended_at = null, cierre = null where driver_id = $1`, [
      ids.get(CON_CEDULA.code),
    ]);
    assert((await call('/v1/driver/rides/me', { token })).status === 200, 'con un turno abierto no se cierra, por viejo que sea');

    await pool.query(`update driver_shifts set ended_at = now() - interval '16 days', cierre = 'conductor' where driver_id = $1`, [
      ids.get(CON_CEDULA.code),
    ]);
    const vencida = await call('/v1/driver/rides/me', { token });
    assert(vencida.status === 401, `16 días sin turno: la sesión se cierra (${vencida.status})`, vencida.body);
    assert(String(vencida.body.detail ?? '').startsWith(AVISO_SESION_VENCIDA), 'y dice por qué', vencida.body.detail);
    const otraVez = await call('/v1/driver/rides/me', { token });
    assert(otraVez.status === 401 && String(otraVez.body.detail ?? '').startsWith(AVISO_SESION_VENCIDA), 'el aviso se mantiene al reintentar');
    const { rows: celular } = await pool.query<{ expired: boolean; revoked: boolean; push: string | null }>(
      `select expired_at is not null as expired, revoked_at is not null as revoked, push_subscription as push
         from driver_devices where driver_id = $1 order by created_at desc limit 1`,
      [ids.get(CON_CEDULA.code)],
    );
    assert(celular[0]?.expired === true && celular[0]?.revoked === true && celular[0]?.push === null, 'el celular queda cerrado y sin avisos', celular[0]);
    const { rows: bitacora } = await pool.query<{ n: number }>(
      // La bitácora no se borra: se cuentan solo las líneas de esta corrida.
      `select count(*)::int n from audit_log where entity = 'drivers' and entity_id = $1 and action like 'Cerró la sesión de un conductor por%' and at >= $2`,
      [CON_CEDULA.code, inicio],
    );
    assert(bitacora[0]!.n === 1, 'queda una sola línea en la bitácora', bitacora[0]);

    console.log('\n5. Vuelve a entrar con su cédula y su código');
    const vuelve = await entrar(CON_CEDULA.cedula, CON_CEDULA.acceso, 'a');
    assert(vuelve.status < 400, `entra (HTTP ${vuelve.status})`, vuelve.body);
    assert((await call('/v1/driver/rides/me', { token: vuelve.body.token as string })).status === 200, 'y la sesión nueva sirve');

    console.log('\n6. Con cinco códigos malos se frena, y el código nuevo entra de una vez');
    for (let i = 0; i < 5; i++) await entrar(CON_CEDULA.cedula, 'MALO99', 'a');
    assert((await entrar(CON_CEDULA.cedula, CON_CEDULA.acceso, 'a')).status === 401, 'frenado, ni el bueno entra');
    await pool.query('update drivers set pin_hash = $2, failed_attempts = 0, locked_until = null where code = $1', [
      CON_CEDULA.code,
      await hashSecret('NV3VAC'),
    ]);
    const conNuevo = await entrar(CON_CEDULA.cedula, 'NV3VAC', 'a');
    assert(conNuevo.status < 400, `con el código nuevo entra (HTTP ${conNuevo.status})`, conNuevo.body);

    console.log('\n7. Media flota entra por la misma red; quien prueba códigos se frena');
    const redis = new Redis(process.env.REDIS_URL!, { keyPrefix: process.env.REDIS_PREFIX ?? 'tax:' });
    const prefijo = process.env.REDIS_PREFIX ?? 'tax:';
    const [deLaRed] = (await redis.keys(`${prefijo}acceso:conductor:red:*`)).map((k) => k.slice(prefijo.length));
    const antes = Number(await redis.get(deLaRed!));
    // Una tras otra: a la vez, al mismo conductor lo frena su propio tope.
    const seguidas: number[] = [];
    for (let i = 0; i < 25; i++) seguidas.push((await entrar(CON_CEDULA.cedula, 'NV3VAC', 'a')).status);
    assert(seguidas.every((x) => x < 400), '25 entradas seguidas desde una red entran todas', seguidas);
    assert(Number(await redis.get(deLaRed!)) === antes, 'y entrar bien no gasta la cuenta de códigos malos');
    await redis.set(deLaRed!, 60, 'KEEPTTL');
    const frenada = await entrar(SIN_CEDULA.code, SIN_CEDULA.acceso, 'b');
    assert(frenada.status === 429, `con sesenta códigos malos en esa red, se frena (${frenada.status})`, frenada.body);
    assert((await redis.get(deLaRed!)) === '60', 'y la frenada no alarga la cuenta');
    await redis.del(deLaRed!);
    assert((await entrar(SIN_CEDULA.code, SIN_CEDULA.acceso, 'b')).status < 400, 'al bajar vuelve a entrar');
    assert(antes >= 5, 'los códigos malos de antes sí quedaron contados', antes);
    await redis.quit();

    console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  } finally {
    await limpiar();
    await pool.end();
  }
  process.exit(fallos === 0 ? 0 : 1);
}

void main();
