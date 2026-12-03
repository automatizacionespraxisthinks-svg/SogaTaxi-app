/**
 * Eventos del outbox hacia n8n (§7). Cada entrega lleva las cabeceras
 * X-Tax-Event-Id, X-Tax-Timestamp y X-Tax-Signature, y el consumidor
 * descarta un evento cuyo rideVersion sea menor al ya procesado.
 */
export const OUTBOX_EVENT_TYPES = [
  'ride.created',
  'ride.assigned',
  'ride.reassigned',
  'ride.eta_updated',
  'ride.driver_arrived',
  'ride.started',
  'ride.completed',
  'ride.cancelled',
  'ride.no_driver',
  // No son de una carrera: una línea de WhatsApp cayó o volvió. n8n los
  // recibe para avisar al equipo técnico por el canal que se configure.
  'waha.line_down',
  'waha.line_up',
] as const;

export type OutboxEventType = (typeof OUTBOX_EVENT_TYPES)[number];

export type OutboxStatus = 'pending' | 'delivering' | 'delivered' | 'dead';

/**
 * Espera antes del siguiente intento: 1, 2, 4… segundos y luego cada minuto
 * (03/12/2026). Antes subía hasta 15 minutos y al décimo intento se rendía, de
 * modo que una caída de n8n de 17 minutos perdía los avisos, y uno que
 * volvía tras una caída larga podía esperar otros 15 minutos sin motivo.
 * Cuánto se insiste lo decide el plazo del aviso, no la cantidad de intentos.
 */
export function nextBackoffSeconds(attempt: number): number {
  return Math.min(60, 2 ** Math.max(0, attempt - 1));
}

/** Códigos de error estables que el agente sabe interpretar (RFC 9457, §7.1). */
export const API_ERROR_CODES = {
  MISSING_LOCATION: 'Falta la ubicación del punto de recogida',
  OUT_OF_COVERAGE: 'El punto está fuera del área de cobertura',
  RIDE_ALREADY_ACTIVE: 'El cliente ya tiene una carrera activa',
  /**
   * Llegó al tope de taxis a la vez (`MAX_CARRERAS_ACTIVAS`).
   *
   * Es distinto de `RIDE_ALREADY_ACTIVE`: ese dice «ya tiene uno y este no se
   * pidió como adicional», o sea un pedido repetido; este dice «pidió otro
   * más, de verdad, y ya no hay cupo». El agente los responde distinto.
   */
  MAX_ACTIVE_RIDES: 'El cliente llegó al tope de carreras activas',
} as const;

/**
 * Estado de cada línea de WhatsApp servida por WAHA (§9.1, §10.4).
 *
 * Los cinco primeros son los de WAHA. Los dos últimos los pone el monitor:
 * `no_response` cuando WAHA mismo no contesta, y `missing` cuando una línea
 * que existía ya no aparece entre las sesiones de WAHA.
 */
export type WahaSessionStatus =
  | 'working'
  | 'starting'
  | 'scan_qr'
  | 'failed'
  | 'stopped'
  | 'no_response'
  | 'missing';

export interface WahaSession {
  id: string;
  label: string;
  /** Nulo mientras la sesión no tiene número vinculado. */
  phone: string | null;
  status: WahaSessionStatus;
  /**
   * Si el monitor la da por conectada. Puede seguir siendo `true` con un
   * `starting` suelto: un reinicio de WAHA dura segundos y no es una caída.
   */
  connected: boolean;
  /** Desde cuándo está conectada, o caída. */
  statusSince: string | null;
  /** Nulo si el monitor todavía no la ha revisado nunca. */
  lastCheckAt: string | null;
}
