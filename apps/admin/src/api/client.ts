/**
 * Cliente HTTP del panel.
 *
 * La sesión va en una cookie HttpOnly, así que el navegador la manda solo si
 * se pide `credentials: 'include'`; el token nunca pasa por JavaScript y un
 * XSS no puede llevárselo.
 *
 * Los errores llegan en formato RFC 9457 con un `code` estable: la interfaz
 * ramifica por ese código, nunca por el texto, que puede cambiar.
 */

/*
 * Con `||` y no `??` (03/12/2026): una variable definida pero vacía dejaba
 * `API_BASE = ''` y el panel le pedía todo a su propio dominio. El Dockerfile
 * además se niega a compilar sin ella.
 */
export const API_BASE = import.meta.env.VITE_API_BASE || 'http://localhost:3000';

/** Cuándo se recargó por última vez por sesión vencida, para no entrar en bucle. */
const CLAVE_ULTIMA_RECARGA = 'tax:recarga-por-sesion';

/**
 * La sesión venció o la cerraron (03/12/2026): se recarga la página y el
 * acceso (`AuthGate`) pregunta otra vez por la sesión. Antes el panel se
 * quedaba en «Reconectando» con datos viejos y cada acción fallaba.
 *
 * Como mucho una recarga cada 30 segundos: si algo raro hiciera que la
 * recarga no arreglara nada, la página no se queda recargando sin fin.
 *
 * Dentro de esos 30 segundos ya no se ignora (03/12/2026): un
 * `session:closed` que llegaba justo después de una recarga dejaba el panel
 * en «Reconectando» para siempre. Ahora la recarga se aplaza hasta que se
 * cumple el plazo, y solo una a la vez.
 */
let recargaAplazada: number | undefined;

export function volverAlAcceso(): void {
  if (typeof window === 'undefined' || recargaAplazada !== undefined) return;
  let espera = 0;
  try {
    const ultima = Number(window.sessionStorage.getItem(CLAVE_ULTIMA_RECARGA) ?? 0);
    espera = Math.min(30_000, Math.max(0, 30_000 - (Date.now() - ultima)));
  } catch {
    // Sin almacenamiento de sesión, se recarga igual.
  }
  const recargar = () => {
    try {
      window.sessionStorage.setItem(CLAVE_ULTIMA_RECARGA, String(Date.now()));
    } catch {
      // Sin almacenamiento de sesión, se recarga igual.
    }
    window.location.reload();
  };
  if (espera === 0) recargar();
  else recargaAplazada = window.setTimeout(recargar, espera);
}

/**
 * Lo que la pantalla de acceso debe decir al volver (03/12/2026). Con el
 * quinto código o la quinta contraseña fallida la API cierra la sesión y
 * contesta 401 «se cerró la sesión por seguridad»; la recarga era inmediata
 * y la operadora no alcanzaba a leerlo. Se deja aquí y lo muestra el acceso.
 */
const CLAVE_AVISO_DE_ACCESO = 'tax:aviso-de-acceso';

function dejarAvisoParaElAcceso(mensaje: string): void {
  try {
    window.sessionStorage.setItem(CLAVE_AVISO_DE_ACCESO, mensaje);
  } catch {
    // Sin almacenamiento de sesión, se recarga sin el aviso.
  }
}

/** El aviso que dejó la recarga, una sola vez. */
export function tomarAvisoDeAcceso(): string | undefined {
  try {
    const mensaje = window.sessionStorage.getItem(CLAVE_AVISO_DE_ACCESO);
    window.sessionStorage.removeItem(CLAVE_AVISO_DE_ACCESO);
    return mensaje || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Quien quiera enterarse de un 403 `FORBIDDEN` (03/12/2026): el rol pudo
 * cambiar mientras el panel estaba abierto, y el menú seguía mostrando lo
 * de antes. `App` lo usa para volver a pedir la sesión con sus permisos.
 */
let alPerderPermiso: (() => void) | undefined;
let ultimoAvisoDePermiso = 0;

export function cuandoFaltePermiso(fn: () => void): void {
  alPerderPermiso = fn;
}

export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  errors?: { path: string; message: string }[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem: ProblemDocument;

  constructor(problem: ProblemDocument) {
    super(problem.detail ?? problem.title);
    this.name = 'ApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.problem = problem;
  }

  /** La sesión caducó o nunca existió: el panel debe volver al acceso. */
  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Clave de idempotencia: repetir con la misma no hace el pedido dos veces. */
  idempotencia?: string;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  let response: Response;

  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.idempotencia ? { 'idempotency-key': options.idempotencia } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (cause) {
    // Fallo de red: la API no responde. Se distingue de un error de la API
    // porque la oficina necesita saber si el problema es el servidor o su
    // propia conexión.
    throw new ApiError({
      type: 'about:blank',
      title: 'Sin conexión con el servidor',
      status: 0,
      code: 'NETWORK',
      // Lo del navegador («Failed to fetch») no le dice nada a la oficina.
      detail: 'No hay conexión con el servidor. Revise el internet de la oficina y vuelva a intentarlo.',
    });
  }

  /*
   * Un 401 fuera de `/v1/auth/` es la sesión vencida o revocada (03/12/2026):
   * se vuelve al acceso. Los de `/v1/auth/` no: ahí un 401 es «contraseña
   * incorrecta» o «sin sesión todavía», y los atiende la pantalla de acceso.
   * Un código de la aplicación mal escrito no es 401 (es 403 con su código):
   * no saca a nadie del panel.
   */
  if (response.status === 204) return undefined as T;

  /*
   * Durante un despliegue el proxy contesta con HTML (502). Antes eso rompía
   * `JSON.parse` con un SyntaxError que no era `ApiError`, y el panel no
   * podía decir «el servidor no responde». Igual que en la PWA.
   */
  let text = '';
  try {
    text = await response.text();
  } catch (cause) {
    // La conexión se cortó a mitad del cuerpo. En un error no importa (se
    // informa con el código HTTP); en una respuesta buena no se puede dar
    // por recibida, o la pantalla recibiría `null` donde espera datos.
    if (response.ok) {
      throw new ApiError({
        type: 'about:blank',
        title: 'Sin conexión con el servidor',
        status: 0,
        code: 'NETWORK',
        detail: 'Se cortó la conexión con el servidor. Vuelva a intentarlo.',
      });
    }
  }
  let payload: unknown = null;
  let jsonInvalido = false;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    jsonInvalido = true;
  }

  /*
   * Un 401 fuera de `/v1/auth/` es la sesión vencida o revocada (03/12/2026):
   * se vuelve al acceso. Los de `/v1/auth/` no: ahí un 401 es «contraseña
   * incorrecta» o «sin sesión todavía», y los atiende la pantalla de acceso.
   * Un código de la aplicación mal escrito no es 401 (es 403 con su código):
   * no saca a nadie del panel. Si la API dice por qué cerró la sesión, el
   * acceso lo muestra después de recargar.
   */
  if (response.status === 401 && !path.startsWith('/v1/auth/')) {
    const detalle = (payload as Partial<ProblemDocument> | null)?.detail;
    if (detalle && /se cerró la sesión|bloquead/i.test(detalle)) dejarAvisoParaElAcceso(detalle);
    volverAlAcceso();
  }

  /*
   * Sin permiso: quizá le cambiaron el rol. Se vuelve a pedir la sesión, como
   * mucho una vez cada diez segundos, para que el menú muestre lo que tiene.
   */
  if (response.status === 403 && (payload as Partial<ProblemDocument> | null)?.code === 'FORBIDDEN') {
    const ahora = Date.now();
    if (alPerderPermiso && ahora - ultimoAvisoDePermiso > 10_000) {
      ultimoAvisoDePermiso = ahora;
      alPerderPermiso();
    }
  }

  if (response.ok && jsonInvalido) {
    throw new ApiError({
      type: 'about:blank',
      title: 'El servidor respondió algo que el panel no entiende',
      status: response.status,
      code: 'INTERNAL',
    });
  }

  if (!response.ok) {
    const problem = payload as Partial<ProblemDocument> | null;
    throw new ApiError({
      type: problem?.type ?? 'about:blank',
      // En HTTP/2 `statusText` viene vacío: sin esto el aviso salía sin texto.
      title: problem?.title || response.statusText || 'El servidor no responde bien: intente de nuevo en un momento',
      status: problem?.status ?? response.status,
      code: problem?.code ?? 'INTERNAL',
      detail: problem?.detail,
      errors: problem?.errors,
    });
  }

  return payload as T;
}

/**
 * Descarga un archivo de la API y se lo entrega al navegador.
 *
 * No basta con un enlace: la sesión va en una cookie de la API, que está en
 * otro dominio, y un `<a href>` a ella no puede decir qué hacer si la sesión
 * caducó. Con `fetch` se comprueba la respuesta y el error se ve en el panel.
 */
async function download(path: string, fileName: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { credentials: 'include' });
  } catch {
    throw new ApiError({
      type: 'about:blank',
      title: 'Sin conexión con el servidor',
      status: 0,
      code: 'NETWORK',
      detail: 'No hay conexión con el servidor. Revise el internet de la oficina y vuelva a intentarlo.',
    });
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as Partial<ProblemDocument> | null;
    // Igual que las demás peticiones: con la sesión vencida se vuelve al acceso.
    if (response.status === 401) volverAlAcceso();
    throw new ApiError({
      type: problem?.type ?? 'about:blank',
      title: problem?.title || response.statusText || 'No se pudo descargar: intente de nuevo en un momento',
      status: response.status,
      code: problem?.code ?? 'INTERNAL',
      detail: problem?.detail,
    });
  }

  const url = URL.createObjectURL(await response.blob());
  const enlace = document.createElement('a');
  enlace.href = url;
  enlace.download = fileName;
  enlace.click();
  // Un instante de margen: algunos navegadores leen el blob después del clic.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T>(path: string, body?: unknown, idempotencia?: string, signal?: AbortSignal) =>
    request<T>(path, { method: 'POST', body, idempotencia, signal }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  download,
};
