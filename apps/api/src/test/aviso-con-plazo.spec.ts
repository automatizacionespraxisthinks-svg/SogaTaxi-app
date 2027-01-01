import { beforeEach, describe, expect, it, vi } from 'vitest';

const enviar = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: enviar, setVapidDetails: vi.fn() }, WebPushError: class extends Error {} }));

import { PushService } from '../modules/push/push.service';

const SUSCRIPCION = JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/prueba', keys: { p256dh: 'a', auth: 'b' } });

/**
 * 31/12/2026: el reenvío se espera dentro de la cola del despacho. Un servicio
 * de avisos que no contesta no puede dejar sin puestos a las carreras.
 */
describe('los avisos al celular llevan plazo', () => {
  let push: PushService;
  beforeEach(() => {
    enviar.mockReset().mockResolvedValue({});
    push = new PushService({ pushTargetsFor: async () => [{ deviceId: 'd', subscription: SUSCRIPCION }], clearPushSubscription: vi.fn() } as never);
    (push as unknown as { enabled: boolean }).enabled = true;
  });

  it('al conductor', async () => {
    expect(await push.notifyAviso('c', { clave: 'a-b', titulo: 't', cuerpo: 'c' })).toBe('enviado');
    expect(enviar.mock.calls[0]![2].timeout).toBeLessThanOrEqual(5_000);
  });

  it('al cliente', async () => {
    expect(await push.avisarSuscripcion(SUSCRIPCION, { clave: 'a-b', titulo: 't', cuerpo: 'c' })).toBe('enviado');
    expect(enviar.mock.calls[0]![2].timeout).toBeLessThanOrEqual(5_000);
  });
});
