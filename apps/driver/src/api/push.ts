import { api } from './client';
import { esIOS, instalada } from './instalacion';

/**
 * Suscripción a Web Push (ADR-07).
 *
 * Es el respaldo del socket: mientras la aplicación está abierta las ofertas
 * llegan por socket en milisegundos; esto es lo que despierta el teléfono
 * cuando está bloqueado o la aplicación cerrada. La oleada 1 dura 45
 * segundos, así que sin esto un conductor con el celular en el bolsillo se
 * queda fuera.
 */

/*
 * `activo` solo cuando la API confirmó la suscripción (03/12/2026). Antes
 * bastaba el permiso del teléfono para decir «te avisamos aunque cierres la
 * aplicación», aunque el registro en la API hubiera fallado sin que nadie se
 * enterara. Ahora:
 *  - `permitido`: hay permiso, la suscripción todavía no está confirmada.
 *  - `error`: se intentó registrar y falló; el conductor lo ve y reintenta.
 */
export type PushState =
  | 'activo'
  | 'permitido'
  | 'error'
  | 'sin-permiso'
  | 'denegado'
  | 'requiere-instalar'
  | 'no-soportado';

export function pushSupport(): PushState {
  if (!('serviceWorker' in navigator) || !('Notification' in window)) {
    return esIOS() && !instalada() ? 'requiere-instalar' : 'no-soportado';
  }
  if (!('PushManager' in window)) {
    return esIOS() && !instalada() ? 'requiere-instalar' : 'no-soportado';
  }

  if (Notification.permission === 'granted') return 'permitido';
  if (Notification.permission === 'denied') return 'denegado';
  return 'sin-permiso';
}

/**
 * Pide el permiso de avisos YA, dentro del toque del conductor (03/12/2026).
 *
 * Safari en iPhone solo muestra la pregunta si `requestPermission()` se llama
 * en el mismo gesto, sin ninguna espera antes: antes iba después de pedir la
 * clave a la API y, con esa espera de red, iPhone no preguntaba nada. Por eso
 * se llama lo primero en el manejador del toque, y la red viene después en
 * `enablePush`. El costo: se pregunta aunque el servidor no tenga claves
 * VAPID, cosa que en producción no pasa.
 *
 * Devuelve `undefined` si no hay nada que preguntar (ya decidido o sin soporte).
 */
export function pedirPermisoDeAvisos(): Promise<NotificationPermission> | undefined {
  if (pushSupport() !== 'sin-permiso') return undefined;
  try {
    // Safari viejo usa la forma con función de retorno y no devuelve promesa.
    return new Promise<NotificationPermission>((resolve) => {
      const resultado = Notification.requestPermission(resolve);
      if (resultado) void resultado.then(resolve, () => resolve(Notification.permission));
    });
  } catch {
    return undefined;
  }
}

/**
 * La clave VAPID viaja en base64url y el navegador la quiere en bytes.
 * Se reserva el búfer explícitamente para que el tipo sea `ArrayBuffer` y no
 * el `ArrayBufferLike` que `applicationServerKey` rechaza.
 */
function keyToBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * Registra el teléfono en la API, con el permiso ya pedido.
 *
 * Se llama al abrir el turno, no al abrir la aplicación: pedir permiso de
 * notificaciones nada más entrar es la forma más rápida de que lo denieguen
 * para siempre, y denegado no se puede volver a preguntar desde la web.
 *
 * `permiso` es lo que devolvió `pedirPermisoDeAvisos()` en el toque; sin él
 * vale el permiso que ya tenga el teléfono (aquí no se pregunta: fuera de un
 * toque, iPhone no mostraría nada). Si la red o el registro fallan, lanza: el
 * que llama muestra el estado `error` en vez de tragárselo (03/12/2026).
 */
export async function enablePush(permiso?: Promise<NotificationPermission>): Promise<PushState> {
  const support = pushSupport();
  if (support === 'no-soportado' || support === 'requiere-instalar' || support === 'denegado') {
    return support;
  }

  const permission = permiso ? await permiso : Notification.permission;
  if (permission !== 'granted') return permission === 'denied' ? 'denegado' : 'sin-permiso';

  const { publicKey, enabled } = await api.get<{ publicKey: string | null; enabled: boolean }>(
    '/v1/driver/push/key',
  );

  // El servidor no tiene claves VAPID configuradas: no hay avisos que dar.
  if (!enabled || !publicKey) return 'no-soportado';

  // Si el service worker no se registró (navegador dentro de otra app, modo
  // privado), `ready` no termina nunca: con el plazo sale «error» y
  // «Reintentar» en vez de «Activando los avisos…» para siempre (13/12/2026).
  const registration = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, rechazar) =>
      window.setTimeout(() => rechazar(new Error('El service worker no está listo')), 10_000),
    ),
  ]);

  // Si ya había una suscripción se reutiliza: volver a suscribirse genera un
  // endpoint nuevo y deja el anterior muerto en la base.
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      // Obligatorio en Chrome: no se admiten avisos silenciosos sin mostrar
      // nada al usuario.
      userVisibleOnly: true,
      applicationServerKey: keyToBytes(publicKey),
    }));

  await api.post('/v1/driver/push/subscribe', subscription.toJSON());
  return 'activo';
}

/** Al cerrar el turno el teléfono deja de recibir ofertas. */
export async function disablePush(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    // Si el navegador no deja desuscribir, al menos el servidor deja de
    // tener a dónde enviar.
  }

  await api.delete('/v1/driver/push/subscribe').catch(() => undefined);
}
