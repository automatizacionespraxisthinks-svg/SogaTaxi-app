import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Check, Download, Search, SlidersHorizontal, X } from 'lucide-react';
import type { Ride, RideStatus } from '@tax/shared';
import {
  LINEA_APLICACION,
  OPEN_RIDE_STATUSES,
  RIDE_STATUSES,
  RIDE_STATUS_TONE,
  diaLocal,
  formatRelative,
  formatTime,
  resumenDeExigencias,
  ETAPA_DE_BUSQUEDA_LABEL,
} from '@tax/shared';
import { BANDA_DE_ESTADO, Button, Card, EmptyState, Segmented, Sheet, StatusPill, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { toRide, type ApiRide } from '../api/mappers';
import { useExportar } from '../api/exportaciones';
import { usePuede } from '../api/queries';
import { RangoDeFechas } from '../components/Filtros';
import { Buscador } from '../components/Buscador';
import { RideDetail } from '../components/RideDetail';
import { BotonRelanzar } from '../components/BotonRelanzar';
import { Reservas } from '../components/Reservas';
import { cuandoEs } from '../api/reservas';
import { loadRideDetail, useLive } from '../live/store';

/**
 * Carreras: el listado para buscar y revisar (rehecho el 29/11/2026).
 *
 * Hasta aquí mostraba las 300 más recientes y no se podía pedir «las de
 * ayer». Ahora el periodo se elige arriba y lo trae la API; el buscador
 * también mira el móvil, la placa y el conductor, y cada fila dice lo que la
 * operadora necesita sin abrirla: la hora exacta, a dónde, quién es el
 * cliente, qué taxi la llevó, quién la registró y, si se canceló, por qué.
 */

type Periodo = 'hoy' | 'ayer' | '7d' | 'rango';
type Filtro = 'todas' | 'activas' | 'reservas' | 'finalizadas' | 'canceladas' | 'sin-taxi';

const ABIERTAS = new Set<RideStatus>(OPEN_RIDE_STATUSES);

/** Sin taxi: nadie la tomó, o el sistema la cerró por eso. */
const sinTaxi = (r: Ride) => r.status === 'UNASSIGNED' || (r.status === 'CANCELLED' && r.cancelledBy === 'system');

const FILTROS: { value: Filtro; label: string; match: (r: Ride) => boolean }[] = [
  { value: 'todas', label: 'Todas', match: () => true },
  { value: 'activas', label: 'Activas', match: (r) => ABIERTAS.has(r.status) },
  // Las reservas no son del periodo: son las que esperan su hora, sea cuando sea.
  { value: 'reservas', label: 'Reservas', match: (r) => r.status === 'SCHEDULED' },
  { value: 'finalizadas', label: 'Finalizadas', match: (r) => r.status === 'COMPLETED' },
  { value: 'canceladas', label: 'Canceladas', match: (r) => r.status === 'CANCELLED' && !sinTaxi(r) },
  { value: 'sin-taxi', label: 'Sin taxi', match: sinTaxi },
];

/** Como se le dice a cada estado en la oficina. */
const ETIQUETA: Record<RideStatus, string> = {
  SCHEDULED: 'Reservada',
  PENDING: 'Recibida',
  NOTIFIED: 'Buscando taxi',
  UNASSIGNED: 'Sin taxi',
  ASSIGNED: 'Taxi en camino',
  DRIVER_ARRIVED: 'Taxi en el lugar',
  IN_PROGRESS: 'En curso',
  COMPLETED: 'Finalizada',
  CANCELLED: 'Cancelada',
};

const QUIEN_CANCELO: Record<string, string> = {
  customer: 'El cliente',
  driver: 'El conductor',
  operator: 'La oficina',
  system: 'El sistema',
  integration: 'El cliente',
};

/** `AAAA-MM-DD` de hace `n` días, en hora de Sogamoso. */
const haceDias = (n: number) => diaLocal(new Date(Date.now() - n * 86_400_000));

function rangoDe(periodo: Periodo, desde: string, hasta: string): { desde: string; hasta: string } {
  const hoy = haceDias(0);
  if (periodo === 'ayer') return { desde: haceDias(1), hasta: haceDias(1) };
  if (periodo === '7d') return { desde: haceDias(6), hasta: hoy };
  if (periodo === 'rango') {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(desde) ? desde : hoy;
    const h = /^\d{4}-\d{2}-\d{2}$/.test(hasta) ? hasta : d;
    return d <= h ? { desde: d, hasta: h } : { desde: h, hasta: d };
  }
  return { desde: hoy, hasta: hoy };
}

const minutosEntre = (a?: string, b?: string) =>
  a && b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000)) : null;

/** `300 555 8812`, o solo el final cuando la carrera ya terminó. */
function celular(telefono: string, completo: boolean): string {
  const digitos = telefono.replace(/^\+57/, '').replace(/\D/g, '');
  if (!completo) return `··· ··· ${digitos.slice(-4)}`;
  return digitos.length === 10 ? `${digitos.slice(0, 3)} ${digitos.slice(3, 6)} ${digitos.slice(6)}` : digitos;
}

const FILAS_POR_TANDA = 150;

/** «Yolanda P.»: el nombre de la operadora, corto para la columna. */
function nombreCorto(nombre: string): string {
  const [primero, segundo] = nombre.trim().split(/\s+/);
  return segundo ? `${primero} ${segundo.charAt(0)}.` : (primero ?? nombre);
}

export function Carreras() {
  const { rideId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { exportar, generando } = useExportar();
  const puede = usePuede();
  const toast = useToast();
  const puedeExportar = puede('reportes.exportar');
  const puedeRelanzar = puede('carreras.despachar');

  const vivas = useLive((s) => s.rides);
  const pulseRideId = useLive((s) => s.pulseRideId);
  const zones = useLive((s) => s.zones);

  /*
   * Los filtros viven en la dirección (`?periodo=ayer&estado=canceladas`), no
   * en el estado del componente: sobreviven a abrir y cerrar una ficha, a
   * recargar la página y al botón de atrás.
   */
  const [params, setParams] = useSearchParams();
  const periodo: Periodo = (['hoy', 'ayer', '7d', 'rango'] as const).find((p) => p === params.get('periodo')) ?? 'hoy';
  const filtro: Filtro = FILTROS.find((f) => f.value === params.get('estado'))?.value ?? 'todas';
  const query = params.get('q') ?? '';
  const zoneId = params.get('zona') ?? '';
  // Llega desde Operadoras («Ver sus carreras»): solo las que registró esa persona.
  const operadora = /^[0-9a-f-]{36}$/i.test(params.get('operadora') ?? '') ? params.get('operadora')! : '';
  // Con el mismo «No incluir pruebas» de Operadoras: así las cuentas coinciden.
  const sinPruebas = operadora !== '' && params.get('pruebas') === 'no';
  const rango = rangoDe(periodo, params.get('desde') ?? '', params.get('hasta') ?? '');
  const incluyeHoy = rango.hasta >= haceDias(0);
  const variosDias = rango.desde !== rango.hasta;

  const cambiar = (cambios: Record<string, string>) => {
    setParams(
      (previos) => {
        const siguientes = new URLSearchParams(previos);
        for (const [clave, valor] of Object.entries(cambios)) {
          if (!valor) siguientes.delete(clave);
          else siguientes.set(clave, valor);
        }
        return siguientes;
      },
      // Escribir en el buscador no llena el historial de pasos de atrás.
      { replace: true },
    );
  };

  // Se espera a que deje de escribir para preguntarle a la API.
  const [buscado, setBuscado] = useState(query.trim());
  useEffect(() => {
    const espera = window.setTimeout(() => setBuscado(query.trim()), 300);
    return () => window.clearTimeout(espera);
  }, [query]);

  const consulta = useQuery({
    queryKey: ['carreras', rango.desde, rango.hasta, buscado, operadora, sinPruebas],
    queryFn: async () => {
      const q = new URLSearchParams({ desde: rango.desde, hasta: rango.hasta, limit: '1000' });
      if (buscado) q.set('q', buscado);
      if (operadora) q.set('creadaPor', operadora);
      if (sinPruebas) q.set('sinPruebas', 'true');
      return (await api.get<ApiRide[]>(`/v1/admin/rides?${q.toString()}`)).map(toRide);
    },
    // Lo de hoy se mueve; lo de ayer ya no.
    refetchInterval: incluyeHoy ? 12_000 : false,
    placeholderData: (previo) => previo,
  });
  /*
   * Las reservas pendientes (02/12/2026) se piden aparte: son para una hora
   * que todavía no llega, así que no caben en «hoy» ni en «ayer». Vienen
   * todas las que esperan, de la más próxima a la más lejana.
   */
  const pendientes = useQuery({
    // Con la búsqueda y la persona, como las demás (15/12/2026); el periodo no las filtra.
    queryKey: ['reservas', buscado, operadora, sinPruebas],
    queryFn: async () => {
      const q = new URLSearchParams({ status: 'SCHEDULED', limit: '500' });
      if (buscado) q.set('q', buscado);
      if (operadora) q.set('creadaPor', operadora);
      if (sinPruebas) q.set('sinPruebas', 'true');
      return (await api.get<ApiRide[]>(`/v1/admin/rides?${q.toString()}`))
        .map(toRide)
        .sort((a, b) => (a.scheduledFor ?? '').localeCompare(b.scheduledFor ?? ''));
    },
    refetchInterval: 15_000,
    placeholderData: (previo) => previo,
  });
  const reservas = (pendientes.data ?? []).filter((r) => !zoneId || r.zoneId === zoneId);
  const actualizar = () => {
    void pendientes.refetch();
    void consulta.refetch();
  };

  // Una carrera nueva en vivo: se vuelve a preguntar para que aparezca ya.
  const laMasNueva = vivas[0]?.id;
  useEffect(() => {
    if (incluyeHoy) void consulta.refetch();
    void pendientes.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laMasNueva]);

  /** Las del periodo, con el estado más fresco: el que llega en vivo. */
  const delPeriodo = useMemo(() => {
    const enVivo = new Map(vivas.map((r) => [r.id, r]));
    return (consulta.data ?? []).map((r) => {
      const viva = enVivo.get(r.id);
      // Lo que solo trae el listado (quién la registró, el taxi) se conserva.
      return viva ? { ...r, ...viva, createdByName: r.createdByName, driverName: viva.driverName ?? r.driverName } : r;
    });
  }, [consulta.data, vivas]);

  const enLaZona = useMemo(
    () => (zoneId ? delPeriodo.filter((r) => r.zoneId === zoneId) : delPeriodo),
    [delPeriodo, zoneId],
  );
  /*
   * Las abiertas creadas antes del periodo (03/12/2026): una carrera pedida a
   * las 23:55 y todavía en curso —o sin taxi— pasada la medianoche no salía
   * en «Hoy», aunque seguía en la calle. Salen del estado en vivo, que trae
   * todas las abiertas, y son parte de la base de todos los filtros y de sus
   * cuentas («Todas», «Activas», «Sin taxi»…), no solo de «Activas». Con
   * búsqueda o filtro de operadora no se añaden: esos filtros los aplica la API.
   */
  const base = useMemo(() => {
    if (!incluyeHoy || buscado || operadora) return enLaZona;
    const yaEstan = new Set(delPeriodo.map((r) => r.id));
    const deAntes = vivas.filter(
      (r) => ABIERTAS.has(r.status) && !yaEstan.has(r.id) && (!zoneId || r.zoneId === zoneId),
    );
    return deAntes.length === 0 ? enLaZona : [...enLaZona, ...deAntes];
  }, [enLaZona, delPeriodo, vivas, incluyeHoy, buscado, operadora, zoneId]);
  const cuentas = useMemo(
    () =>
      ({
        ...Object.fromEntries(FILTROS.map((f) => [f.value, base.filter(f.match).length])),
        // Todas las que esperan, no solo las reservadas en este periodo.
        reservas: reservas.length,
      }) as Record<Filtro, number>,
    [base, reservas.length],
  );
  const activo = FILTROS.find((f) => f.value === filtro) ?? FILTROS[0]!;
  const filas = useMemo(() => base.filter(activo.match), [base, activo]);
  /*
   * Se dibujan de a 150 al bajar (15/12/2026): con 1.000 carreras, cambiar de
   * pestaña dejaba la pantalla quieta más de un segundo.
   */
  const lista = [rango.desde, rango.hasta, filtro, buscado, operadora, zoneId].join('|');
  const [dibujo, setDibujo] = useState({ lista, filas: FILAS_POR_TANDA });
  const dibujadas = dibujo.lista === lista ? dibujo.filas : FILAS_POR_TANDA;
  const finDeTanda = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const marca = finDeTanda.current;
    if (!marca) return;
    const vigia = new IntersectionObserver(
      (vistas) => {
        if (vistas.some((v) => v.isIntersecting)) setDibujo({ lista, filas: dibujadas + FILAS_POR_TANDA });
      },
      { root: marca.closest('main'), rootMargin: '1500px 0px' },
    );
    vigia.observe(marca);
    return () => vigia.disconnect();
  }, [lista, dibujadas, filas.length]);

  const verReservas = filtro === 'reservas';
  // La ficha con todo su detalle (la que trae `vivas`) antes que la fila del listado.
  const selected =
    delPeriodo.find((r) => r.id === rideId) ??
    vivas.find((r) => r.id === rideId) ??
    reservas.find((r) => r.id === rideId) ??
    null;
  // Una carrera abierta por su enlace puede no estar en el periodo que se ve.
  useEffect(() => {
    if (!rideId || selected) return;
    let vivo = true;
    void loadRideDetail(rideId).catch((causa: unknown) => {
      if (!vivo) return;
      toast.push({
        tone: 'warning',
        title: 'No se pudo abrir esa carrera',
        description: causa instanceof ApiError ? causa.message : 'Revise la conexión y vuelva a intentarlo.',
      });
    });
    return () => {
      vivo = false;
    };
    // `toast` no cambia de una vez a otra.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rideId, selected]);

  return (
    <div className="space-y-3 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={periodo}
          onChange={(p: Periodo) => cambiar({ periodo: p === 'hoy' ? '' : p, desde: p === 'rango' ? rango.desde : '', hasta: p === 'rango' ? rango.hasta : '' })}
          options={[
            { value: 'hoy', label: 'Hoy' },
            { value: 'ayer', label: 'Ayer' },
            { value: '7d', label: '7 días' },
            { value: 'rango', label: 'Fechas' },
          ]}
        />
        {periodo === 'rango' ? (
          // El mismo selector de Reportes: las dos fechas se aplican juntas. Antes
          // el periodo cambiaba solo mientras se escribía (15/12/2026).
          <RangoDeFechas desde={rango.desde} hasta={rango.hasta} hoy={haceDias(0)} onCambiar={(r) => cambiar(r)} />
        ) : null}
        <Segmented
          value={filtro}
          onChange={(f: Filtro) => cambiar({ estado: f === 'todas' ? '' : f })}
          options={FILTROS.map((f) => ({ value: f.value, label: f.label, count: cuentas[f.value] }))}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-60 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
          <Buscador
            valor={query}
            maxLength={80}
            onCambiar={(q) => cambiar({ q })}
            placeholder="Código, cliente, celular, dirección, móvil, placa o conductor…"
            className="pl-8"
            aria-label="Buscar carreras"
          />
        </div>

        {operadora ? (
          <button
            type="button"
            onClick={() => cambiar({ operadora: '', pruebas: '' })}
            title="Quitar este filtro y ver las de todos"
            className="flex h-9 items-center gap-1.5 rounded-md bg-ink px-3 text-base font-medium text-on-ink"
          >
            Registradas por {consulta.data?.[0]?.createdByName ?? 'esa persona'}
            {sinPruebas ? ' · sin pruebas' : ''}
            <span aria-hidden className="text-lg leading-none">×</span>
          </button>
        ) : null}

        <select
          value={zoneId}
          onChange={(e) => cambiar({ zona: e.target.value })}
          aria-label="Filtrar por zona"
          className="h-9 cursor-pointer rounded-md border border-line bg-surface px-2.5 text-base text-ink transition-colors duration-150 hover:border-line-strong"
        >
          <option value="">Todas las zonas</option>
          {zones.map((zone) => (
            <option key={zone.id} value={zone.id}>
              {zone.name}
            </option>
          ))}
        </select>

        {puedeExportar ? (
          <Button
            icon={<Download className="size-3.5" />}
            loading={generando('carreras-xlsx')}
            title={verReservas ? 'Excel con las reservas que esperan' : 'Excel con las carreras del periodo y los filtros que está viendo'}
            onClick={() =>
              void exportar({
                kind: 'carreras',
                format: 'xlsx',
                // Lo mismo que se ve (15/12/2026): antes eran siempre 30 días, sin
                // la persona que las registró y con otra búsqueda.
                desde: rango.desde,
                hasta: rango.hasta,
                createdBy: operadora || undefined,
                excludeTests: sinPruebas || undefined,
                sinTaxi: filtro === 'sin-taxi' ? true : filtro === 'canceladas' ? false : undefined,
                statuses:
                  filtro === 'todas'
                    ? undefined
                    : RIDE_STATUSES.filter((s) =>
                        filtro === 'activas'
                          ? ABIERTAS.has(s)
                          : filtro === 'reservas'
                            ? s === 'SCHEDULED'
                          : filtro === 'finalizadas'
                            ? s === 'COMPLETED'
                            : filtro === 'canceladas'
                              ? s === 'CANCELLED'
                              : s === 'UNASSIGNED' || s === 'CANCELLED',
                      ),
                zoneId: zoneId || undefined,
                query: query.trim() || undefined,
                filterLabel: filtro === 'todas' ? undefined : activo.label,
              })
            }
          >
            Exportar
          </Button>
        ) : null}
      </div>

      {verReservas ? (
        <Card flush className="overflow-hidden">
          <Reservas
            reservas={reservas}
            cargando={pendientes.isLoading}
            fallo={pendientes.isError}
            onCambio={actualizar}
            onAbrir={(ride) => navigate({ pathname: `/carreras/${ride.id}`, search: location.search })}
          />
          {reservas.length > 0 ? (
            <p className="border-t border-line px-4 py-2 text-micro text-ink-muted">
              {reservas.length} {reservas.length === 1 ? 'reserva espera' : 'reservas esperan'} su hora · cada una sale a buscar
              taxi sola, al más cercano. El periodo de arriba no las filtra.
            </p>
          ) : null}
        </Card>
      ) : (
      <Card flush className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[60rem] text-left">
            <thead>
              <tr className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.06em] text-ink-muted">
                <th className="w-1.5 p-0" />
                <Th>Hora</Th>
                <Th>Estado</Th>
                <Th>Recogida y destino</Th>
                <Th>Cliente</Th>
                <Th>Taxi</Th>
                <Th className="pr-4">Origen</Th>
              </tr>
            </thead>
            <tbody>
              {filas.slice(0, dibujadas).map((ride) => (
                <Fila
                  key={ride.id}
                  ride={ride}
                  conFecha={variosDias}
                  pulso={ride.id === pulseRideId}
                  puedeRelanzar={puedeRelanzar}
                  onAbrir={() => navigate({ pathname: `/carreras/${ride.id}`, search: location.search })}
                />
              ))}
              {filas.length > dibujadas ? (
                <tr ref={finDeTanda} aria-hidden>
                  <td colSpan={7} className="h-12" />
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {consulta.isError && !consulta.data ? (
          <EmptyState
            icon={<SlidersHorizontal className="size-4" />}
            title="No se pudieron cargar las carreras"
            description="Revise la conexión. Se vuelve a intentar sola."
            action={<Button onClick={() => void consulta.refetch()}>Reintentar</Button>}
          />
        ) : filas.length === 0 && !consulta.isLoading ? (
          <EmptyState
            icon={<SlidersHorizontal className="size-4" />}
            title="Ninguna carrera coincide"
            description="Pruebe con otro periodo, otro estado o limpie la búsqueda."
            action={<Button onClick={() => setParams({}, { replace: true })}>Limpiar filtros</Button>}
          />
        ) : (
          <p className="border-t border-line px-4 py-2 text-micro text-ink-muted">
            {consulta.isLoading
              ? 'Cargando…'
              : `${filas.length} ${filas.length === 1 ? 'carrera' : 'carreras'} · ${cuentas.finalizadas} finalizadas · ${cuentas.canceladas} canceladas · ${cuentas['sin-taxi']} sin taxi`}
            {(consulta.data?.length ?? 0) >= 1000 ? ' · se muestran las 1.000 más recientes: acorte el periodo para verlas todas' : ''}
          </p>
        )}
      </Card>
      )}

      <Sheet
        open={selected !== null}
        onClose={() => navigate({ pathname: '/carreras', search: location.search })}
        title={selected?.code ?? ''}
        subtitle={selected ? `${selected.customerName} · creada ${formatRelative(selected.createdAt)}` : undefined}
        width="lg"
      >
        {selected ? <RideDetail ride={selected} /> : null}
      </Sheet>
    </div>
  );
}

function Fila({
  ride,
  conFecha,
  pulso,
  puedeRelanzar,
  onAbrir,
}: {
  ride: Ride;
  conFecha: boolean;
  pulso: boolean;
  puedeRelanzar: boolean;
  onAbrir: () => void;
}) {
  // Una reserva todavía se puede llamar: su celular se ve completo.
  const abierta = ABIERTAS.has(ride.status) || ride.status === 'SCHEDULED';
  const esSinTaxi = sinTaxi(ride);
  const cerrada = ride.status === 'COMPLETED' || ride.status === 'CANCELLED';

  // Lo que va bajo la hora: hace cuánto, cuánto duró o a los cuántos minutos se canceló.
  const duracion = minutosEntre(ride.startedAt, ride.finishedAt);
  const hastaCancelar = minutosEntre(ride.createdAt, ride.updatedAt);
  const bajoLaHora = abierta
    ? ride.status === 'DRIVER_ARRIVED'
      ? `espera ${formatRelative(ride.updatedAt ?? ride.createdAt).replace(/^hace /, '')}`
      : formatRelative(ride.createdAt)
    : ride.status === 'COMPLETED'
      ? duracion !== null
        ? `duró ${duracion} min`
        : 'finalizada'
      : hastaCancelar !== null
        ? hastaCancelar < 1
          ? 'al momento'
          : `a los ${hastaCancelar} min`
        : '';

  // Lo que va bajo la dirección, según el caso.
  const exige = resumenDeExigencias(ride);
  const detalle =
    ride.status === 'CANCELLED'
      ? esSinTaxi
        ? 'Nadie la tomó'
        : `${QUIEN_CANCELO[ride.cancelledBy ?? ''] ?? 'Cancelada'}${ride.cancelReason ? `: «${ride.cancelReason}»` : ''}`
      : ride.status === 'UNASSIGNED'
        ? 'Nadie la aceptó'
        : ride.status === 'SCHEDULED' && ride.scheduledFor
          ? `Para ${cuandoEs(ride.scheduledFor).toLowerCase()}`
        : [ride.dropoff?.text ? `→ ${ride.dropoff.text}` : '', exige, ride.pickup.reference ?? ''].filter(Boolean).join(' · ');

  const franja = esSinTaxi
    ? 'bg-danger-fill'
    : cerrada
      ? 'bg-line-strong'
      : (BANDA_DE_ESTADO[ride.status as keyof typeof BANDA_DE_ESTADO] ?? 'bg-line-strong');

  const fecha = new Date(ride.createdAt).toLocaleDateString('es-CO', {
    day: 'numeric',
    month: 'short',
    timeZone: 'America/Bogota',
  });

  return (
    <tr
      onClick={onAbrir}
      className={cn(
        'cursor-pointer border-b border-line align-top last:border-0',
        'transition-colors duration-150 ease-[var(--ease-standard)] hover:bg-surface-sunk',
        esSinTaxi && ride.status === 'UNASSIGNED' && 'tone-critical bg-[var(--tone-bg)] hover:bg-[var(--tone-bg)]',
        pulso && 'animate-flash',
      )}
    >
      <td className={cn('w-1.5 p-0', franja)} />
      <Td className="whitespace-nowrap">
        <span className="tnum block text-ink">
          {conFecha ? `${fecha} · ` : ''}
          {formatTime(ride.createdAt)}
        </span>
        <span className={cn('block text-micro', esSinTaxi && abierta ? 'text-[var(--tone-ink)]' : 'text-ink-muted')}>{bajoLaHora}</span>
      </Td>
      <Td className="whitespace-nowrap">
        {cerrada && !esSinTaxi ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface-sunk px-2 py-0.5 text-micro font-medium text-ink-secondary">
            {ride.status === 'COMPLETED' ? <Check className="size-3" strokeWidth={3} /> : <X className="size-3" strokeWidth={3} />}
            {ETIQUETA[ride.status]}
          </span>
        ) : (
          <StatusPill tone={esSinTaxi ? 'critical' : RIDE_STATUS_TONE[ride.status]} live={ride.status === 'NOTIFIED'}>
            {esSinTaxi ? 'Sin taxi' : ETIQUETA[ride.status]}
          </StatusPill>
        )}
        <span className="mt-0.5 block font-mono text-micro text-ink-muted">{ride.code}</span>
      </Td>
      <Td className="max-w-72">
        <span className="block truncate text-ink">{ride.pickup.text}</span>
        {detalle ? <span className="block truncate text-micro text-ink-muted">{detalle}</span> : null}
      </Td>
      <Td className="max-w-48">
        <span className="block truncate text-ink">{ride.customerName}</span>
        {/* Completo mientras hay que poder llamarlo; al terminar, solo el final. */}
        <span className="tnum block font-mono text-micro text-ink-muted">{celular(ride.customerPhone, abierta)}</span>
      </Td>
      <Td className="max-w-52">
        {ride.status === 'UNASSIGNED' && puedeRelanzar ? (
          <BotonRelanzar rideId={ride.id} code={ride.code} />
        ) : ride.vehiclePlate ? (
          <>
            <span className="flex flex-wrap items-center gap-1.5">
              {ride.vehicleMovil ? (
                <span className="tnum rounded bg-ink px-1.5 text-caption font-semibold text-on-ink">{ride.vehicleMovil}</span>
              ) : null}
              <span className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-micro text-ink">{ride.vehiclePlate}</span>
            </span>
            {ride.driverName ? <span className="mt-0.5 block truncate text-micro text-ink-muted">{ride.driverName}</span> : null}
          </>
        ) : ride.status === 'NOTIFIED' || ride.status === 'PENDING' ? (
          <span className="text-micro text-ink-muted">{ride.waveLog?.at(-1)?.etapa ? ETAPA_DE_BUSQUEDA_LABEL[ride.waveLog.at(-1)!.etapa!] : 'Buscando'}</span>
        ) : (
          <span className="text-ink-muted">—</span>
        )}
      </Td>
      <Td className="whitespace-nowrap pr-4 text-micro text-ink-muted">
        {ride.createdByName ? nombreCorto(ride.createdByName) : ride.line === 'Oficina' ? 'Oficina' : ride.line === LINEA_APLICACION ? 'Aplicación' : 'WhatsApp'}
      </Td>
    </tr>
  );
}

function Th({ children, className }: { children?: ReactNode; className?: string }) {
  return <th className={cn('px-3 py-2 font-medium', className)}>{children}</th>;
}

function Td({ children, className }: { children?: ReactNode; className?: string }) {
  return <td className={cn('px-3 py-2 text-base', className)}>{children}</td>;
}
