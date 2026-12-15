import { useQuery } from '@tanstack/react-query';
import { api } from './client';

/*
 * Rastreo (02/12/2026): lo que el panel le pide a `/v1/admin/recorridos`.
 * Los turnos los ve quien entra al panel; «ubicar» pide `moviles.ubicar`; los dos recorridos
 * piden el permiso `recorridos.ver` y cada consulta queda en la auditoría,
 * así que solo se piden cuando alguien los abre, y no se refrescan solos.
 */

export type TipoDeTramo = 'libre' | 'en_camino' | 'en_lugar' | 'en_curso' | 'ocupado' | 'pausa' | 'parada' | 'hueco' | 'fuera';
/** Los ratos que se dibujan con línea de color: sin señal va punteado y fuera de turno no se dibuja. */
export type TipoConLinea = Exclude<TipoDeTramo, 'hueco' | 'fuera'>;

/** `[lat, lng, segundos desde 1970]`. */
export type PuntoDelRecorrido = [number, number, number];

export interface ServicioDelTurno {
  id: string;
  code: string;
  status: string;
  assignedAt: string | null;
  arrivedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  pickupText: string;
  dropoffText: string | null;
  distanceKm: number | null;
  cancelledBy: string | null;
}

export interface TurnoDelDia {
  id: string;
  startedAt: string;
  endedAt: string | null;
  cierre: string | null;
  placa: string;
  movil: string | null;
  servicios: ServicioDelTurno[];
}

export interface Hueco {
  desde: string;
  hasta: string;
  minutos: number;
}

export interface RecorridoDelTurno {
  turno: {
    id: string;
    conductor: string;
    codigo: string;
    placa: string;
    movil: string | null;
    startedAt: string;
    endedAt: string | null;
    abierto: boolean;
    cierre: string | null;
  };
  resumen: {
    servicios: { total: number; terminados: number; cancelados: number };
    km: { total: number; conPasajero: number; vacio: number };
    minutos: { total: number; enServicio: number; conPasajero: number; libre: number; ocupado: number; pausa: number; sinSenal: number };
    lecturas: { total: number; descartadas: number };
    pausasGuardadas: boolean;
  };
  tramos: { tipo: TipoDeTramo; desde: string; hasta: string; rideId: string | null }[];
  paradas: { desde: string; hasta: string; lat: number; lng: number; minutos: number }[];
  huecos: Hueco[];
  puntos: PuntoDelRecorrido[];
  servicios: ServicioDelTurno[];
}

/** Todos los turnos de un día en un solo recorrido: lo mismo que un turno, sumado. */
export interface RecorridoDelDia extends Omit<RecorridoDelTurno, 'turno'> {
  fecha: string;
  turnos: RecorridoDelTurno['turno'][];
  abierto: boolean;
}

export interface RecorridoDeLaCarrera {
  code: string;
  status: string;
  sinConductor: boolean;
  abierta?: boolean;
  recogida: { lat: number; lng: number } | null;
  marcas: { tipo: 'acepto' | 'llego' | 'recogio' | 'termino' | 'cancelada'; at: string; punto: { lat: number; lng: number } | null; kmALaRecogida?: number | null }[];
  tramos: { tipo: 'en_camino' | 'en_lugar' | 'en_curso'; desde: string; hasta: string; minutos: number; km: number | null }[];
  kmTotal: number;
  huecos: Hueco[];
  puntos: PuntoDelRecorrido[];
  lecturas: { total: number; descartadas: number };
}

export type Ubicacion =
  | { hallado: false }
  | {
      hallado: true;
      driverId: string;
      conductor: string;
      codigo: string;
      placa: string;
      movil: string | null;
      enTurno: boolean;
      enVivo: boolean;
      estado: string;
      turnoDesde?: string | null;
      turnoCerrado?: string | null;
      ubicacion: { lat: number; lng: number; at: string } | null;
      carrera: { id: string; code: string; status: string; pickupText: string; dropoffText: string | null } | null;
    };

const SIN_REPETIR = { staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false } as const;

export function useTurnosDelDia(driverId: string, fecha: string) {
  return useQuery({
    queryKey: ['recorridos', 'turnos', driverId, fecha],
    queryFn: () => api.get<{ fecha: string; turnos: TurnoDelDia[] }>(`/v1/admin/recorridos/conductores/${driverId}/turnos?fecha=${fecha}`),
    enabled: Boolean(driverId && fecha),
    staleTime: 30_000,
  });
}

export function useRecorridoDelTurno(shiftId: string | null) {
  return useQuery({
    queryKey: ['recorridos', 'turno', shiftId],
    queryFn: () => api.get<RecorridoDelTurno>(`/v1/admin/recorridos/turnos/${shiftId}`),
    enabled: Boolean(shiftId),
    ...SIN_REPETIR,
  });
}

export function useRecorridoDelDia(driverId: string, fecha: string, activo: boolean) {
  return useQuery({
    queryKey: ['recorridos', 'dia', driverId, fecha],
    queryFn: () => api.get<RecorridoDelDia>(`/v1/admin/recorridos/conductores/${driverId}/dia?fecha=${fecha}`),
    enabled: activo,
    ...SIN_REPETIR,
  });
}

export function useRecorridoDeLaCarrera(rideId: string, activo: boolean) {
  return useQuery({
    queryKey: ['recorridos', 'carrera', rideId],
    queryFn: () => api.get<RecorridoDeLaCarrera>(`/v1/admin/recorridos/carreras/${rideId}`),
    enabled: activo,
    ...SIN_REPETIR,
  });
}

export const ubicarMovil = (q: string) => api.get<Ubicacion>(`/v1/admin/recorridos/ubicar?q=${encodeURIComponent(q)}`);

/* ------------------------------------------------------------- lo visible */

/** Un color, un significado: los mismos de Operación y de las aplicaciones. */
export const TRAMO: Record<TipoDeTramo, { nombre: string; color: string }> = {
  libre: { nombre: 'Libre', color: 'var(--estado-disponible)' },
  parada: { nombre: 'Libre, quieto más de 10 min', color: 'var(--estado-disponible-line)' },
  en_camino: { nombre: 'En camino a recoger', color: 'var(--estado-en-camino)' },
  en_lugar: { nombre: 'En el lugar', color: 'var(--estado-en-lugar)' },
  en_curso: { nombre: 'Con pasajero', color: 'var(--estado-en-curso)' },
  ocupado: { nombre: 'Ocupado, por su cuenta', color: 'var(--estado-en-curso)' },
  pausa: { nombre: 'En pausa', color: 'var(--estado-pausa)' },
  hueco: { nombre: 'Sin señal', color: 'transparent' },
  // Sin color de estado: fuera de turno no es ninguno de ellos.
  fuera: { nombre: 'Fuera de turno', color: 'var(--surface-sunk)' },
};

export const CIERRE: Record<string, string> = {
  conductor: 'lo cerró el conductor',
  inactividad: 'se cerró solo, por inactividad',
  suspension: 'se cerró por una suspensión',
  oficina: 'lo cerró la oficina',
  cambio_de_carro: 'se cerró al cambiar de carro',
  cambio_de_conductor: 'se cerró al cambiar de conductor',
  relevo: 'se cerró por relevo: otro conductor tomó el carro',
};

/** 135 → «2 h 15 min». */
export function duracion(minutos: number): string {
  if (minutos < 60) return `${minutos} min`;
  const h = Math.floor(minutos / 60);
  const m = minutos % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export const km = (valor: number) => `${valor.toLocaleString('es-CO', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
