import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resistirCortes } from '../db/db.module';

/**
 * Un corte de la base no tumba la API (16/12/2026). Contra PostgreSQL de
 * verdad: otra conexión les corta la suya, que es lo que pasa al reiniciarse.
 * Si el `error` quedara sin escuchar, Vitest marcaría la corrida como fallida.
 */
const URL = process.env.DATABASE_URL ?? 'postgres://tax:tax_dev_password@localhost:55432/tax';

let verdugo: Pool;
beforeAll(() => {
  verdugo = new Pool({ connectionString: URL, max: 1 });
});
afterAll(async () => {
  await verdugo.end();
});

const cortar = (pid: number) => verdugo.query('select pg_terminate_backend($1)', [pid]);
const esperar = (ms: number) => new Promise((listo) => setTimeout(listo, ms));

describe('resistirCortes', () => {
  it('con la conexión en reposo: avisa una vez y la siguiente consulta funciona', async () => {
    const errores: string[] = [];
    const pool = resistirCortes(new Pool({ connectionString: URL, max: 1 }), (e) => errores.push(e.message));
    const { rows } = await pool.query<{ pid: number }>('select pg_backend_pid() as pid');
    await cortar(rows[0]!.pid);
    await esperar(200);
    expect(errores).toHaveLength(1);
    expect((await pool.query('select 1 as uno')).rows[0]).toEqual({ uno: 1 });
    await pool.end();
  });

  it('con la conexión prestada a una transacción: falla esa y nada más', async () => {
    const pool = resistirCortes(new Pool({ connectionString: URL, max: 1 }), () => undefined);
    const conexion = await pool.connect();
    await conexion.query('begin');
    const { rows } = await conexion.query<{ pid: number }>('select pg_backend_pid() as pid');
    await cortar(rows[0]!.pid);
    await esperar(200);
    await expect(conexion.query('select 1')).rejects.toThrow();
    conexion.release(true);
    expect((await pool.query('select 1 as uno')).rows[0]).toEqual({ uno: 1 });
    await pool.end();
  });

  it('la que nadie devuelve: el pool recupera su puesto', async () => {
    const pool = resistirCortes(new Pool({ connectionString: URL, max: 1 }), () => undefined, 300);
    const conexion = await pool.connect();
    const { rows } = await conexion.query<{ pid: number }>('select pg_backend_pid() as pid');
    await cortar(rows[0]!.pid);
    // Sin la red, con un solo puesto esta consulta esperaría para siempre.
    expect((await pool.query('select 1 as uno')).rows[0]).toEqual({ uno: 1 });
    expect(pool.totalCount).toBe(1);
    await pool.end();
  });
});
