/**
 * De qué página viene una petición del navegador (03/12/2026).
 *
 * La sesión del panel va en una cookie `SameSite=Lax`. Eso la protege de otros
 * sitios, pero no de otro subdominio del mismo dominio: para el navegador
 * `otra-cosa.praxisia.org` es «el mismo sitio» que el panel, así que podía
 * mandar un formulario al API con la cookie de la oficina puesta. Igual con
 * el socket: la opción `cors` de Socket.IO no frena la conexión por
 * WebSocket, solo la de sondeo.
 *
 * Todo navegador manda `Origin` en un POST, PATCH o DELETE y al abrir un
 * WebSocket, así que basta con mirarlo: si viene y no es una de las páginas de
 * SOGATAXI, se rechaza. Si no viene es que no es un navegador —n8n, la app
 * Android, una prueba—, y esos no llevan la cookie de nadie.
 */
export function origenPermitido(origen: string | string[] | undefined, permitidos: readonly string[]): boolean {
  if (origen === undefined) return true;
  const valor = Array.isArray(origen) ? origen[0] : origen;
  if (valor === undefined) return true;
  // «null» lo mandan los iframes aislados y los archivos locales: nunca es el panel.
  if (valor === 'null') return false;
  // Las dos partes sin barra final: `PUBLIC_ORIGINS` ya llega así de `env.ts`,
  // pero quien llame con otra lista no debe depender de eso.
  const limpio = valor.replace(/\/+$/, '');
  return permitidos.some((permitido) => permitido.replace(/\/+$/, '') === limpio);
}

const SEGUROS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Si la petición cambia algo con la cookie del panel puesta y hay que mirar su origen. */
export function exigeOrigen(metodo: string, cookies: string | undefined, nombreDeLaCookie: string): boolean {
  if (SEGUROS.has(metodo.toUpperCase())) return false;
  return (cookies ?? '').split(';').some((c) => c.trim().startsWith(`${nombreDeLaCookie}=`));
}
