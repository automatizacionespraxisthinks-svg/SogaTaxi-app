import { z } from 'zod';

/*
 * Mensajes entre la oficina y el conductor (02/12/2026).
 *
 * Una conversación por conductor, siempre con la oficina: no hay mensajes
 * entre conductores. Cada mensaje dice de verdad en qué va —enviado,
 * entregado (la aplicación lo recibió) y leído (se vio en pantalla)—, igual
 * que la entrega de una oferta.
 */

/** Tope de letras de un mensaje. */
export const MENSAJE_MAX = 500;
/** Mensajes por minuto que puede mandar un conductor. */
export const MENSAJES_POR_MINUTO = 10;
/** Días que se guardan antes de borrarse solos. */
export const MENSAJES_DIAS = 90;

/** Respuestas de un toque del conductor: botones grandes, para no escribir al volante. */
export const RESPUESTAS_RAPIDAS = {
  entendido: 'Entendido',
  no_puedo: 'No puedo',
} as const;
export type RespuestaRapida = keyof typeof RESPUESTAS_RAPIDAS;

export type AutorDelMensaje = 'oficina' | 'conductor';

export interface Mensaje {
  id: string;
  de: AutorDelMensaje;
  texto: string;
  /** Si fue una respuesta de un toque. */
  rapida: RespuestaRapida | null;
  /** Quién de la oficina lo escribió; al conductor no se le manda. */
  autor?: string | null;
  /** En los del conductor, el que puso su aplicación: para casar lo enviado sin señal. */
  clientId?: string;
  /** Si salió en un mensaje a varios conductores (a todos, o a los que estaban en turno). */
  aTodos?: boolean;
  enviadoEn: string;
  entregadoEn: string | null;
  leidoEn: string | null;
}

const texto = z.string().trim().min(1, 'Escriba el mensaje').max(MENSAJE_MAX, `Máximo ${MENSAJE_MAX} letras`);
/** Lo pone quien envía: si la red reintenta, el mismo mensaje no entra dos veces. */
const clientId = z.string().min(8).max(64);

export const mensajeDeLaOficinaSchema = z.object({ texto, clientId });

/**
 * Un mensaje a varios conductores (06/12/2026): a todos los de la empresa o
 * solo a los que tienen el turno abierto, que era lo único que había.
 */
export const DESTINOS_DE_DIFUSION = ['todos', 'enTurno'] as const;
export type DestinoDeDifusion = (typeof DESTINOS_DE_DIFUSION)[number];
export const mensajeATodosSchema = mensajeDeLaOficinaSchema.extend({
  para: z.enum(DESTINOS_DE_DIFUSION).default('enTurno'),
});

/** Un envío a varios, para la lista de «Enviados antes». */
export interface Difusion {
  id: string;
  texto: string;
  autor: string | null;
  enviadoEn: string;
  /** A cuántos conductores salió. */
  total: number;
  entregados: number;
  leidos: number;
}

/** Lo que muestra la ventana de mensaje a varios: a cuántos llegaría y los envíos anteriores. */
export interface ResumenDeDifusiones {
  todos: number;
  enTurno: number;
  envios: Difusion[];
}

export const mensajeDelConductorSchema = z
  .object({
    texto: texto.optional(),
    rapida: z.enum(['entendido', 'no_puedo']).optional(),
    clientId,
  })
  .refine((m) => Boolean(m.texto) !== Boolean(m.rapida), { message: 'Mande un texto o una respuesta rápida' });

export const idsDeMensajesSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) });

/* ------------------------------------------------------- novedades de turno */

/** Por qué se cerró un turno; queda en `driver_shifts.cierre`. */
export type CierreDeTurno =
  | 'conductor'
  | 'inactividad'
  | 'suspension'
  | 'oficina'
  | 'cambio_de_carro'
  | 'cambio_de_conductor'
  | 'relevo';

export const CIERRE_DE_TURNO: Record<CierreDeTurno, string> = {
  conductor: 'lo cerró el conductor',
  inactividad: 'se cerró solo: 20 min sin ubicación',
  suspension: 'se cerró por una suspensión',
  oficina: 'lo cerró la oficina',
  cambio_de_carro: 'cambió de carro',
  cambio_de_conductor: 'entregó el celular a otro conductor',
  relevo: 'otro conductor tomó el carro',
};

/**
 * Un cierre que el conductor no hizo: es el que la operadora tiene que
 * atender, y se resalta. Un turno viejo sin motivo guardado no se resalta.
 */
export function cierreAjeno(cierre: string | null | undefined): boolean {
  return cierre === 'inactividad' || cierre === 'suspension' || cierre === 'oficina' || cierre === 'relevo';
}

export interface NovedadDeTurno {
  /** `inicio:<turno>` o `cierre:<turno>`. */
  id: string;
  tipo: 'inicio' | 'cierre';
  at: string;
  driverId: string;
  conductor: string;
  codigo: string;
  placa: string;
  movil: string | null;
  /** Solo en un cierre. */
  cierre: string | null;
  minutos: number | null;
}
