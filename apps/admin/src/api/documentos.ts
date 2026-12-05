import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import { actions } from '../live/store';

/**
 * Lo que la sección Documentos le pide a la API (29/11/2026): el resumen y la
 * agenda de vencimientos, la rejilla para llenar fechas, lo que se exige, las
 * reglas de los recordatorios y las excepciones.
 */

export type Entidad = 'conductor' | 'vehiculo';

export interface TipoDeDocumento {
  id: string;
  clave: string;
  nombre: string;
  entidad: Entidad;
  avisa: boolean;
  bloquea: boolean;
  fijo: boolean;
  activo: boolean;
}

export interface Reglas {
  bloqueo: boolean;
  diasDeAviso: number[];
  avisarAlConductor: boolean;
  avisarALaOficina: boolean;
}

export interface ItemDeAgenda {
  entidad: Entidad;
  id: string;
  movil: string | null;
  placa: string | null;
  nombre: string;
  detalle: string;
  celular: string | null;
  enTurno: boolean;
  conAplicacion: boolean;
  excepcionHasta: string | null;
  clave: string;
  documento: string;
  bloquea: boolean;
  venceEl: string;
  numero: string | null;
  dias: number;
  avisos: number;
  visto: string | null;
  ultimoAviso: string | null;
}

export interface Agenda {
  hoy: string;
  ventana: number;
  reglas: Reglas;
  resumen: {
    conductores: number;
    vehiculos: number;
    alDia: number;
    noPuedenTrabajar: number;
    vehiculosBloqueados: number;
    vencenPronto: number;
    vencidos: number;
    excepciones: number;
  };
  items: ItemDeAgenda[];
}

export interface FilaDeRejilla {
  id: string;
  movil: string | null;
  placa: string | null;
  nombre: string;
  detalle: string;
  celular: string | null;
  enTurno: boolean;
  conAplicacion: boolean;
  excepcionHasta: string | null;
  docs: Record<string, { venceEl: string | null; numero: string | null }>;
}

export interface Rejilla {
  tipos: { clave: string; nombre: string; avisa: boolean; bloquea: boolean; fijo: boolean }[];
  ventana: number;
  filas: FilaDeRejilla[];
}

export interface ExcepcionListada {
  id: string;
  driverId: string | null;
  vehicleId: string | null;
  conductor: string | null;
  codigo: string | null;
  placa: string | null;
  movil: string | null;
  motivo: string;
  hasta: string;
  autorizo: string;
  creada: string;
  retirada: string | null;
  retiro: string | null;
  vigente: boolean;
}

export interface VistaPrevia {
  nuevas: number;
  cambian: number;
  dudosas: number;
  sinCambios: number;
  errores: { fila: number; quien: string; documento: string; motivo: string }[];
  cambios: {
    de: string;
    quien: string;
    movil: string | null;
    clave: string;
    documento: string;
    antes: string | null;
    despues: string;
    dudosa: boolean;
  }[];
}

export interface Carga {
  id: string;
  entidad: Entidad;
  fechas: number;
  por: string;
  creada: string;
  deshecha: string | null;
  seDeshace: boolean;
}

/** `activa`: sin el permiso de ver Documentos no se pide (03/12/2026). */
export function useAgenda(activa = true) {
  return useQuery({
    queryKey: ['documentos', 'agenda'],
    queryFn: () => api.get<Agenda>('/v1/admin/documentos/agenda'),
    enabled: activa,
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
  });
}

export function useRejilla(entidad: Entidad, activa = true) {
  return useQuery({
    queryKey: ['documentos', 'rejilla', entidad],
    queryFn: () => api.get<Rejilla>(`/v1/admin/documentos/rejilla?entidad=${entidad}`),
    enabled: activa,
  });
}

export function useTipos() {
  return useQuery({ queryKey: ['documentos', 'tipos'], queryFn: () => api.get<TipoDeDocumento[]>('/v1/admin/documentos/tipos') });
}

export function useExcepciones() {
  return useQuery({ queryKey: ['documentos', 'excepciones'], queryFn: () => api.get<ExcepcionListada[]>('/v1/admin/documentos/excepciones') });
}

export function useCargas(activa = true) {
  return useQuery({ queryKey: ['documentos', 'cargas'], queryFn: () => api.get<Carga[]>('/v1/admin/documentos/cargas'), enabled: activa });
}

/** Después de cambiar algo: todo lo de documentos se vuelve a leer, y la flota, que lleva «Papeles». */
export function useRefrescarDocumentos() {
  const qc = useQueryClient();
  return async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['documentos'] }),
      qc.invalidateQueries({ queryKey: ['ficha-conductor'] }),
      qc.invalidateQueries({ queryKey: ['ficha-vehiculo'] }),
      qc.invalidateQueries({ queryKey: ['vehiculos'] }),
      actions.refreshDrivers(),
      // Se llama después de guardar: si releer falla (sin conexión un
      // momento), lo guardado igual quedó guardado y no se dice lo contrario.
      // La siguiente lectura automática lo pone al día (05/12/2026).
    ]).catch(() => undefined);
  };
}

/** Guarda la fecha (o el número) de un documento, sea de los fijos o de los agregados. */
export function guardarValor(entrada: { entidad: Entidad; de: string; clave: string; venceEl?: string | null; numero?: string | null }) {
  return api.put('/v1/admin/documentos/valor', entrada);
}

/**
 * La fecha como la digite la oficina: `15/03/2027`, `15-3-27`, `150327` o
 * `2027-03-15`. Devuelve `AAAA-MM-DD`; `''` si está vacía; `null` si lo que
 * hay escrito no es una fecha que exista.
 *
 * Con `pasado` (nacimientos), el año de dos cifras que caería en el futuro
 * es del siglo anterior: `150380` es 1980, no 2080.
 */
export function leerFecha(texto: string, { pasado = false }: { pasado?: boolean } = {}): string | '' | null {
  const t = texto.trim();
  if (!t) return '';
  const real = (a: number, m: number, d: number) => {
    const f = new Date(Date.UTC(a, m - 1, d));
    return f.getUTCFullYear() === a && f.getUTCMonth() === m - 1 && f.getUTCDate() === d
      ? `${String(a).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      : null;
  };
  const anio = (s: string) => {
    if (s.length !== 2) return Number(s);
    const a = 2000 + Number(s);
    return pasado && a > new Date().getFullYear() ? a - 100 : a;
  };
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  if (m) return real(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2}|\d{4})$/.exec(t);
  if (m) return real(anio(m[3]!), Number(m[2]), Number(m[1]));
  m = /^(\d{2})(\d{2})(\d{2}|\d{4})$/.exec(t);
  if (m) return real(anio(m[3]!), Number(m[2]), Number(m[1]));
  return null;
}
