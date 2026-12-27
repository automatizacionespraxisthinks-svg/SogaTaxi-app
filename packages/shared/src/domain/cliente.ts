import { z } from 'zod';
import { MEDIOS_DE_PAGO, SERVICIOS, type MedioDePago, type Servicio } from './capacidades';
import { nombreClaro } from './datos-cliente';
import { pointSchema, type Point } from './geo';
import { MAX_CARRERAS_ACTIVAS, telefonoColombiano, type RideStatus, type TransitionActor } from './ride';

/**
 * La aplicación del cliente (15/12/2026): lo que hablan ella y la API.
 *
 * El cliente se registra solo con nombre y celular, sin código (decisión del
 * 15/12). El celular no está comprobado, así que escribirlo no da acceso a
 * nada de ese número: cada teléfono ve solo lo que se pidió desde él.
 */

/** La línea con la que quedan sus carreras en el panel y en Reportes. */
export const LINEA_APLICACION = 'Aplicación';

/**
 * El celular de muestra (27/12/2026), con el que entra el revisor de Google
 * Play. Lo que se pide con él es de mentira: no le llega a ningún conductor.
 * Va fijo y no en la configuración: si faltara, saldría un taxi de verdad.
 */
export const CELULAR_DE_MUESTRA = '+573000000000';

export const registroDelClienteSchema = z.object({
  nombre: z
    .string()
    .trim()
    .max(60, 'El nombre es muy largo')
    .refine((v) => nombreClaro(v), 'Escriba su nombre'),
  celular: z
    .string()
    .transform(telefonoColombiano)
    .pipe(z.string().regex(/^\+573\d{9}$/, 'Escriba su celular de 10 números')),
  /** Esta instalación, estable aunque cierre sesión: con ella se sostiene un bloqueo. */
  instalacion: z.string().uuid(),
});

export const pedidoDelClienteSchema = z.object({
  direccion: z.string().trim().min(3, 'Falta la dirección').max(200),
  indicacion: z.string().trim().max(160).optional(),
  punto: pointSchema,
  medioPago: z.enum(MEDIOS_DE_PAGO).default('efectivo'),
  servicio: z.enum(SERVICIOS).optional(),
  cantidad: z.number().int().min(1).max(MAX_CARRERAS_ACTIVAS).default(1),
});
export type PedidoDelCliente = z.input<typeof pedidoDelClienteSchema>;

export const MOTIVOS_DEL_CLIENTE = ['Ya no lo necesito', 'Se demora mucho', 'La dirección está mal', 'Otro motivo'] as const;

/** En qué va el viaje, con las palabras de la aplicación. */
export type EtapaDelViaje = 'buscando' | 'en_camino' | 'llego' | 'en_carrera' | 'terminado' | 'sin_taxi' | 'cancelado';

export interface TaxiDelViaje {
  movil: string | null;
  placa: string | null;
  conductor: string | null;
  /** Dónde va; nulo si no ha mandado su ubicación hace poco. */
  posicion: (Point & { rumbo: number | null }) | null;
}

export interface ViajeDelCliente {
  id: string;
  etapa: EtapaDelViaje;
  pedidoEn: string;
  cerradoEn: string | null;
  recogida: string;
  indicacion: string | null;
  punto: Point | null;
  medioPago: MedioDePago;
  servicio: Servicio | null;
  taxi: TaxiDelViaje | null;
  /** Minutos que faltan para que llegue; solo en camino y con posición reciente. */
  minutos: number | null;
  /** Quién lo canceló, si se canceló. */
  canceladoPor: TransitionActor | null;
  /** Lo que va en el enlace de «Compartir mi viaje». */
  enlace: string;
  /** Pedido con el celular de muestra: no se envía ningún taxi. */
  muestra?: true;
}

/** Lo que ve quien recibe el enlace: el taxi, sin el nombre ni el celular del cliente. */
export interface ViajeCompartido {
  etapa: EtapaDelViaje;
  taxi: TaxiDelViaje | null;
}

export interface CuentaDelCliente {
  nombre: string;
  celular: string;
  /** Números de la oficina; nulos si no están configurados. */
  oficina: { whatsapp: string | null; telefono: string | null };
}

/** Un resultado del buscador de direcciones. */
export interface LugarEncontrado {
  nombre: string;
  detalle: string | null;
  punto: Point;
  /** Solo el barrio: hay que mover el mapa hasta el punto exacto antes de pedir. */
  aproximado?: boolean;
}

/** Cierres del sistema por falta de conductor: para el cliente, «no encontramos taxi». */
const SIN_TAXI = new Set(['sin_conductor', 'caducada']);

export function etapaDelViaje(status: RideStatus, cancelCode: string | null): EtapaDelViaje {
  switch (status) {
    case 'ASSIGNED':
      return 'en_camino';
    case 'DRIVER_ARRIVED':
      return 'llego';
    case 'IN_PROGRESS':
      return 'en_carrera';
    case 'COMPLETED':
      return 'terminado';
    case 'CANCELLED':
      return cancelCode && SIN_TAXI.has(cancelCode) ? 'sin_taxi' : 'cancelado';
    default:
      return 'buscando';
  }
}

export const etapaViva = (e: EtapaDelViaje): boolean => e === 'buscando' || e === 'en_camino' || e === 'llego' || e === 'en_carrera';
