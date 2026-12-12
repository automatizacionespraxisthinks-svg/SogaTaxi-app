import { z } from 'zod';

/**
 * Turnos y asignación (etapa 2 del plan de arranque; reglas aprobadas el
 * 10 y el 11/12/2026).
 *
 * El orden en que se busca taxi:
 *
 *  1. Al lado: los libres pegados al cliente, y de esos primero el
 *     enturnado del barrio. Con el punto aproximado se salta.
 *  2. Turnos: los enturnados del barrio (o del paradero), en orden, uno a
 *     la vez.
 *  3. Cercanía: a todos los libres, cada vez más lejos. Gana el primero que
 *     acepte.
 *
 * Si nadie acepta se busca otra vez desde el principio, hasta cumplir
 * `seguirBuscandoMin` contados desde que terminó la primera vuelta; ahí la
 * carrera se cancela sola y se le avisa al cliente.
 */

/** Con cuál se despacha: `actual` es el de las rondas, el de hoy. */
export const MOTORES_DE_DESPACHO = ['actual', 'turnos'] as const;
export type MotorDeDespacho = (typeof MOTORES_DE_DESPACHO)[number];

/** Los mismos límites del dibujo aprobado de la pantalla de configuración. */
export const ajustesTurnosSchema = z.object({
  /**
   * El regreso de emergencia (aprobado el 11/12/2026): solo el administrador
   * lo cambia. En `actual` todo se despacha como hoy y nada de lo demás de
   * este bloque se usa.
   */
  motor: z.enum(MOTORES_DE_DESPACHO),
  /** Paso 1: hasta qué distancia un taxi libre está «al lado» del cliente. */
  alLadoM: z.number().int().min(50, 'Mínimo 50 m').max(500, 'Máximo 500 m'),
  /** Paso 2 encendido o apagado. Apagado, de «al lado» se pasa a la cercanía. */
  turnos: z.boolean(),
  /** Cuánto tiene cada turno para aceptar. */
  turnoSeg: z.number().int().min(5, 'Mínimo 5 s').max(10, 'Máximo 10 s'),
  /** Cuántos turnos seguidos se llaman antes de pasar a la cercanía. */
  turnosQueSeLlaman: z.number().int().min(1, 'Mínimo 1').max(10, 'Máximo 10'),
  /** Cuánto conserva el puesto quien sale del barrio o pierde la señal. */
  esperaFueraMin: z.number().int().min(1, 'Mínimo 1 minuto').max(10, 'Máximo 10 minutos'),
  /** La sanción por no aceptar el turno; 0 es sin sanción. */
  sancionMin: z.number().int().min(0, 'No puede ser negativa').max(240, 'Máximo 240 minutos'),
  /** Paso 3: de a cuánto crece la distancia. */
  cercaniaPasoM: z.number().int().min(100, 'Mínimo 100 m').max(1000, 'Máximo 1000 m'),
  /** Cuánto se espera en cada distancia antes de crecer. */
  cercaniaEsperaSeg: z.number().int().min(5, 'Mínimo 5 s').max(30, 'Máximo 30 s'),
  /** Hasta dónde crece. Nunca más de 3 km (decisión del 10/12/2026). */
  cercaniaMaxKm: z.number().min(0.5, 'Mínimo 0,5 km').max(3, 'Máximo 3 km'),
  /** Cuánto se sigue buscando, desde que termina la primera vuelta, antes de cancelar. */
  seguirBuscandoMin: z.number().int().min(1, 'Mínimo 1 minuto').max(15, 'Máximo 15 minutos'),
});
export type AjustesTurnos = z.infer<typeof ajustesTurnosSchema>;

export const AJUSTES_TURNOS_DE_FABRICA: AjustesTurnos = {
  // El motor nuevo se prende en la salida (etapa 5), cuando todos tengan la app nueva.
  motor: 'actual',
  alLadoM: 150,
  turnos: true,
  turnoSeg: 10,
  turnosQueSeLlaman: 5,
  esperaFueraMin: 3,
  // Prendida desde el primer día (decisión del 11/12/2026).
  sancionMin: 30,
  cercaniaPasoM: 200,
  cercaniaEsperaSeg: 10,
  cercaniaMaxKm: 3,
  seguirBuscandoMin: 5,
};

/** Las distancias de la cercanía, en metros: desde «al lado» más un paso hasta el tope. */
export function distanciasDeCercania(a: Pick<AjustesTurnos, 'alLadoM' | 'cercaniaPasoM' | 'cercaniaMaxKm'>): number[] {
  const tope = Math.round(a.cercaniaMaxKm * 1000);
  const distancias: number[] = [];
  for (let d = a.alLadoM + a.cercaniaPasoM; distancias.length < 100; d += a.cercaniaPasoM) {
    distancias.push(Math.min(d, tope));
    if (d >= tope) break;
  }
  return distancias;
}

/** Cada cuánto, como mucho, se le recuerda una oferta a quien no ha respondido. */
export const RECORDATORIOS_MAXIMOS = 3;

/** En qué parte de la búsqueda va una carrera. */
export const ETAPAS_DE_BUSQUEDA = ['al_lado', 'turno', 'cercania', 'mas_cercanos'] as const;
export type EtapaDeBusqueda = (typeof ETAPAS_DE_BUSQUEDA)[number];

export const ETAPA_DE_BUSQUEDA_LABEL: Record<EtapaDeBusqueda, string> = {
  al_lado: 'Al lado',
  turno: 'Turno',
  cercania: 'Cercanía',
  mas_cercanos: 'Los más cercanos',
};

/** Por qué un conductor dejó de estar en una cola. */
export const MOTIVOS_DE_SALIDA_DE_COLA = [
  'salio', // él mismo
  'tomo_carrera',
  'no_acepto',
  'fuera_del_barrio',
  'sin_senal',
  'cerro_turno',
  'pausa',
  'sacado', // por la oficina
  'cancelo', // soltó la carrera que había tomado
] as const;
export type MotivoDeSalidaDeCola = (typeof MOTIVOS_DE_SALIDA_DE_COLA)[number];

export const MOTIVO_DE_SALIDA_LABEL: Record<MotivoDeSalidaDeCola, string> = {
  salio: 'Salió de la cola',
  tomo_carrera: 'Tomó una carrera',
  no_acepto: 'No aceptó su turno',
  fuera_del_barrio: 'Salió del barrio',
  sin_senal: 'Se quedó sin señal',
  cerro_turno: 'Cerró el turno de trabajo',
  pausa: 'Se puso en pausa',
  sacado: 'Lo sacó la oficina',
  cancelo: 'Soltó la carrera',
};

/** Una cola, como la ven el conductor y la oficina. */
export interface ColaResumen {
  id: string;
  nombre: string;
  tipo: 'paradero' | 'barrio' | 'pueblo';
  /** Cuántos hay enturnados ahora. */
  enCola: number;
  /** Carreras que salieron de aquí desde las 5 a. m. */
  serviciosHoy: number;
}

/** Lo que ve el conductor: su puesto y las cantidades, sin nombres. */
export interface TurnoDelConductor {
  /** Si la empresa tiene los turnos encendidos. */
  activos: boolean;
  /** La cola en la que está parado ahora, si está dentro de alguna. */
  aqui: { id: string; nombre: string } | null;
  /** Su turno, si está enturnado. */
  turno: {
    colaId: string;
    cola: string;
    puesto: number;
    de: number;
    desde: string;
    /** Salió del barrio o perdió la señal: hasta cuándo conserva el puesto. */
    conservaHasta: string | null;
  } | null;
  colas: ColaResumen[];
  /** Minutos que conserva el puesto si sale del barrio o pierde la señal. */
  esperaFueraMin?: number;
  /** Minutos de pausa por no aceptar su turno; 0 es sin sanción. */
  sancionMin?: number;
}

/** Un servicio de hoy, para que el conductor diga cuál estaba mal ubicado (pantalla 4). */
export interface ServicioDeHoy {
  rideId: string;
  /** Cuándo recogió al cliente. */
  hora: string;
  direccion: string;
  barrio: string | null;
  /** Ya avisó de esta. */
  avisada: boolean;
}

/** Un puesto de la cola, como lo ve la oficina. */
export interface PuestoDeCola {
  puesto: number;
  driverId: string;
  codigo: string;
  conductor: string;
  movil: string | null;
  placa: string | null;
  desde: string;
  estado: 'esperando' | 'con_oferta' | 'fuera' | 'sin_senal';
  /** Con `fuera` o `sin_senal`: hasta cuándo conserva el puesto. */
  conservaHasta: string | null;
}

export interface EventoDeCola {
  id: string;
  at: string;
  driverId: string;
  codigo: string;
  conductor: string;
  movil: string | null;
  tipo: 'entro' | 'recupero' | MotivoDeSalidaDeCola;
  detalle: string | null;
  /** Quién lo hizo, cuando fue la oficina. */
  actor: string | null;
}

export interface ColaDetalle extends ColaResumen {
  puestos: PuestoDeCola[];
  hoy: EventoDeCola[];
}

export interface SuspendidoPorTurno {
  driverId: string;
  codigo: string;
  conductor: string;
  movil: string | null;
  motivo: string;
  hasta: string;
}

export interface ColasDelPanel {
  activos: boolean;
  motor: MotorDeDespacho;
  enturnados: number;
  libresSinEnturnarse: number;
  suspendidos: SuspendidoPorTurno[];
  colas: ColaResumen[];
}
