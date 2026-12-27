import type { EstadoDeBusqueda } from '../../db/schema';

/** Una vuelta de la búsqueda, desde el principio. */
export function vueltaNueva(o: { colaId?: string | null; primeraVueltaEn?: string | null; movil?: string | null } = {}): EstadoDeBusqueda {
  return {
    etapa: 'al_lado',
    paso: 0,
    colaId: o.colaId ?? null,
    alLadoHecho: false,
    llamado: null,
    turnosLlamados: 0,
    turnosSinSenal: 0,
    radioM: null,
    avisados: 0,
    lejanosHecho: false,
    vueltaDesde: new Date().toISOString(),
    primeraVueltaEn: o.primeraVueltaEn ?? null,
    ...(o.movil ? { movil: { driverId: o.movil, estado: 'pendiente' as const } } : {}),
  };
}
