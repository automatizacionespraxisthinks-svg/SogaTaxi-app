import type { Redis } from 'ioredis';

/**
 * Suma uno (o `cuantos`) y pone la caducidad en el mismo paso. En dos, si el proceso caía
 * en medio, la clave quedaba sin caducar y el tope puesto para siempre. La
 * caducidad solo se pone al crearla: los intentos no alargan la espera.
 */
const CONTAR =
  "local n = redis.call('incrby', KEYS[1], ARGV[2]) if redis.call('ttl', KEYS[1]) < 0 then redis.call('expire', KEYS[1], ARGV[1]) end return n";

export async function contar(redis: Redis, clave: string, segundos: number, cuantos = 1): Promise<number> {
  return Number(await redis.eval(CONTAR, 1, clave, String(segundos), String(cuantos)));
}
