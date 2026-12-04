import { useSyncExternalStore } from 'react';
import { RESPUESTAS_RAPIDAS, type Mensaje, type RespuestaRapida } from '@tax/shared';
import { ApiError, api } from '../api/client';
import { onQueueChange, onQueueRejected, send, type QueuedAction } from '../api/queue';
import { sonarMensaje } from '../api/sonido';

/**
 * Los mensajes con la oficina (02/12/2026).
 *
 * Tres cosas que este archivo cuida:
 *  - «Recibido» se le confirma a la API en cuanto el mensaje llega a la
 *    aplicación, y «leído» solo cuando de verdad se mostró (la pantalla de
 *    mensajes abierta, o el conductor tocó la franja). Que haya llegado no
 *    quiere decir que lo vio.
 *  - Lo que el conductor escribe sin señal espera en la misma cola de las
 *    demás acciones, con un identificador propio: al volver la red sale una
 *    sola vez, aunque se reintente.
 *  - Con una oferta en pantalla no suena ni se muestra nada: solo sube el
 *    contador. Eso lo decide quien pinta; aquí solo se guarda.
 */

const RUTA = '/v1/driver/messages';

export interface MensajeEnPantalla extends Mensaje {
  /** Solo en los del conductor que todavía no están en el servidor. */
  estado?: 'enviando' | 'en_cola' | 'fallido';
  motivo?: string;
}

interface Estado {
  mensajes: Mensaje[];
  puedeEscribir: boolean;
  /** Saliendo ahora mismo, todavía sin respuesta. */
  enviando: MensajeEnPantalla[];
  /** Guardados sin señal: salen de la cola. */
  enCola: MensajeEnPantalla[];
  fallidos: MensajeEnPantalla[];
  cargado: boolean;
}

let estado: Estado = { mensajes: [], puedeEscribir: false, enviando: [], enCola: [], fallidos: [], cargado: false };
const oyentes = new Set<() => void>();
/** Con una oferta en pantalla no se hace ruido. */
let enSilencio = false;
/** Llegó uno durante una oferta: suena cuando la oferta se va. */
let callado = false;

function poner(cambio: Partial<Estado>): void {
  estado = { ...estado, ...cambio };
  oyentes.forEach((o) => o());
}

const local = (cuerpo: { texto?: string; rapida?: RespuestaRapida; clientId: string }, cuando: number, e: MensajeEnPantalla['estado']): MensajeEnPantalla => ({
  id: cuerpo.clientId,
  clientId: cuerpo.clientId,
  de: 'conductor',
  texto: cuerpo.rapida ? RESPUESTAS_RAPIDAS[cuerpo.rapida] : (cuerpo.texto ?? ''),
  rapida: cuerpo.rapida ?? null,
  enviadoEn: new Date(cuando).toISOString(),
  entregadoEn: null,
  leidoEn: null,
  estado: e,
});

function deLaCola(pendientes: QueuedAction[]): MensajeEnPantalla[] {
  return pendientes
    .filter((a) => a.path === RUTA && a.body && typeof a.body === 'object')
    .map((a) => local(a.body as { texto?: string; rapida?: RespuestaRapida; clientId: string }, a.queuedAt, 'en_cola'));
}

function agregar(lista: Mensaje[], nuevo: Mensaje): Mensaje[] {
  return lista.some((m) => m.id === nuevo.id) ? lista.map((m) => (m.id === nuevo.id ? nuevo : m)) : [...lista, nuevo];
}

/** Le dice a la API que estos mensajes de la oficina llegaron a la aplicación. */
function confirmarRecibidos(mensajes: Mensaje[]): void {
  const ids = mensajes.filter((m) => m.de === 'oficina' && !m.entregadoEn).map((m) => m.id);
  if (ids.length === 0) return;
  void api
    .post(`${RUTA}/recibidos`, { ids })
    .then(() => {
      const ahora = new Date().toISOString();
      poner({ mensajes: estado.mensajes.map((m) => (ids.includes(m.id) ? { ...m, entregadoEn: m.entregadoEn ?? ahora } : m)) });
    })
    // Sin red no pasa nada: se confirma en la próxima carga.
    .catch(() => undefined);
}

/** Trae la conversación. Se llama al entrar, al reconectar y al cambiar de pantalla. */
export async function cargarMensajes(): Promise<void> {
  try {
    const r = await api.get<{ mensajes: Mensaje[]; puedeEscribir: boolean }>(RUTA);
    const yaEstan = new Set(r.mensajes.map((m) => m.clientId).filter(Boolean));
    /*
     * Lo que la oficina escribió mientras no había conexión (04/12/2026):
     * nunca llegó a este teléfono (sin «entregado») y no estaba en la lista.
     * Antes entraba mudo, y el conductor no se enteraba hasta abrir la
     * conversación. Suena una vez, como si hubiera llegado por el socket.
     */
    const conocidos = new Set(estado.mensajes.map((m) => m.id));
    const nuevos = r.mensajes.some((m) => m.de === 'oficina' && !m.entregadoEn && !m.leidoEn && !conocidos.has(m.id));
    poner({
      mensajes: r.mensajes,
      puedeEscribir: r.puedeEscribir,
      cargado: true,
      // Lo que ya está en el servidor deja de estar «saliendo» o «fallido».
      enviando: estado.enviando.filter((m) => !yaEstan.has(m.clientId)),
      fallidos: estado.fallidos.filter((m) => !yaEstan.has(m.clientId)),
    });
    confirmarRecibidos(r.mensajes);
    if (nuevos) {
      if (enSilencio) callado = true;
      else sonarMensaje();
    }
  } catch {
    // Sin señal se queda lo que había.
  }
}

/** Llegó uno por la conexión abierta. */
export function alLlegarMensaje(mensaje: Mensaje): void {
  if (mensaje.de !== 'oficina') return;
  const nuevo = !estado.mensajes.some((m) => m.id === mensaje.id);
  poner({ mensajes: agregar(estado.mensajes, mensaje) });
  confirmarRecibidos([mensaje]);
  if (!nuevo) return;
  if (enSilencio) callado = true;
  else sonarMensaje();
}

/** Con una oferta en pantalla: ni sonido ni franja. */
export function silenciarMensajes(silencio: boolean): void {
  enSilencio = silencio;
  // La oferta se fue y quedó un mensaje sin anunciar: suena ahora, con la franja.
  if (!silencio && callado) {
    callado = false;
    if (estado.mensajes.some((m) => m.de === 'oficina' && !m.leidoEn)) sonarMensaje();
  }
}

/** Se mostraron en pantalla: quedan leídos. */
export function marcarLeidos(): void {
  const ids = estado.mensajes.filter((m) => m.de === 'oficina' && !m.leidoEn).map((m) => m.id);
  if (ids.length === 0) return;
  const ahora = new Date().toISOString();
  poner({ mensajes: estado.mensajes.map((m) => (ids.includes(m.id) ? { ...m, leidoEn: ahora, entregadoEn: m.entregadoEn ?? ahora } : m)) });
  // Si no sale ahora, la próxima carga los trae sin leer y se vuelve a intentar.
  void api.post(`${RUTA}/leidos`, { ids }).catch(() => undefined);
}

/** Envía un texto o una respuesta de un toque. Sin señal, queda en la cola. */
export async function enviarMensaje(que: { texto: string } | { rapida: RespuestaRapida }): Promise<void> {
  const cuerpo = { ...que, clientId: crypto.randomUUID() };
  const provisional = local(cuerpo, Date.now(), 'enviando');
  poner({ enviando: [...estado.enviando, provisional] });
  const quitar = () => poner({ enviando: estado.enviando.filter((m) => m.clientId !== cuerpo.clientId) });
  try {
    const r = await send(RUTA, cuerpo);
    // Si salió detrás de la cola (03/12/2026) no trae respuesta: lo trae la
    // recarga que dispara `onQueueChange`. Si lo rechazaron, ya está en fallidos.
    if (r.status === 'sent' && r.data) poner({ mensajes: agregar(estado.mensajes, r.data as Mensaje) });
    // Si quedó en la cola, `onQueueChange` ya lo puso en `enCola`.
    quitar();
  } catch (error) {
    quitar();
    const motivo = error instanceof ApiError ? error.message : 'No se pudo enviar.';
    poner({ fallidos: [...estado.fallidos, { ...provisional, estado: 'fallido', motivo }] });
  }
}

export function descartarFallido(clientId: string): void {
  poner({ fallidos: estado.fallidos.filter((m) => m.clientId !== clientId) });
}

/** Al salir del celular: lo de un conductor no se le queda al siguiente. */
export function olvidarMensajes(): void {
  poner({ mensajes: [], puedeEscribir: false, enviando: [], fallidos: [], cargado: false });
}

onQueueChange((pendientes) => {
  const antes = estado.enCola.length;
  const enCola = deLaCola(pendientes);
  poner({ enCola });
  // Salió algo de la cola: se trae la conversación para verlo ya enviado.
  if (enCola.length < antes) void cargarMensajes();
});
onQueueRejected(({ accion, motivo }) => {
  if (accion.path !== RUTA) return;
  const [m] = deLaCola([accion]);
  if (m) poner({ fallidos: [...estado.fallidos, { ...m, estado: 'fallido', motivo }] });
});

export interface VistaDeMensajes {
  /** Todo en orden: lo del servidor y, al final, lo que va saliendo. */
  lista: MensajeEnPantalla[];
  puedeEscribir: boolean;
  sinLeer: number;
  /** El más reciente de la oficina que no se ha leído: el de la franja. */
  pendiente: Mensaje | null;
}

let vistaDe: Estado | null = null;
let vista: VistaDeMensajes = { lista: [], puedeEscribir: false, sinLeer: 0, pendiente: null };

function leer(): VistaDeMensajes {
  if (vistaDe === estado) return vista;
  const sinLeer = estado.mensajes.filter((m) => m.de === 'oficina' && !m.leidoEn);
  vistaDe = estado;
  // Cada mensaje sale una sola vez: lo que ya está en el servidor no se
  // repite como «en cola» o «enviando», ni lo de la cola como «enviando».
  const yaEstan = new Set(estado.mensajes.map((m) => m.clientId).filter(Boolean));
  const enCola = estado.enCola.filter((m) => !yaEstan.has(m.clientId));
  const enLaCola = new Set(enCola.map((m) => m.clientId));
  const enviando = estado.enviando.filter((m) => !yaEstan.has(m.clientId) && !enLaCola.has(m.clientId));
  vista = {
    lista: [...estado.mensajes, ...enCola, ...enviando, ...estado.fallidos],
    puedeEscribir: estado.puedeEscribir,
    sinLeer: sinLeer.length,
    pendiente: sinLeer.at(-1) ?? null,
  };
  return vista;
}

export function useMensajes(): VistaDeMensajes {
  return useSyncExternalStore((o) => {
    oyentes.add(o);
    return () => oyentes.delete(o);
  }, leer);
}
