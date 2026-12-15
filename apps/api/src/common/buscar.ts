import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

const CON_TILDE = 'ÁÉÍÓÚÜÑáéíóúüñ';
const SIN_TILDE = 'AEIOUUNaeiouun';

/** Lo escrito, sin tildes y con `%` y `_` como letras, listo para un `ilike`. */
export function patronDeBusqueda(escrito: string): string {
  const limpio = escrito.trim().replace(/[ÁÉÍÓÚÜÑáéíóúüñ]/g, (c) => SIN_TILDE[CON_TILDE.indexOf(c)]!);
  return `%${limpio.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** `columna` contiene el patrón, con o sin tildes: «Perez» encuentra «Pérez» (15/12/2026). */
export function contiene(columna: AnyColumn | SQL, patron: string): SQL {
  return sql`translate(${columna}, ${sql.raw(`'${CON_TILDE}'`)}, ${sql.raw(`'${SIN_TILDE}'`)}) ilike ${patron}`;
}
