import { RESERVA_TOLERANCIA_MIN, diaLocal, lanzamientoDeReserva } from '@tax/shared';

/**
 * Reservas (02/12/2026): las fechas, como las dice la oficina y siempre en
 * la hora de Sogamoso, sin depender del reloj del equipo donde se abre el
 * panel. Colombia no cambia la hora, así que el desfase es fijo.
 */

const ZONA = 'America/Bogota';
const DESFASE = '-05:00';

const HORA = new Intl.DateTimeFormat('es-CO', { timeZone: ZONA, hour: 'numeric', minute: '2-digit', hour12: true });
const HORA_24 = new Intl.DateTimeFormat('en-GB', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', hour12: false });
const DIA = new Intl.DateTimeFormat('es-CO', { timeZone: ZONA, weekday: 'short', day: 'numeric', month: 'short' });
const DIA_LARGO = new Intl.DateTimeFormat('es-CO', { timeZone: ZONA, weekday: 'long' });

const mayuscula = (texto: string) => texto.charAt(0).toUpperCase() + texto.slice(1);

/** «5:20 a. m.» */
export const horaDe = (instante: string | Date) => HORA.format(new Date(instante));

/** El día y la hora de los campos del formulario, a un instante; nulo si falta alguno. */
export function instanteDe(dia: string, hora: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || !/^\d{2}:\d{2}$/.test(hora)) return null;
  const instante = new Date(`${dia}T${hora}:00${DESFASE}`);
  return Number.isNaN(instante.getTime()) ? null : instante.toISOString();
}

/** Un instante, a los dos campos del formulario. */
export function camposDe(instante: string | Date): { dia: string; hora: string } {
  const fecha = new Date(instante);
  return { dia: diaLocal(fecha), hora: HORA_24.format(fecha) };
}

/** «Hoy», «Mañana» o «Sáb 5 dic». */
export function diaDe(instante: string | Date, ahora = new Date()): string {
  const dia = diaLocal(new Date(instante));
  if (dia === diaLocal(ahora)) return 'Hoy';
  if (dia === diaLocal(new Date(ahora.getTime() + 86_400_000))) return 'Mañana';
  return mayuscula(DIA.format(new Date(instante)).replace(/[.,]/g, ''));
}

/** «Hoy · 6:40 p. m.» */
export const cuandoEs = (instante: string | Date, ahora = new Date()) => `${diaDe(instante, ahora)} · ${horaDe(instante)}`;

/** «hoy a las 5:20 a. m.», «el jueves a las 5:20 a. m.»: para la frase de cuándo sale a buscar taxi. */
export function elDiaALas(instante: string | Date, ahora = new Date()): string {
  const fecha = new Date(instante);
  const dia = diaLocal(fecha);
  const enDias = Math.round((Date.parse(`${dia}T00:00:00Z`) - Date.parse(`${diaLocal(ahora)}T00:00:00Z`)) / 86_400_000);
  const cual =
    enDias === 0
      ? 'hoy'
      : enDias === 1
        ? 'mañana'
        : enDias > 1 && enDias < 7
          ? `el ${DIA_LARGO.format(fecha)}`
          : `el ${DIA.format(fecha).replace(/[.,]/g, '')}`;
  return `${cual} a las ${horaDe(fecha)}`;
}

/** Cómo va una reserva que espera: cuándo sale a buscar taxi, o que se le pasó la hora. */
export function salidaDe(
  para: string,
  anticipacionMin: number,
  ahora = new Date(),
): { texto: string; vencida: boolean; pronto: boolean } {
  const sale = lanzamientoDeReserva(para, anticipacionMin);
  const faltan = Math.round((sale.getTime() - ahora.getTime()) / 60_000);
  if (ahora.getTime() > new Date(para).getTime() + RESERVA_TOLERANCIA_MIN * 60_000) {
    return { texto: 'Se le pasó la hora y no salió a buscar taxi', vencida: true, pronto: false };
  }
  if (faltan <= 0) return { texto: 'saliendo a buscar taxi…', vencida: false, pronto: true };
  if (faltan < 60) return { texto: `sale en ${faltan} min`, vencida: false, pronto: true };
  return { texto: `sale ${diaLocal(sale) === diaLocal(new Date(para)) ? '' : `${diaDe(sale, ahora).toLowerCase()} `}${horaDe(sale)}`, vencida: false, pronto: false };
}
