/**
 * La campana de emergencia (etapa 4, 11/12/2026): lo que la oficina ve de una
 * alerta abierta. Al conductor no se le muestra nada de esto.
 */
export interface Emergencia {
  id: string;
  /** Cuándo la oprimió. */
  desde: string;
  /** Quién la atiende; nulo mientras siga sonando. */
  atendidaPor: string | null;
  atendidaAt: string | null;
  conductor: { id: string; nombre: string; codigo: string; telefono: string | null };
  /** El número del móvil en la empresa, o el código del conductor si el carro no tiene. */
  movil: string;
  placa: string | null;
  carro: string | null;
  /** La carrera que lleva, si lleva. */
  carrera: { id: string; codigo: string; estado: string; aBordoDesde: string | null; hacia: string | null } | null;
  /** Lo último que se sabe de dónde está. */
  ubicacion: { lat: number; lng: number; at: string | null; barrio: string | null } | null;
  /** Dónde estaba al oprimirla. */
  origen: { lat: number; lng: number } | null;
}

export type ResultadoDeEmergencia = 'real' | 'sin_querer';

export const RESULTADOS_DE_EMERGENCIA: Record<ResultadoDeEmergencia, string> = {
  real: 'Fue real',
  sin_querer: 'La oprimió sin querer',
};
