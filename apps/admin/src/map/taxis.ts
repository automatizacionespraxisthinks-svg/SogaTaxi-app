import type { Driver, RideStatus } from '@tax/shared';
import { token } from './style';

/*
 * Los colores de los taxis en el mapa (29/11/2026): disponible verde, en
 * pausa y fuera de turno gris, y en carrera el color de SU carrera —azul en
 * camino, morado en el lugar, azul petróleo con el pasajero—. Así el taxi y
 * la tarjeta de su carrera se ven del mismo color.
 *
 * Lo comparten el mapa de Operación y el de «Nueva carrera»: un taxi tiene
 * que verse igual en los dos.
 */
const COLOR_DEL_TAXI: Record<Driver['status'], string> = {
  AVAILABLE: '--estado-disponible',
  ON_RIDE: '--estado-en-camino',
  PAUSED: '--estado-pausa',
  // Con un pasajero por su cuenta (15/12/2026): el mismo color de «en curso».
  BUSY: '--estado-en-curso',
  OFF_SHIFT: '--line-strong',
};

const COLOR_DE_LA_CARRERA: Partial<Record<RideStatus, string>> = {
  NOTIFIED: '--estado-buscando',
  ASSIGNED: '--estado-en-camino',
  DRIVER_ARRIVED: '--estado-en-lugar',
  IN_PROGRESS: '--estado-en-curso',
};

/** El nombre de la variable de color del taxi (`--estado-…`), para quien pinta con ella. */
export const variableDelTaxi = (status: Driver['status'], carrera?: RideStatus) =>
  (status === 'ON_RIDE' && carrera && COLOR_DE_LA_CARRERA[carrera]) || COLOR_DEL_TAXI[status];

/** Con `carrera`, un taxi en carrera toma el color del estado de esa carrera. */
export const colorDelTaxi = (status: Driver['status'], carrera?: RideStatus) => token(variableDelTaxi(status, carrera));

/** El color de una carrera en el mapa; rojo solo si se quedó sin taxi. */
export const colorDeLaCarrera = (status: RideStatus) => token(COLOR_DE_LA_CARRERA[status] ?? (status === 'UNASSIGNED' ? '--danger-fill' : '--estado-buscando'));

/** El número del móvil en la empresa si se conoce; si no, la placa. */
export function rotulo(driver: Driver): string {
  const movil = driver.moviles?.find((m) => m.placa === driver.vehicle.plate && m.interno);
  return movil?.interno ?? driver.vehicle.plate;
}

/** «Móvil 045» o, si no tiene número, nada: la placa ya se muestra aparte. */
export function movilDe(driver: Driver): string | null {
  return driver.moviles?.find((m) => m.placa === driver.vehicle.plate && m.interno)?.interno ?? null;
}
