import { sha256Hex } from './crypto';

/**
 * La ruta con la que decidir el cubo y el tope (03/12/2026): la que Fastify
 * resolvió, no `request.url` tal cual llegó. `POST /v1/auth/%73ession` llega
 * al acceso de la oficina, pero su `url` no es `/v1/auth/session` y se contaba
 * como una petición cualquiera, con tope de 240 y no de 20. Si la petición no
 * casó con ninguna ruta (un 404), no hay ruta resuelta: queda la `url`.
 */
export function rutaDeLimite(request: { url: string; routeOptions?: { url?: string } }): string {
  return request.routeOptions?.url || request.url;
}

/** El registro del cliente: crear cuentas en serie también se frena por IP. */
const esRegistro = (url: string) => url.split('?')[0] === '/v1/cliente/registro';

/** El acceso de los conductores, aparte del de la oficina: ver `topePorMinuto`. */
const esAccesoDeConductor = (url: string) => url.split('?')[0] === '/v1/auth/driver';

/** Rutas donde se prueba una credencial, y el registro del cliente. */
export function esAcceso(url: string): boolean {
  const ruta = url.split('?')[0];
  return ruta === '/v1/auth/driver' || ruta === '/v1/auth/session' || esRegistro(url);
}

/**
 * La posición del conductor (03/12/2026). Iba fuera del límite: la manda cada
 * dos segundos, 30 por minuto. Ahora tiene su propio cubo, con margen de
 * sobra para eso y para una ráfaga al recuperar la señal, pero con tope: un
 * celular mal programado o un token robado ya no pueden mandar sin fin.
 */
export const POSICIONES_POR_MINUTO = 120;
export function esPosicion(url: string): boolean {
  return url.split('?')[0] === '/v1/driver/position';
}

/** El viaje compartido: se abre sin sesión y pregunta cada cinco segundos. */
const esCompartido = (url: string) => url.startsWith('/v1/cliente/compartido/');

/**
 * Cuántas peticiones por minuto caben en cada cubo (31/12/2026).
 *
 * Los celulares de un mismo operador salen a internet por la misma dirección,
 * así que lo que se cuenta por IP lo comparten muchas personas:
 *
 *  - **Acceso de la oficina** (contraseñas): 20. Es donde se prueban claves ajenas.
 *  - **Acceso de los conductores**: 60. Con 20, al cambiar de turno o de
 *    versión media flota del mismo operador se quedaba esperando. Lo que frena
 *    a quien adivina son los fallos: ver `FALLOS_POR_RED` en `auth.controller`.
 *  - **Registro del cliente**: 150. Con los mismos 20, el día que se anunciara
 *    la aplicación solo entraban veinte personas por minuto. Ahí no hay clave
 *    que adivinar; los registros en serie los frena el tope por hora.
 *  - **Viaje compartido**: 1200, unas cien personas mirando a la vez.
 *  - **Clave de API**: 600. Por la de n8n pasan todas las conversaciones de
 *    WhatsApp, y cada pedido hace varias consultas.
 *  - **Sesión de la oficina**: 600. En hora pico cada pestaña del panel gasta
 *    unas cien, y las de un mismo navegador comparten la sesión: con dos o tres
 *    abiertas, los 240 se llenaban y crear una carrera podía dar 429.
 */
export function topePorMinuto(ruta: string, clave: string): number {
  if (esRegistro(ruta)) return 150;
  if (esAccesoDeConductor(ruta)) return 60;
  if (esAcceso(ruta)) return 20;
  if (esPosicion(ruta)) return POSICIONES_POR_MINUTO;
  if (esCompartido(ruta)) return 1200;
  return clave.startsWith('k:') || clave.startsWith('s:') ? 600 : 240;
}

/** Un token de conductor de verdad es largo; algo más corto no merece cubo propio. */
const TOKEN = /^Bearer (\S{20,})$/;
/** La cookie de sesión del panel; igual de larga que un token de verdad. */
const SESION = /(?:^|;\s*)tax_session=([^;\s]{20,})/;

/**
 * A nombre de quién se cuenta cada petición en el límite de tasa.
 *
 *  - **Accesos**: siempre por IP. Es donde se prueban PIN y contraseñas, y
 *    cada credencial inventada abriría un cubo nuevo (17/11/2026).
 *  - **Con clave de API**: por clave (el agente de n8n).
 *  - **Con token de conductor**: por token, no por IP (25/11/2026). Los
 *    operadores móviles sacan a muchos teléfonos por la misma dirección
 *    (CGNAT): con 300 conductores en turno, el tope de un teléfono lo
 *    compartía media flota, y en hora pico un «Aceptar» o un «Llegué» podían
 *    volver con 429 sin que nadie hubiera abusado de nada.
 *  - **Con sesión de la oficina**: por sesión (03/12/2026). Toda la oficina
 *    sale por la misma IP: con dos o tres operadoras en hora pico, el tope
 *    de 240 por minuto lo compartían todas y crear carreras podía dar 429.
 *  - **El resto** (lo anónimo): por IP.
 *
 * La clave y el token van resumidos, nunca tal cual: esto acaba siendo el
 * nombre de una clave de Redis, y Redis no guarda secretos. SHA-256 basta: no
 * hay que verificar nada contra él, solo caer siempre en el mismo cubo.
 *
 * Un token inventado abre su propio cubo, igual que una clave inventada, y
 * tampoco consigue nada: la guarda lo rechaza con una sola consulta por
 * índice. Lo caro —Argon2— solo está en los accesos, que siguen por IP.
 */
export function claveDeLimite(peticion: {
  url: string;
  ip: string;
  apiKey?: string;
  authorization?: string;
  cookie?: string;
}): string {
  // Aparte (24/12/2026): muchos clientes registrándose desde la red de un
  // operador móvil no pueden dejar sin entrar a los conductores de esa red.
  if (esRegistro(peticion.url)) return `registro:${peticion.ip}`;
  if (esAccesoDeConductor(peticion.url)) return `acceso-conductor:${peticion.ip}`;
  if (esAcceso(peticion.url)) return `acceso:${peticion.ip}`;
  if (esCompartido(peticion.url)) return `compartido:${peticion.ip}`;
  if (peticion.apiKey) return `k:${sha256Hex(peticion.apiKey)}`;
  // Las posiciones cuentan aparte: no le quitan cupo a «Aceptar» ni a «Llegué».
  const cubo = esPosicion(peticion.url) ? 'pos:' : '';
  const token = TOKEN.exec(peticion.authorization ?? '')?.[1];
  if (token) return `${cubo}t:${sha256Hex(token)}`;
  const sesion = SESION.exec(peticion.cookie ?? '')?.[1];
  if (sesion) return `s:${sha256Hex(sesion)}`;
  return `${cubo}${peticion.ip}`;
}
