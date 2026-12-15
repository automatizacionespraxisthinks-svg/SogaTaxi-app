import { useSyncExternalStore } from 'react';
import { esIOS, instalada } from '@conductor/api/instalacion';
import { pedir } from './red';

/** `activos` solo cuando el servidor confirmó: es lo que permite decir «puede cerrar la aplicación». */
export type EstadoDeAvisos = 'activos' | 'apagados' | 'requiere-instalar' | 'no-hay';

let estado: EstadoDeAvisos = soportados() ? 'apagados' : esIOS() && !instalada() ? 'requiere-instalar' : 'no-hay';
const oyentes = new Set<() => void>();

function soportados(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
function cambiar(nuevo: EstadoDeAvisos): void {
  estado = nuevo;
  for (const o of oyentes) o();
}
export function useAvisos(): EstadoDeAvisos {
  return useSyncExternalStore(
    (o) => {
      oyentes.add(o);
      return () => oyentes.delete(o);
    },
    () => estado,
  );
}

function clave(base64url: string): Uint8Array<ArrayBuffer> {
  const crudo = window.atob(base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '='));
  const bytes = new Uint8Array(new ArrayBuffer(crudo.length));
  for (let i = 0; i < crudo.length; i++) bytes[i] = crudo.charCodeAt(i);
  return bytes;
}

/**
 * Activa los avisos. Con `preguntar`, llamarla dentro del toque y sin esperas
 * antes: iPhone solo muestra la pregunta del permiso en ese momento. Nunca
 * falla hacia afuera: sin avisos el taxi se pide igual.
 */
export async function activarAvisos(preguntar: boolean): Promise<void> {
  if (!soportados()) return;
  try {
    const permiso = preguntar && Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permiso !== 'granted') return cambiar('apagados');
    const { publicKey, enabled } = await pedir<{ publicKey: string | null; enabled: boolean }>('/v1/driver/push/key');
    if (!enabled || !publicKey) return cambiar('no-hay');
    const registro = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, no) => window.setTimeout(() => no(new Error('sin service worker')), 10_000)),
    ]);
    const suscripcion =
      (await registro.pushManager.getSubscription()) ??
      (await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: clave(publicKey) }));
    await pedir('/v1/cliente/avisos', { method: 'PUT', body: suscripcion.toJSON() });
    cambiar('activos');
  } catch {
    cambiar('apagados');
  }
}

export async function apagarAvisos(): Promise<void> {
  if (!soportados()) return;
  const registro = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const suscripcion = await registro?.pushManager.getSubscription().catch(() => null);
  await suscripcion?.unsubscribe().catch(() => false);
  cambiar('apagados');
}
