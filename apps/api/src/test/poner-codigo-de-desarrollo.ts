/**
 * Pone el código de acceso de desarrollo (`SG4821`) a los conductores de la
 * semilla en una base local que ya existía con el PIN viejo `4821`.
 *
 *   pnpm --filter @tax/api exec tsx src/test/poner-codigo-de-desarrollo.ts
 *
 * Solo para desarrollo: se niega a correr en producción.
 */
import 'dotenv/config';
import { Pool } from 'pg';
import { hashSecret } from '../common/crypto';

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Esto no se corre en producción.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const { rowCount } = await pool.query(
    `update drivers set pin_hash = $1, access_code_at = now(), access_code_by = 'Semilla', failed_attempts = 0, locked_until = null
      where code = any($2::text[])`,
    [await hashSecret('SG4821'), ['101', '102', '103', '104', '105']],
  );
  console.log(`Conductores de la semilla con el código de desarrollo: ${rowCount}`);
  await pool.end();
}

void main();
