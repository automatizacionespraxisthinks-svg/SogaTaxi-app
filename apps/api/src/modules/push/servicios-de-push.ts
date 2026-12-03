import { loadEnv } from '../../config/env';

/**
 * Los servicios de push de los navegadores (03/12/2026). La API le hace un
 * POST al `endpoint` en cada oferta: aceptar cualquier dirección dejaba que
 * un teléfono la hiciera llamar a máquinas de la red interna.
 *
 * Lo usan el controlador, al guardar una suscripción, y el servicio, al
 * enviar: una guardada antes de existir esta lista no debe seguir sirviendo.
 */
const SERVICIOS_DE_PUSH = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function esServicioDePush(direccion: string): boolean {
  try {
    const url = new URL(direccion);
    if (url.protocol !== 'https:') return false;
    // Fuera de producción, también el servicio falso de la prueba e2e-push.
    if (loadEnv().NODE_ENV !== 'production' && url.hostname === 'localhost') return true;
    return !url.port && SERVICIOS_DE_PUSH.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}
