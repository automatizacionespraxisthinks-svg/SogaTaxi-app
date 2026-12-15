import type { RideStatus, TransitionActor, VehicleType } from './ride';
import type { DriverStatus } from './driver';
import type { WahaSessionStatus } from './events';

export const RIDE_STATUS_LABEL: Record<RideStatus, string> = {
  SCHEDULED: 'Reservada',
  PENDING: 'Pendiente',
  NOTIFIED: 'Notificada',
  ASSIGNED: 'Asignada',
  DRIVER_ARRIVED: 'Conductor en el sitio',
  IN_PROGRESS: 'En curso',
  COMPLETED: 'Finalizada',
  CANCELLED: 'Cancelada',
  UNASSIGNED: 'Sin asignar',
};

/**
 * Tono semántico de cada estado. Lo consume el sistema de diseño para elegir
 * color; ningún componente decide el color por su cuenta.
 */
/** Tipos de vehículo como los dice la oficina, no la clave interna. */
export const VEHICLE_TYPE_LABEL: Record<VehicleType, string> = {
  sedan: 'Sedán',
  hatchback: 'Hatchback',
  camioneta: 'Camioneta',
  van: 'Van',
};

/**
 * Los tonos de la interfaz. Los seis últimos son los de los estados
 * (29/11/2026): cada uno tiene su color y ese color no significa nada más.
 * «positive» es negro (hecho, bien) y «warning» dorado (para revisar).
 */
export type StatusTone =
  | 'neutral'
  | 'info'
  | 'accent'
  | 'progress'
  | 'positive'
  | 'warning'
  | 'critical'
  /** Verde: taxi disponible. */
  | 'available'
  /** Gris: taxi en pausa. */
  | 'paused'
  /** Naranja: buscando taxi. */
  | 'searching'
  /** Azul: taxi en camino. */
  | 'enroute'
  /** Morado: taxi en el lugar. */
  | 'onsite'
  /** Azul petróleo: carrera en curso. */
  | 'riding';

/**
 * Los mismos colores que las columnas del tablero (HU-UI-01): en oferta
 * ámbar, asignada azul, en el sitio rojo —hay un cliente por recoger— y en
 * curso verde. La PWA no los usa para sus botones de etapa: allí «Pasajero a
 * bordo» sería un botón rojo grande, y el rojo es para lo destructivo.
 */
export const RIDE_STATUS_TONE: Record<RideStatus, StatusTone> = {
  SCHEDULED: 'neutral',
  PENDING: 'neutral',
  NOTIFIED: 'searching',
  ASSIGNED: 'enroute',
  DRIVER_ARRIVED: 'onsite',
  IN_PROGRESS: 'riding',
  COMPLETED: 'positive',
  CANCELLED: 'neutral',
  UNASSIGNED: 'critical',
};

export const DRIVER_STATUS_LABEL: Record<DriverStatus, string> = {
  OFF_SHIFT: 'Fuera de turno',
  AVAILABLE: 'Disponible',
  ON_RIDE: 'En carrera',
  PAUSED: 'En pausa',
  BUSY: 'Ocupado',
};

export const DRIVER_STATUS_TONE: Record<DriverStatus, StatusTone> = {
  OFF_SHIFT: 'neutral',
  AVAILABLE: 'available',
  ON_RIDE: 'enroute',
  PAUSED: 'paused',
  BUSY: 'riding',
};

export const ACTOR_LABEL: Record<TransitionActor, string> = {
  system: 'Sistema',
  driver: 'Conductor',
  operator: 'Operador',
  customer: 'Cliente',
};

export const WAHA_STATUS_LABEL: Record<WahaSessionStatus, string> = {
  working: 'Conectada',
  starting: 'Iniciando',
  scan_qr: 'Esperando QR',
  failed: 'Caída',
  stopped: 'Detenida',
  no_response: 'WAHA no responde',
  missing: 'Ya no existe en WAHA',
};

export const WAHA_STATUS_TONE: Record<WahaSessionStatus, StatusTone> = {
  working: 'positive',
  starting: 'info',
  scan_qr: 'warning',
  failed: 'critical',
  // Detenida no es neutral para la oficina: es una línea que no atiende, y
  // va en rojo como el letrero que la anuncia (HU-UI-01, criterio 9).
  stopped: 'critical',
  no_response: 'critical',
  missing: 'neutral',
};
