import { sql } from 'drizzle-orm';
import { AppError } from '../../common/problem';
import type { Database } from '../../db/db.module';

/**
 * Quién maneja qué carro (`vehicle_drivers`) se cambia desde varios lados
 * (05/12/2026): la ficha del conductor, la del vehículo, el alta y la baja de
 * un conductor y la carga del listado maestro. Dos de ellos a la vez podían
 * trabarse entre sí o dejar un carro con dos titulares.
 *
 * Cada uno, como primer paso de su transacción, pide este turno: se atienden
 * de a uno y cada cual parte de lo que dejó el anterior. Son cambios de
 * oficina, pocos y cortos; el despacho y los turnos no lo piden. Se suelta
 * solo al terminar la transacción.
 */
const TURNO_DE_VINCULOS = 7_051_205;

export async function esperarTurnoDeVinculos(tx: Database): Promise<void> {
  /*
   * Se espera a lo sumo 8 segundos (05/12/2026): la carga del listado maestro
   * tiene el turno mientras dura. Pasado eso se avisa con palabras, en vez del
   * error genérico que daría el límite de 10 segundos por consulta. Después
   * de tomarlo, el límite vuelve a ser el de siempre.
   */
  await tx.execute(sql`set local lock_timeout = '8s'`);
  try {
    await tx.execute(sql`select pg_advisory_xact_lock(${TURNO_DE_VINCULOS})`);
  } catch (error) {
    if (esperaVencida(error)) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Hay otro cambio de conductores y vehículos en curso (por ejemplo, la carga del listado). Espere un momento y vuelva a guardar.',
      );
    }
    throw error;
  }
  await tx.execute(sql`set local lock_timeout to default`);
}

/** SQLSTATE 55P03: no se tomó el turno dentro del `lock_timeout`. */
function esperaVencida(error: unknown): boolean {
  let actual: unknown = error;
  for (let nivel = 0; actual && nivel < 5; nivel++) {
    if (typeof actual === 'object' && 'code' in actual && actual.code === '55P03') return true;
    actual = (actual as { cause?: unknown }).cause;
  }
  return false;
}
