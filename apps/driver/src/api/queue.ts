import { ApiError, api } from './client';

/**
 * Cola de acciones sin conexión.
 *
 * Señal rural débil (§5, «offline-first»): el conductor marca «llegué» en una
 * vereda sin cobertura y la acción no puede perderse ni bloquear la pantalla.
 * Se guarda, la interfaz avanza, y se reenvía al volver la señal.
 *
 * Solo para las ETAPAS de una carrera que ya es suya: llegué, a bordo,
 * finalicé (17/11/2026). Aceptar una oferta y abrir o cerrar el turno van
 * directo: antes también se encolaban, y un «Aceptar» sin señal llevaba al
 * conductor a buscar a un cliente que el servidor nunca le dio.
 *
 * Persiste en `localStorage` en vez de IndexedDB porque son unas pocas
 * acciones de unos bytes: IndexedDB añadiría una capa asíncrona para guardar
 * lo que cabe en una línea. Si algún día hay que encolar fotos, cambia.
 *
 * Cada acción lleva su clave de idempotencia: si un envío llegó al servidor
 * pero la respuesta se perdió, el reintento no la repite.
 */

const QUEUE_KEY = 'tax.driver.queue';
/** De quién es la sesión, recordado: al abrir sin señal todavía no lo dice la API. */
const OWNER_KEY = 'tax.driver.queue.owner';

export interface QueuedAction {
  id: string;
  path: string;
  body?: unknown;
  queuedAt: number;
  /** El conductor que la hizo: la cola no se le reenvía con el token de otro. */
  owner?: string;
}

/** Una acción que el servidor rechazó al reenviarla: el conductor tiene que saberlo. */
export interface AccionRechazada {
  accion: QueuedAction;
  motivo: string;
}

type Listener = (pending: QueuedAction[]) => void;
type ListenerRechazo = (rechazada: AccionRechazada) => void;

let queue: QueuedAction[] = load();
/** El vaciado en curso, para que quien llegue mientras tanto lo espere. */
let vaciado: Promise<void> | null = null;
let owner: string | undefined = leerDueno();
const listeners = new Set<Listener>();
const rechazos = new Set<ListenerRechazo>();

function leerDueno(): string | undefined {
  try {
    return window.localStorage.getItem(OWNER_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function load(): QueuedAction[] {
  try {
    const raw = window.localStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as QueuedAction[]) : [];
  } catch {
    return [];
  }
}

function save(): void {
  try {
    window.localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    // Si no se puede guardar, la cola vive en memoria: mejor que nada.
  }
  const propias = pendientes();
  listeners.forEach((listener) => listener(propias));
}

/** Lo pendiente del conductor que tiene la sesión. */
function pendientes(): QueuedAction[] {
  return queue.filter((a) => !a.owner || a.owner === owner);
}

/**
 * Quién tiene la sesión. Con un celular compartido, la cola de uno no se le
 * reenvía al otro: se quedaría rechazada con el token equivocado.
 */
export function setQueueOwner(codigo: string | undefined): void {
  owner = codigo;
  try {
    if (codigo) window.localStorage.setItem(OWNER_KEY, codigo);
    else window.localStorage.removeItem(OWNER_KEY);
  } catch {
    // Sin almacenamiento vale lo de la memoria.
  }
  save();
}

/** Lo que queda del conductor que sale, para que no se mezcle con el que entra. */
export function clearQueueOf(codigo: string): void {
  queue = queue.filter((a) => a.owner !== codigo);
  save();
}

export function onQueueChange(listener: Listener): () => void {
  listeners.add(listener);
  listener(pendientes());
  return () => listeners.delete(listener);
}

export function onQueueRejected(listener: ListenerRechazo): () => void {
  rechazos.add(listener);
  return () => rechazos.delete(listener);
}

/** Si queda por enviar alguna acción cuya ruta empieza así (las etapas de una carrera). */
export function hayPendientesDe(prefijo: string): boolean {
  return pendientes().some((a) => a.path.startsWith(prefijo));
}

/**
 * Las etapas de carrera que quedan por enviar (03/12/2026). Los mensajes a la
 * oficina no cuentan: se ven en su conversación, no como «etapas sin
 * enviar». Igual que Android (`Cola.guardar`).
 */
export function etapasPendientes(): number {
  return pendientes().filter((a) => esEtapaDeCarrera(a.path)).length;
}

/**
 * Envía la acción. Si falla por algo pasajero —sin red, tiempo agotado, el
 * servidor reiniciándose—, la guarda y devuelve `queued`, para que la
 * pantalla avance igual. Un rechazo de verdad —la carrera ya no es suya— se
 * lanza: eso el conductor sí tiene que saberlo.
 */
export async function send(
  path: string,
  body?: unknown,
): Promise<{ status: 'sent'; data: unknown } | { status: 'queued' } | { status: 'rejected' }> {
  const id = crypto.randomUUID();
  /*
   * La hora del toque, no la de después del intento directo (03/12/2026):
   * ese intento puede tardar hasta 12 s en fallar, y `haceSeg` contaba desde
   * ahí. Android toma la hora al encolar, que es la del toque.
   */
  const tocadoEn = Date.now();

  /*
   * Con algo pendiente, lo nuevo va detrás (03/12/2026). Antes salía directo
   * y se adelantaba a la cola: un «Finalizar» con señal llegaba antes que el
   * «A bordo» guardado en la vereda, el servidor lo rechazaba y la carrera
   * quedaba a medias. Se encola y se vacía la cola en orden.
   */
  if (pendientes().length > 0) {
    queue = [...queue, { id, path, body, queuedAt: tocadoEn, owner }];
    save();
    esperando.add(id);
    try {
      /*
       * Si ya había un vaciado en curso, se espera ese (03/12/2026). Antes
       * `flush()` volvía enseguida y la acción contestaba «guardada» aunque
       * hubiera señal. Ese vaciado pudo empezar antes de que esta entrara o
       * pararse por un fallo pasajero: si sigue pendiente y hay red, se
       * vacía una vez más.
       */
      await flush();
      if (pendientes().some((a) => a.id === id) && navigator.onLine) await flush();
    } finally {
      esperando.delete(id);
    }
    // Si el servidor la rechazó, ya se avisó por `onQueueRejected`.
    if (rechazadas.delete(id)) return { status: 'rejected' };
    if (pendientes().some((a) => a.id === id)) return { status: 'queued' };
    // Salió con la cola: la respuesta no se conserva, quien la necesite la recarga.
    return { status: 'sent', data: undefined };
  }

  try {
    const data = await api.post(path, body, { 'idempotency-key': id });
    return { status: 'sent', data };
  } catch (error) {
    if (error instanceof ApiError && error.isRetryable) {
      queue = [...queue, { id, path, body, queuedAt: tocadoEn, owner }];
      save();
      return { status: 'queued' };
    }
    throw error;
  }
}

/** Rutas de las etapas de una carrera, las que aceptan `haceSeg`. */
const ETAPA_DE_CARRERA = /^\/v1\/driver\/rides\/[^/]+\/(arrived|board|finish|cancel)$/;

/** Las rutas que son etapas de una carrera (y no, por ejemplo, un mensaje). */
export function esEtapaDeCarrera(path: string): boolean {
  return ETAPA_DE_CARRERA.test(path);
}

/**
 * El cuerpo con `haceSeg` (03/12/2026): los segundos desde que el conductor
 * tocó el botón. Sin él la API tomaba como hora de la etapa la de llegada al
 * servidor, y una carrera hecha entera sin señal llegaba con «a bordo» y
 * «finalizar» en el mismo segundo: «Finalizar» se rechazaba con 409
 * RIDE_TOO_SHORT. Va en segundos transcurridos y no en hora del teléfono,
 * para que un reloj mal puesto no cambie nada. La API acepta de 0 a 43 200.
 */
function cuerpoAlReenviar(accion: QueuedAction): unknown {
  if (!esEtapaDeCarrera(accion.path)) return accion.body;
  const haceSeg = Math.min(12 * 3600, Math.max(0, Math.round((Date.now() - accion.queuedAt) / 1000)));
  const base = accion.body && typeof accion.body === 'object' ? (accion.body as Record<string, unknown>) : {};
  return { ...base, haceSeg };
}

/**
 * Las que el servidor rechazó al reenviarlas, para que `send` lo sepa. Solo
 * se anotan las que un `send` está esperando (03/12/2026): las demás se
 * quedaban aquí para siempre, porque nadie las iba a sacar.
 */
const rechazadas = new Set<string>();
/** Las acciones cuyo `send` está esperando a que la cola salga. */
const esperando = new Set<string>();

/**
 * Reenvía lo pendiente, en orden: un «a bordo» antes que un «finalicé».
 *
 * - Fallo pasajero: se para y se reintenta más tarde.
 * - 401 (sesión en pausa o revocada): se para sin borrar nada; si la oficina
 *   lo habilita, sale cuando vuelva a entrar.
 * - Rechazo del servidor: se descarta —reintentarla eternamente bloquearía la
 *   cola— y se avisa, en vez de quedar solo en la consola.
 */
export function flush(): Promise<void> {
  /*
   * Con un vaciado en curso se devuelve el mismo (03/12/2026): antes se
   * contestaba enseguida, y quien esperaba la cola —`send`, cancelar,
   * cambiar de conductor— seguía como si ya hubiera terminado.
   */
  if (vaciado) return vaciado;
  if (pendientes().length === 0) return Promise.resolve();
  vaciado = vaciar().finally(() => {
    vaciado = null;
  });
  return vaciado;
}

async function vaciar(): Promise<void> {
  try {
    for (;;) {
      const next = pendientes()[0];
      if (!next) break;
      try {
        await api.post(next.path, cuerpoAlReenviar(next), { 'idempotency-key': next.id });
      } catch (error) {
        if (error instanceof ApiError && (error.isRetryable || error.status === 401)) return;
        const motivo = error instanceof ApiError ? error.message : 'El servidor no la aceptó.';
        if (esperando.has(next.id)) rechazadas.add(next.id);
        rechazos.forEach((listener) => listener({ accion: next, motivo }));
      }
      queue = queue.filter((a) => a.id !== next.id);
      save();
    }
  } catch {
    // Un error inesperado no deja la cola trabada: se reintenta más tarde.
  }
}

/** Intenta vaciar la cola cuando el navegador dice que hay red otra vez. */
export function watchConnection(): () => void {
  const onOnline = () => void flush();
  window.addEventListener('online', onOnline);

  // `navigator.onLine` miente a menudo (dice «sí» con el wifi del hotel sin
  // salida), así que además se reintenta cada cierto tiempo.
  const timer = window.setInterval(() => void flush(), 20_000);

  return () => {
    window.removeEventListener('online', onOnline);
    window.clearInterval(timer);
  };
}
