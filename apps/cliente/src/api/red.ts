import type { CuentaDelCliente } from '@tax/shared';
import { guardar, leer } from './almacen';

const API_BASE: string = import.meta.env.VITE_API_BASE || 'http://localhost:3000';
/** Con señal débil, una petición sin tope se queda colgada minutos. */
const TIEMPO_MAXIMO_MS = 15_000;

export interface Sesion {
  token: string;
  cuenta: CuentaDelCliente;
}

let sesion = leer<Sesion | null>('sesion', null);
export const sesionGuardada = () => sesion;
export function guardarSesion(nueva: Sesion | null): void {
  sesion = nueva;
  guardar('sesion', nueva);
}

/** Esta instalación, la misma aunque cierre sesión. */
let instalacion = leer<string | null>('instalacion', null);
export function idDeInstalacion(): string {
  if (!instalacion) {
    instalacion = crypto.randomUUID();
    guardar('instalacion', instalacion);
  }
  return instalacion;
}

/** `AbortSignal.timeout` no existe en iPhone antes de iOS 16: sin esto, ahí todo decía «No hay conexión» (27/12/2026). */
function conTope(): AbortSignal {
  if ('timeout' in AbortSignal) return AbortSignal.timeout(TIEMPO_MAXIMO_MS);
  const tope = new AbortController();
  window.setTimeout(() => tope.abort(), TIEMPO_MAXIMO_MS);
  return tope.signal;
}

export class ErrorDeRed extends Error {
  constructor(
    mensaje: string,
    readonly codigo: string,
    readonly status: number,
  ) {
    super(mensaje);
  }
}

export async function pedir<T>(ruta: string, o: { method?: string; body?: unknown; clave?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (sesion) headers.authorization = `Bearer ${sesion.token}`;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.clave) headers['idempotency-key'] = o.clave;

  let respuesta: Response;
  let texto: string;
  try {
    respuesta = await fetch(`${API_BASE}${ruta}`, {
      method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      signal: conTope(),
    });
    texto = await respuesta.text();
  } catch {
    throw new ErrorDeRed('No hay conexión. Revise su internet e intente otra vez.', 'SIN_RED', 0);
  }

  let cuerpo: unknown = null;
  try {
    cuerpo = texto ? JSON.parse(texto) : null;
  } catch {
    // Un proxy reiniciándose contesta con HTML.
  }
  if (!respuesta.ok) {
    const p = (cuerpo ?? {}) as { code?: string; detail?: string; errors?: { message: string }[] };
    const porDefecto =
      respuesta.status === 429 ? 'Espere un momento e intente otra vez.' : 'El servicio no está disponible en este momento. Intente otra vez.';
    const mensaje = respuesta.status >= 500 ? porDefecto : (p.errors?.[0]?.message ?? p.detail ?? porDefecto);
    throw new ErrorDeRed(mensaje, p.code ?? 'INTERNAL', respuesta.status);
  }
  return cuerpo as T;
}

export const textoDelError = (e: unknown) => (e instanceof ErrorDeRed ? e.message : 'Algo falló. Intente otra vez.');
