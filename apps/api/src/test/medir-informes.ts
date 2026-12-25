/**
 * Cuánto congela el proceso un informe grande (24/12/2026): inserta carreras
 * de mentira dentro de una transacción que se deshace y mide cada paso.
 *
 *     npx tsx --env-file=.env src/test/medir-informes.ts 30000
 */
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { performance } from 'node:perf_hooks';
import * as schema from '../db/schema';
import type { Database } from '../db/db.module';
import { leerPeriodo, resumir } from '../modules/reports/exports.data';
import { generarExcel } from '../modules/reports/exports.xlsx';

const N = Number(process.argv[2] ?? 30_000);
const url = process.env.DATABASE_URL ?? '';
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) throw new Error('Solo contra la base local');

async function main() {
  const pool = new Pool({ connectionString: url, max: 1 });
  const cliente = await pool.connect();
  const db = drizzle(cliente, { schema, casing: 'snake_case' }) as unknown as Database;
  const medir = async <T>(que: string, f: () => Promise<T> | T): Promise<T> => {
    // Cuánto se pasa de largo un reloj de 5 ms: lo que el proceso estuvo sin atender a nadie.
    let peor = 0;
    let antes = performance.now();
    const vigia = setInterval(() => {
      peor = Math.max(peor, performance.now() - antes - 5);
      antes = performance.now();
    }, 5);
    await new Promise((listo) => setTimeout(listo, 30));
    const t = performance.now();
    const r = await f();
    await new Promise((listo) => setTimeout(listo, 20));
    clearInterval(vigia);
    console.log(`  ${que}: ${Math.round(performance.now() - t)} ms · congelado hasta ${Math.round(peor)} ms · ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
    return r;
  };
  try {
    await cliente.query('begin');
    await cliente.query(
      `insert into rides select (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(), 'code', 'MED-' || n, 'status', 'COMPLETED',
         'created_at', now() - (n % 90) * interval '1 day' - (n % 1440) * interval '1 minute'))).*
         from rides r, generate_series(1, $1::int) n
        where r.id = (select id from rides where status = 'COMPLETED' limit 1)`,
      [N],
    );
    const dia = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
    const periodo = await medir('leer', () => leerPeriodo(db, { desde: dia(92), hasta: dia(0) } as never));
    console.log(`  ${periodo.filas.length} carreras`);
    await medir('resumir', () => resumir(periodo.filas, periodo.dias, periodo.abandonos));
    const libro = await medir('Excel', () => generarExcel(periodo, { tipo: 'carreras', titulo: 'Medida', pedidoPor: 'Prueba' }));
    console.log(`  ${Math.round(libro.length / 1024)} KB`);
  } finally {
    await cliente.query('rollback');
    cliente.release();
    await pool.end();
  }
}
void main();
