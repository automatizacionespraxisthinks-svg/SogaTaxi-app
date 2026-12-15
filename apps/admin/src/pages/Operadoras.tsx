import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, Headset, MessageCircle, Smartphone } from 'lucide-react';
import type { CarreraDeOperadora, DestinoDeCarreras, FilaOperadora, PeriodoRapido, RideStatus, TableroOperadoras } from '@tax/shared';
import {
  ETIQUETA_PERIODO,
  MAX_DIAS_INFORME,
  PERIODOS_RAPIDOS,
  RIDE_STATUS_LABEL,
  RIDE_STATUS_TONE,
  diaLocal,
  diasDelRango,
  duracionCorta,
  formatRelative,
  formatTime,
  hoyLocal,
  periodoDelRango,
  rangoDePeriodo,
  textoDelRango,
} from '@tax/shared';
import { Button, Card, EmptyState, Segmented, Skeleton, StatusPill, cn } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { ChartFrame, DataTable, StackedBars } from '../components/charts';
import { Casilla, RangoDeFechas } from '../components/Filtros';

/* --------------------------------------------------------------- formatos --- */

const numero = (n: number) => n.toLocaleString('es-CO');
const pct = (parte: number, total: number) => (total > 0 ? `${Math.round((parte / total) * 100)} %` : '—');
const hora = (h: number) => `${h}:00`;
const diaCorto = (dia: string) => {
  const [, m, d] = dia.split('-');
  return `${Number(d)}/${Number(m)}`;
};

/* ---------------------------------------------------------------- filtros --- */

interface Filtros {
  desde: string;
  hasta: string;
  sinPruebas: boolean;
  operadora?: string;
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f-]{36}$/i;

/** Como en Reportes: el periodo vive en la dirección, y recargar no lo borra. */
function useFiltros() {
  const [params, setParams] = useSearchParams();
  // Pasada la medianoche «7 días» son otros (15/12/2026): antes se quedaba en los de ayer.
  const hoy = hoyLocal();
  const filtros = useMemo<Filtros>(() => {
    let desde = params.get('desde') ?? '';
    let hasta = params.get('hasta') ?? '';
    if (!FECHA.test(desde) || !FECHA.test(hasta) || desde > hasta || diasDelRango(desde, hasta) > MAX_DIAS_INFORME) {
      ({ desde, hasta } = rangoDePeriodo('7d', hoy));
    }
    const operadora = params.get('operadora');
    return {
      desde,
      hasta,
      sinPruebas: params.get('pruebas') !== 'si',
      operadora: operadora && UUID.test(operadora) ? operadora : undefined,
    };
  }, [params, hoy]);

  const cambiar = (cambios: Partial<Filtros>) => {
    const s = { ...filtros, ...cambios };
    const nuevos = new URLSearchParams();
    const porDefecto = rangoDePeriodo('7d', hoy);
    if (s.desde !== porDefecto.desde || s.hasta !== porDefecto.hasta) {
      nuevos.set('desde', s.desde);
      nuevos.set('hasta', s.hasta);
    }
    if (!s.sinPruebas) nuevos.set('pruebas', 'si');
    if (s.operadora) nuevos.set('operadora', s.operadora);
    setParams(nuevos);
  };
  return { filtros, cambiar, hoy };
}

const consultaDe = (f: Filtros) =>
  new URLSearchParams({ desde: f.desde, hasta: f.hasta, sinPruebas: String(f.sinPruebas) }).toString();

/* ------------------------------------------------------------------ página --- */

/**
 * Operadoras (29/11/2026): el trabajo de cada persona de la oficina.
 *
 * Una fila por persona, con una barra que dice qué pasó con las carreras que
 * registró —terminadas, canceladas, sin taxi— y debajo lo que hizo sobre las
 * de cualquiera: asignar a mano, relanzar, cancelar. Al lado, la ficha de la
 * persona elegida: a qué horas trabaja, cuánto por día y sus últimas carreras.
 *
 * El punto amarillo dice quién tiene el panel abierto ahora mismo.
 *
 * Solo cuenta bien si cada operadora entra con su propio usuario: lo que se
 * registre con una cuenta compartida queda a nombre de esa cuenta.
 */
export function Operadoras() {
  const { filtros, cambiar, hoy } = useFiltros();
  const consulta = consultaDe(filtros);
  const tablero = useQuery({
    queryKey: ['operadoras', consulta],
    queryFn: () => api.get<TableroOperadoras>(`/v1/reports/operadoras?${consulta}`),
    staleTime: 30_000,
    // Quién está en línea cambia sin que nadie toque nada.
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

  const t = tablero.data;
  const actualizando = tablero.isFetching && tablero.isPlaceholderData;
  const periodo = periodoDelRango(filtros.desde, filtros.hasta, hoy);
  // Sin nadie elegido, la ficha es la de quien más registró.
  const elegida = t?.operadoras.find((o) => o.id === filtros.operadora) ?? t?.operadoras[0];
  const enLinea = t?.operadoras.filter((o) => o.enLinea).length ?? 0;

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-base font-semibold text-ink">Qué registró y despachó cada persona de la oficina</p>
          <p className="text-caption text-ink-muted">
            {textoDelRango(filtros.desde, filtros.hasta)} · días completos en hora de Colombia
          </p>
        </div>
        {t ? (
          <p className="flex items-center gap-2 text-base text-ink-secondary">
            <PuntoEnLinea activo={enLinea > 0} />
            {enLinea === 0 ? 'Nadie con el panel abierto ahora' : enLinea === 1 ? '1 persona en línea ahora' : `${enLinea} personas en línea ahora`}
          </p>
        ) : null}
      </div>

      <Card className="flex flex-wrap items-center gap-2">
        <Segmented<PeriodoRapido | 'personalizado'>
          ink
          value={periodo ?? 'personalizado'}
          onChange={(p) => {
            if (p !== 'personalizado') cambiar(rangoDePeriodo(p, hoy));
          }}
          options={PERIODOS_RAPIDOS.map((p) => ({ value: p, label: ETIQUETA_PERIODO[p] }))}
        />
        <RangoDeFechas desde={filtros.desde} hasta={filtros.hasta} hoy={hoy} onCambiar={cambiar} />
        <div className="ml-auto">
          <Casilla
            marcada={filtros.sinPruebas}
            onCambiar={(sinPruebas) => cambiar({ sinPruebas })}
            title="Deja fuera las carreras de los teléfonos y las cuentas de conductor marcados como de prueba"
          >
            No incluir pruebas
          </Casilla>
        </div>
      </Card>

      {tablero.isError && !t ? (
        <Card>
          <EmptyState
            icon={<AlertTriangle className="size-4" />}
            tone="critical"
            title="No se pudo cargar"
            description={tablero.error instanceof ApiError ? tablero.error.message : 'Revise la conexión y vuelva a intentarlo.'}
            action={
              <Button size="sm" onClick={() => void tablero.refetch()}>
                Reintentar
              </Button>
            }
          />
        </Card>
      ) : !t ? (
        <div className="space-y-4">
          <Skeleton className="h-24" />
          <Skeleton className="h-96" />
        </div>
      ) : (
        <div aria-busy={actualizando} className={cn('space-y-4 transition-opacity duration-150', actualizando && 'opacity-60')}>
          <OficinaYWhatsApp tablero={t} />

          <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
            <Lista
              filas={t.operadoras}
              elegida={elegida?.id}
              onElegir={(id) => cambiar({ operadora: id })}
            />
            {elegida ? <Ficha operadora={elegida} tablero={t} consulta={consulta} filtros={filtros} /> : null}
          </div>

          <p className="text-micro text-ink-muted">
            Cada carrera cuenta a nombre del usuario con el que se registró. Si dos personas comparten un usuario, sus
            carreras salen juntas: cree un usuario para cada operadora en Sistema › Usuarios.
          </p>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- piezas --- */

/** Amarillo: tiene el panel abierto ahora. Gris: no. */
function PuntoEnLinea({ activo, className }: { activo: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('inline-block size-2.5 shrink-0 rounded-full', activo ? 'bg-brand ring-2 ring-ink' : 'bg-line-strong', className)}
    />
  );
}

const PARTES = [
  { clave: 'terminadas', titulo: 'Terminadas', color: 'var(--ink)' },
  { clave: 'abiertas', titulo: 'En curso', color: 'var(--brand-strong)' },
  { clave: 'canceladas', titulo: 'Canceladas', color: 'var(--line-strong)' },
  { clave: 'sinTaxi', titulo: 'Sin taxi', color: 'var(--danger-fill)' },
] as const;

/** Qué pasó con un grupo de carreras, en una sola barra. `ancho` de 0 a 1. */
function BarraDeDestino({ destino: d, ancho = 1 }: { destino: DestinoDeCarreras; ancho?: number }) {
  if (d.creadas === 0) return <div className="h-3 rounded-full bg-surface-sunk" />;
  return (
    <div className="h-3">
      <div className="flex h-3 overflow-hidden rounded-full" style={{ width: `${Math.max(4, Math.round(ancho * 100))}%` }}>
        {PARTES.map((parte) =>
          d[parte.clave] > 0 ? (
            <span
              key={parte.clave}
              title={`${parte.titulo}: ${numero(d[parte.clave])} (${pct(d[parte.clave], d.creadas)})`}
              style={{ flexGrow: d[parte.clave], background: parte.color }}
            />
          ) : null,
        )}
      </div>
    </div>
  );
}

function Leyenda() {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-micro text-ink-muted">
      {PARTES.map((parte) => (
        <li key={parte.clave} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: parte.color }} />
          {parte.titulo}
        </li>
      ))}
    </ul>
  );
}

/* ---------------------------------------------------- oficina y WhatsApp --- */

/** La oficina frente a lo que entró solo, por WhatsApp o por la aplicación, con la misma barra. */
function OficinaYWhatsApp({ tablero: t }: { tablero: TableroOperadoras }) {
  const aplicacion = t.aplicacion?.creadas ?? 0;
  const total = t.oficina.creadas + t.asistente.creadas + aplicacion;
  const maximo = Math.max(1, t.oficina.creadas, t.asistente.creadas, aplicacion);
  const filas = [
    { nombre: 'La oficina', icono: <Headset className="size-4" />, destino: t.oficina as DestinoDeCarreras },
    { nombre: 'WhatsApp', icono: <MessageCircle className="size-4" />, destino: t.asistente },
    ...(t.aplicacion && aplicacion > 0 ? [{ nombre: 'Aplicación', icono: <Smartphone className="size-4" />, destino: t.aplicacion }] : []),
  ];
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-base font-semibold text-ink">La oficina frente a WhatsApp{aplicacion > 0 ? ' y la aplicación' : ''}</p>
        <Leyenda />
      </div>
      <div className="space-y-2.5">
        {filas.map((f) => (
          <div key={f.nombre} className="grid grid-cols-[8.5rem_4.5rem_minmax(0,1fr)_minmax(0,16rem)] items-center gap-3">
            <span className="flex items-center gap-2 text-base font-medium text-ink">
              <span className="text-ink-muted">{f.icono}</span>
              {f.nombre}
            </span>
            <span className="text-right text-lg font-bold tnum text-ink">{numero(f.destino.creadas)}</span>
            <BarraDeDestino destino={f.destino} ancho={f.destino.creadas / maximo} />
            <span className="truncate text-caption text-ink-secondary">
              {f.destino.creadas === 0 ? (
                'Sin carreras en el periodo'
              ) : (
                <>
                  {pct(f.destino.creadas, total)} de todas · terminó {pct(f.destino.terminadas, f.destino.creadas)}
                  {f.destino.sinTaxi > 0 ? (
                    <strong className="font-semibold text-danger"> · {numero(f.destino.sinTaxi)} sin taxi</strong>
                  ) : null}
                </>
              )}
            </span>
          </div>
        ))}
      </div>
      {t.oficina.horaPico ? (
        <p className="text-caption text-ink-muted">
          La hora en que más registra la oficina es la de las <strong className="text-ink">{hora(t.oficina.horaPico.hora)}</strong>
          {' '}({numero(t.oficina.horaPico.carreras)} en el periodo).
        </p>
      ) : null}
    </Card>
  );
}

/* ------------------------------------------------------------------ lista --- */

function Lista({ filas, elegida, onElegir }: { filas: FilaOperadora[]; elegida?: string; onElegir: (id: string) => void }) {
  const maximo = Math.max(1, ...filas.map((f) => f.creadas));
  if (filas.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<Headset className="size-4" />}
          title="Todavía no hay usuarios de la oficina"
          description="Aquí aparece cada persona que entre al panel con su propio usuario (Sistema › Usuarios)."
        />
      </Card>
    );
  }
  return (
    <Card flush className="overflow-hidden">
      <div className="flex items-baseline justify-between gap-3 border-b border-line bg-surface-sunk px-4 py-2.5">
        <p className="text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">
          {filas.length === 1 ? '1 persona' : `${filas.length} personas`} · de la que más registró a la que menos
        </p>
        <p className="text-micro text-ink-muted">Toque una para ver su ficha</p>
      </div>
      <ul>
        {filas.map((o) => {
          const sinNada = o.creadas === 0 && !o.ultimaActividad;
          const acciones = [
            o.asignacionesManuales > 0 ? `asignó a mano ${numero(o.asignacionesManuales)}` : null,
            o.relanzamientos > 0 ? `relanzó ${numero(o.relanzamientos)}` : null,
            o.cancelacionesHechas > 0 ? `canceló ${numero(o.cancelacionesHechas)}` : null,
          ].filter(Boolean);
          return (
            <li key={o.id} className="border-b border-line last:border-b-0">
              <button
                type="button"
                onClick={() => onElegir(o.id)}
                aria-pressed={o.id === elegida}
                className={cn(
                  'grid w-full grid-cols-[minmax(0,13rem)_3.5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-1 px-4 py-3 text-left transition-colors duration-150',
                  o.id === elegida ? 'bg-accent-soft/70 shadow-[inset_4px_0_0_var(--brand)]' : 'hover:bg-surface-sunk',
                )}
              >
                <span className="min-w-0">
                  <span className="flex items-center gap-2">
                    <PuntoEnLinea activo={o.enLinea} />
                    <span className={cn('truncate text-lg font-semibold', sinNada ? 'text-ink-muted' : 'text-ink')}>{o.nombre}</span>
                  </span>
                  <span className="block truncate pl-[18px] text-caption text-ink-muted">
                    {o.rol}
                    {o.activo ? '' : ' · cuenta desactivada'}
                    {o.enLinea ? ' · en línea ahora' : ''}
                  </span>
                </span>
                <span className={cn('text-right text-title font-bold tnum', sinNada ? 'text-ink-muted' : 'text-ink')}>{numero(o.creadas)}</span>
                <span className="min-w-0 space-y-1.5">
                  <BarraDeDestino destino={o} ancho={o.creadas / maximo} />
                  <span className="block truncate text-caption text-ink-secondary">
                    {o.creadas === 0 ? (
                      'No registró carreras'
                    ) : (
                      <>
                        {numero(o.terminadas)} terminadas ({pct(o.terminadas, o.creadas)}) · {numero(o.canceladas)} canceladas
                        {o.sinTaxi > 0 ? <strong className="font-semibold text-danger"> · {numero(o.sinTaxi)} sin taxi</strong> : ' · 0 sin taxi'}
                      </>
                    )}
                  </span>
                </span>
                <span className="col-span-3 truncate pl-[18px] text-caption text-ink-muted">
                  {acciones.length > 0 ? `Además ${acciones.join(' · ')}` : 'No asignó a mano, ni relanzó, ni canceló'}
                  {o.asignacionP50 !== null ? ` · consigue taxi en ${duracionCorta(o.asignacionP50)}` : ''}
                  {o.ultimaActividad ? ` · última acción ${formatRelative(o.ultimaActividad)}` : ''}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/* ------------------------------------------------------------------ ficha --- */

function Ficha({
  operadora: o,
  tablero: t,
  consulta,
  filtros,
}: {
  operadora: FilaOperadora;
  tablero: TableroOperadoras;
  consulta: string;
  filtros: Filtros;
}) {
  const carreras = useQuery({
    queryKey: ['operadoras', o.id, 'carreras', consulta],
    queryFn: () => api.get<CarreraDeOperadora[]>(`/v1/reports/operadoras/${o.id}/carreras?${consulta}`),
    staleTime: 60_000,
  });
  const pico = Math.max(...o.porHora);
  const horaPico = pico > 0 ? o.porHora.indexOf(pico) : null;
  const porDia = o.diasConCarreras > 0 ? Math.round((o.creadas / o.diasConCarreras) * 10) / 10 : null;

  // De la primera a la última hora con carreras de la oficina, con un mínimo de 6 a 22.
  const horasConCarreras = t.oficina.porHora.flatMap((n, h) => (n > 0 ? [h] : []));
  const primera = Math.min(6, horasConCarreras[0] ?? 6);
  const ultima = Math.max(22, horasConCarreras.at(-1) ?? 22);
  const horas = Array.from({ length: ultima - primera + 1 }, (_, i) => primera + i);

  const susCarreras = `/carreras?${new URLSearchParams({ periodo: 'rango', desde: filtros.desde, hasta: filtros.hasta, operadora: o.id, ...(filtros.sinPruebas ? { pruebas: 'no' } : {}) }).toString()}`;

  return (
    <Card className="space-y-4 xl:sticky xl:top-4">
      <div className="flex items-center gap-3">
        <span className="relative flex size-12 shrink-0 items-center justify-center rounded-full bg-ink text-lg font-bold text-on-ink">
          {o.nombre.charAt(0)}
          <PuntoEnLinea activo={o.enLinea} className="absolute -bottom-0.5 -right-0.5 size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-title font-semibold text-ink">{o.nombre}</p>
          <p className="truncate text-caption text-ink-muted">
            {o.usuario} · {o.rol}
            {o.activo ? '' : ' · cuenta desactivada'}
          </p>
          <p className={cn('text-caption', o.enLinea ? 'font-semibold text-ink' : 'text-ink-muted')}>
            {o.enLinea
              ? 'En línea ahora: tiene el panel abierto'
              : o.ultimaActividad
                ? `No está en línea · última acción ${formatRelative(o.ultimaActividad)}`
                : 'No está en línea · sin acciones en el periodo'}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-md bg-surface-sunk p-3 sm:grid-cols-4 xl:grid-cols-2 2xl:grid-cols-4">
        <Dato titulo="Días con carreras" valor={`${o.diasConCarreras} de ${t.periodo.dias}`} />
        <Dato titulo="Por día trabajado" valor={porDia === null ? '—' : numero(porDia)} />
        <Dato titulo="Su hora más llena" valor={horaPico === null ? '—' : hora(horaPico)} />
        <Dato titulo="Consigue taxi en" valor={o.asignacionP50 === null ? '—' : duracionCorta(o.asignacionP50)} />
      </dl>

      <ChartFrame
        title="A qué horas trabaja"
        subtitle={`En amarillo, las de ${o.nombre.split(' ')[0]}; en gris, las del resto de la oficina`}
        table={
          <DataTable
            head={['Hora', o.nombre, 'Toda la oficina']}
            rows={horas.map((h) => [hora(h), o.porHora[h] ?? 0, t.oficina.porHora[h] ?? 0])}
          />
        }
      >
        <StackedBars
          height={150}
          data={horas.map((h) => {
            const todas = t.oficina.porHora[h] ?? 0;
            const suyas = o.porHora[h] ?? 0;
            return { label: String(h), values: [suyas, Math.max(0, todas - suyas)] };
          })}
          series={[o.nombre, 'Las demás']}
          colors={['var(--brand)', 'var(--muted)']}
        />
      </ChartFrame>

      {t.fechas.length > 1 ? (
        <ChartFrame
          title="Carreras registradas por día"
          subtitle="Un día sin barra es un día sin carreras suyas"
          table={<DataTable head={['Día', 'Carreras']} rows={t.fechas.map((d, i) => [d, o.porDia[i] ?? 0])} />}
        >
          <StackedBars
            height={130}
            data={t.fechas.map((d, i) => ({ label: diaCorto(d), values: [o.porDia[i] ?? 0] }))}
            series={['Carreras']}
            colors={['var(--ink)']}
          />
        </ChartFrame>
      ) : null}

      <section>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-ink">Sus últimas carreras</h2>
          {o.creadas > 0 ? (
            <Link
              to={susCarreras}
              className="flex items-center gap-1 rounded-md bg-brand px-3 py-1.5 text-base font-semibold text-on-brand transition-transform duration-150 hover:scale-[1.02]"
            >
              Ver sus carreras
              <ArrowRight className="size-4" />
            </Link>
          ) : null}
        </div>
        {carreras.isLoading ? (
          <Skeleton className="mt-2 h-32" />
        ) : carreras.isError && !carreras.data ? (
          <p className="flex h-24 items-center justify-center gap-2 text-caption text-ink-muted">
            No se pudieron cargar.
            <button type="button" className="underline underline-offset-2" onClick={() => void carreras.refetch()}>
              Reintentar
            </button>
          </p>
        ) : !carreras.data?.length ? (
          <p className="flex h-24 items-center justify-center text-caption text-ink-muted">No registró carreras en este periodo.</p>
        ) : (
          <ul className="mt-2 max-h-64 space-y-0.5 overflow-y-auto pr-1">
            {carreras.data.slice(0, 12).map((c) => (
              <li key={c.id}>
                <Link
                  to={`/carreras/${c.id}`}
                  className="flex items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors duration-150 hover:bg-surface-sunk"
                >
                  <span className="w-[5.5rem] shrink-0 text-caption tnum text-ink-muted">
                    {diaCorto(diaLocal(new Date(c.creada)))} · {formatTime(new Date(c.creada))}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-base text-ink">{c.recogida}</span>
                  {c.placa ? (
                    <span className="rounded-sm border border-ink bg-[var(--plate)] px-1.5 font-mono text-micro font-bold text-ink">
                      {c.placa}
                    </span>
                  ) : null}
                  <StatusPill tone={RIDE_STATUS_TONE[c.estado as RideStatus] ?? 'neutral'}>
                    {RIDE_STATUS_LABEL[c.estado as RideStatus] ?? c.estado}
                  </StatusPill>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}

function Dato({ titulo, valor }: { titulo: string; valor: string }) {
  return (
    <div>
      <dt className="text-micro uppercase tracking-[0.06em] text-ink-muted">{titulo}</dt>
      <dd className="text-lg font-semibold tnum text-ink">{valor}</dd>
    </div>
  );
}
