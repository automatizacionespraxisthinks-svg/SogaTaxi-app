import { claveDeLugar, esPuntoSinNombre, normalizarParaBuscar, type Point } from '@tax/shared';

/**
 * Lo que un celular ya ha pedido (01/01/2027): a nombre de quiénes y de qué
 * lugares, para que la operadora lo escoja con el teclado en «Nueva carrera»
 * en vez de digitarlo otra vez. Sale de sus carreras, de la más reciente a la
 * más vieja. Puras, para probarlas sin base de datos.
 */

/** Cuántas carreras atrás se mira: quien pide a diario desde la casa también conserva sus otros lugares. */
export const CARRERAS_PARA_RECORDAR = 200;
const NOMBRES_QUE_SE_OFRECEN = 5;
/** La pantalla ofrece los últimos 4; los demás salen cuando la operadora empieza a escribirlos. */
const LUGARES_QUE_SE_RECUERDAN = 30;

export interface CarreraAnterior {
  nombre: string | null;
  creada: Date;
  texto: string;
  referencia: string | null;
  lat: number | null;
  lng: number | null;
  origen: string | null;
}

export interface NombreUsado {
  nombre: string;
  /** La última vez que se pidió a ese nombre; nulo si no quedó en ninguna carrera. */
  ultima: string | null;
}

export interface RecogidaUsada {
  texto: string;
  referencia: string | null;
  punto: Point | null;
  veces: number;
}

/** «marta gomez» y «Marta Gómez» son la misma persona: se ofrece como se escribió la última vez. */
export function nombresUsados(carreras: CarreraAnterior[], nombreDelCliente: string | null): NombreUsado[] {
  const vistos = new Map<string, NombreUsado>();
  const anotar = (nombre: string | null, ultima: Date | null) => {
    const clave = normalizarParaBuscar(nombre ?? '');
    if (clave && !vistos.has(clave)) vistos.set(clave, { nombre: nombre!.trim(), ultima: ultima?.toISOString() ?? null });
  };
  for (const c of carreras) anotar(c.nombre, c.creada);
  anotar(nombreDelCliente, null);
  return [...vistos.values()].slice(0, NOMBRES_QUE_SE_OFRECEN);
}

/**
 * Cada lugar una sola vez, con su última referencia y su último punto. Si la
 * última carrera no llevó referencia, vale la de antes: dejarla vacía un día
 * no la borra.
 */
export function recogidasUsadas(carreras: CarreraAnterior[]): RecogidaUsada[] {
  const porLugar = new Map<string, RecogidaUsada>();
  for (const c of carreras) {
    const clave = claveDeLugar(c.texto);
    const referencia = c.referencia?.trim() || null;
    const punto = c.origen !== 'sin_ubicar' && c.lat !== null && c.lng !== null ? { lat: c.lat, lng: c.lng } : null;
    const visto = porLugar.get(clave);
    if (visto) {
      visto.veces += 1;
      if (esPuntoSinNombre(clave)) continue;
      visto.referencia ??= referencia;
      visto.punto ??= punto;
    } else {
      porLugar.set(clave, { texto: c.texto, referencia, punto, veces: 1 });
    }
  }
  return [...porLugar.values()].slice(0, LUGARES_QUE_SE_RECUERDAN);
}
