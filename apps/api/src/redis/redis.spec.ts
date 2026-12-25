import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { FALLAR_PRONTO, alTenerRedis } from './redis.module';

const mudo = { warn: vi.fn() } as unknown as Logger;
const falso = (status: string) => Object.assign(new EventEmitter(), { status }) as unknown as Redis;
const unRato = () => new Promise((listo) => setTimeout(listo, 5));

describe('lo que vive solo en Redis', () => {
  it('se deja listo al arrancar y otra vez cuando la conexión vuelve', async () => {
    const redis = falso('ready');
    const tarea = vi.fn(async () => undefined);
    await alTenerRedis(redis, mudo, 'algo', tarea);
    expect(tarea).toHaveBeenCalledTimes(1);
    redis.emit('ready');
    await unRato();
    expect(tarea).toHaveBeenCalledTimes(2);
  });

  it('con Redis caído la API arranca igual y lo hace cuando vuelve', async () => {
    const redis = falso('reconnecting');
    const tarea = vi.fn(async () => undefined);
    await alTenerRedis(redis, mudo, 'algo', tarea);
    expect(tarea).not.toHaveBeenCalled();
    redis.emit('ready');
    await unRato();
    expect(tarea).toHaveBeenCalledTimes(1);
  });

  it('si falla, lo vuelve a intentar', async () => {
    vi.useFakeTimers();
    try {
      const tarea = vi.fn().mockRejectedValueOnce(new Error('todavía no')).mockResolvedValue(undefined);
      const listo = alTenerRedis(falso('ready'), mudo, 'algo', tarea);
      await vi.advanceTimersByTimeAsync(2_500);
      await listo;
      expect(tarea).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('con Redis caído un comando falla en segundos, no se queda esperando', async () => {
  // El puerto 1 no atiende a nadie.
  const redis = new Redis('redis://127.0.0.1:1', { ...FALLAR_PRONTO });
  redis.on('error', () => undefined);
  const inicio = Date.now();
  await expect(redis.get('algo')).rejects.toThrow();
  expect(Date.now() - inicio).toBeLessThan(3_000);
  redis.disconnect();
});
