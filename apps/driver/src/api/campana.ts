import { api, ApiError, storedToken } from './client';

/**
 * La campana (etapa 4, 11/12/2026).
 *
 * Para quien mire el teléfono es el botón de avisos. Dejarla oprimida un
 * segundo le avisa a la oficina que el conductor necesita ayuda; nada en la
 * pantalla lo dice. Por eso aquí no hay textos ni registros que nombren otra
 * cosa que «avisos».
 *
 * Sin señal no se pierde: queda en el teléfono y se reintenta hasta que la
 * oficina la reciba, también al volver a abrir la aplicación.
 */

const CLAVE = 'tax.driver.campana';
/** Cuánto hay que dejarla oprimida. */
export const OPRIMIDA_MS = 1000;
export const SIN_AVISOS = 'No tienes avisos nuevos';

interface Pendiente {
  clave: string;
  cuando: number;
  /** De quién es: otro conductor en este mismo teléfono no la envía. */
  dueno?: string;
}

type Punto = { lat: number; lng: number };

let ultimoPunto: Punto | null = null;
let abierta = false;
let conductor: string | null = null;
let reintento: ReturnType<typeof setTimeout> | undefined;
let enviando = false;
const oyentes = new Set<() => void>();

function pendiente(): Pendiente | null {
  try {
    const crudo = window.localStorage.getItem(CLAVE);
    if (!crudo) return null;
    const p = JSON.parse(crudo) as Partial<Pendiente>;
    if (typeof p.clave !== 'string' || typeof p.cuando !== 'number') return null;
    if (p.dueno && conductor && p.dueno !== conductor) return null;
    return { clave: p.clave, cuando: p.cuando, dueno: p.dueno };
  } catch {
    return null;
  }
}

function guardar(p: Pendiente | null): void {
  try {
    if (p) window.localStorage.setItem(CLAVE, JSON.stringify(p));
    else window.localStorage.removeItem(CLAVE);
  } catch {
    // Sin almacenamiento sigue en memoria mientras la pestaña viva.
  }
}

const avisar = () => oyentes.forEach((f) => f());

/** El punto: hay un aviso por enviar, o la oficina ya lo tiene y sigue abierto. */
export const campanaMarcada = (): boolean => abierta || pendiente() !== null;

export function alCambiarLaCampana(oyente: () => void): () => void {
  oyentes.add(oyente);
  return () => oyentes.delete(oyente);
}

/** La última ubicación que tuvo el teléfono: viaja con el aviso. */
export function recordarPunto(punto: Punto): void {
  ultimoPunto = punto;
}

/** La dejó oprimida: vibra, se guarda y sale hacia la oficina. */
export function oprimirCampana(): void {
  try {
    navigator.vibrate?.(150);
  } catch {
    // iPhone no vibra desde el navegador: queda el punto.
  }
  if (!pendiente()) guardar({ clave: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`, cuando: Date.now(), dueno: conductor ?? undefined });
  avisar();
  void enviar(3000);
}

/** Lo que dice la oficina al refrescar la sesión: si su aviso sigue abierto. */
export function campanaDesdeLaSesion(sigueAbierta: boolean, codigo: string): void {
  conductor = codigo;
  abierta = sigueAbierta;
  avisar();
  if (pendiente()) void enviar(3000);
}

/** Al cerrar la sesión deja de verse; lo pendiente sale cuando su dueño vuelva a entrar. */
export function olvidarCampana(): void {
  if (reintento) clearTimeout(reintento);
  reintento = undefined;
  abierta = false;
  conductor = null;
  avisar();
}

async function enviar(espera: number): Promise<void> {
  const p = pendiente();
  if (!p || enviando || !storedToken() || !conductor) return;
  if (reintento) clearTimeout(reintento);
  enviando = true;
  let llego = false;
  let insistir = true;
  try {
    await api.post('/v1/driver/avisos/campana', {
      clave: p.clave,
      haceSeg: Math.max(0, Math.min(86_400, Math.round((Date.now() - p.cuando) / 1000))),
      ...(ultimoPunto ? { point: ultimoPunto } : {}),
    });
    llego = true;
  } catch (error) {
    // Sin sesión o una oficina que todavía no la conoce: insistir no sirve.
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) insistir = false;
  } finally {
    enviando = false;
  }
  if (llego) {
    guardar(null);
    abierta = true;
    avisar();
    return;
  }
  if (!insistir) {
    guardar(null);
    avisar();
    return;
  }
  reintento = setTimeout(() => void enviar(Math.min(espera * 2, 15_000)), espera);
}

// Al volver la señal o la aplicación al frente no se espera al siguiente intento.
if (typeof window !== 'undefined') {
  const ya = () => {
    if (pendiente()) void enviar(3000);
  };
  window.addEventListener('online', ya);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') ya();
  });
}
