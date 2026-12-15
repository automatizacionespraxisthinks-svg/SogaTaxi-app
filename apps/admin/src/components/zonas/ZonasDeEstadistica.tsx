import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Crosshair, Info, Plus } from 'lucide-react';
import type { TableroInforme, Zone } from '@tax/shared';
import { rangoDePeriodo } from '@tax/shared';
import { Button, EmptyState, Segmented, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { aConsulta } from '../../api/informes';
import { actions, useLive, zoneOf } from '../../live/store';
import { MapaDeCarrera } from '../MapaDeCarrera';
import { FormularioMoverZona } from '../FormulariosCatalogo';

/**
 * Zonas de estadística (29/11/2026): los barrios y las veredas.
 *
 * No deciden a quién se le avisa —el despacho es por cercanía—: sirven para
 * ver dónde se piden más carreras y dónde se quedan sin taxi. Por eso van
 * todas en un solo mapa, sombreadas según su movimiento, con la lista al
 * lado ordenada de la más a la menos concurrida.
 *
 * Antes cada zona tenía su propia tarjeta, y no se veía si se encimaban o si
 * quedaba un barrio sin cubrir.
 */

type Periodo = 'hoy' | '7d' | '30d';

export function ZonasDeEstadistica({ editable, verCifras, onNueva }: { editable: boolean; verCifras: boolean; onNueva: () => void }) {
  const { push } = useToast();
  const zones = useLive((s) => s.zones);
  const drivers = useLive((s) => s.drivers);
  const [periodo, setPeriodo] = useState<Periodo>('7d');
  const [elegida, setElegida] = useState<string | null>(null);
  const [moviendo, setMoviendo] = useState<Zone | null>(null);
  const [marcando, setMarcando] = useState(false);
  /** La zona que se va a quitar: pide un segundo clic para confirmar. */
  const [porQuitar, setPorQuitar] = useState<string | null>(null);
  const [quitando, setQuitando] = useState(false);

  const filtros = { ...rangoDePeriodo(periodo), sinPruebas: true };
  const tablero = useQuery({
    queryKey: ['reports', 'zonas', filtros.desde, filtros.hasta],
    queryFn: () => api.get<TableroInforme>(`/v1/reports/dashboard?${aConsulta(filtros)}`),
    enabled: verCifras,
    staleTime: 60_000,
  });

  /** Sin el informe no se sabe: va «—», no un cero que parece real (15/12/2026). */
  const hayCifras = verCifras && Boolean(tablero.data);

  const filas = useMemo(() => {
    const porNombre = new Map((tablero.data?.porZona ?? []).map((z) => [z.zona, z]));
    const enTurno = drivers.filter((d) => d.status !== 'OFF_SHIFT' && d.position);
    return zones
      .map((zona) => {
        const cifras = porNombre.get(zona.name);
        return {
          zona,
          carreras: cifras?.carreras ?? 0,
          sinTaxi: cifras?.sinTaxi ?? 0,
          taxis: enTurno.filter((d) => zoneOf(d.position!)?.id === zona.id).length,
        };
      })
      .sort((a, b) => b.carreras - a.carreras || a.zona.name.localeCompare(b.zona.name, 'es'));
  }, [zones, drivers, tablero.data]);

  const maximo = Math.max(1, ...filas.map((f) => f.carreras));
  // De casi transparente a bien marcado: la más concurrida es la más oscura.
  const relleno = useMemo(
    () => Object.fromEntries(filas.map((f) => [f.zona.id, verCifras ? 0.06 + 0.5 * (f.carreras / maximo) : 0.08])),
    [filas, maximo, verCifras],
  );
  const seleccionada = filas.find((f) => f.zona.id === elegida)?.zona ?? null;

  /**
   * Quitar una zona (30/11/2026). El primer clic pregunta y el segundo la
   * quita. No se borra el historial: sus carreras siguen en los reportes.
   */
  const quitar = async (zona: Zone) => {
    if (porQuitar !== zona.id) {
      setPorQuitar(zona.id);
      return;
    }
    setQuitando(true);
    try {
      const r = await api.del<{ quedan: number; puntoDePartida: string | null }>(`/v1/admin/zones/${zona.id}`);
      await actions.refreshZones();
      setElegida(null);
      push({
        tone: 'positive',
        title: `Se quitó ${zona.name}`,
        description: r.puntoDePartida
          ? `Sus carreras siguen en los reportes. El punto de partida pasó a ${r.puntoDePartida}.`
          : r.quedan === 0
            ? 'Ya no hay zonas. Las carreras sin ubicar se despachan desde la plaza principal.'
            : 'Sus carreras siguen en los reportes.',
      });
    } catch (causa) {
      push({ tone: 'critical', title: 'No se pudo quitar', description: causa instanceof ApiError ? causa.message : undefined });
    } finally {
      setQuitando(false);
      setPorQuitar(null);
    }
  };

  const usarDePartida = async (zona: Zone) => {
    setMarcando(true);
    try {
      await api.patch(`/v1/admin/zones/${zona.id}`, { esReferencia: true });
      await actions.refreshZones();
      push({ tone: 'positive', title: `${zona.name} es el punto de partida`, description: 'Las carreras que no se puedan ubicar se despachan desde su centro.' });
    } catch (causa) {
      push({ tone: 'critical', title: 'No se pudo cambiar', description: causa instanceof ApiError ? causa.message : undefined });
    } finally {
      setMarcando(false);
    }
  };

  if (zones.length === 0) {
    return (
      <div className="rounded-lg border border-line bg-surface">
        <EmptyState title="No hay zonas" description="Las zonas son los barrios y las veredas: sirven para ver dónde hay más movimiento. Sin zonas el despacho funciona igual; las carreras sin ubicar salen desde la plaza principal." action={editable ? <Button onClick={onNueva}>Nueva zona</Button> : undefined} />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-base text-ink-secondary">
          <Info className="size-4 shrink-0 text-ink-muted" />
          Sirven para ver dónde se piden más carreras. No cambian a quién se le avisa.
        </p>
        <div className="flex items-center gap-2">
          {verCifras ? (
            <Segmented
              value={periodo}
              onChange={(p: Periodo) => setPeriodo(p)}
              options={[
                { value: 'hoy', label: 'Hoy' },
                { value: '7d', label: '7 días' },
                { value: '30d', label: '30 días' },
              ]}
            />
          ) : null}
          {editable ? (
            <Button icon={<Plus className="size-3.5" />} onClick={onNueva}>
              Nueva zona
            </Button>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="relative min-h-[28rem]">
          <div className="absolute inset-0">
            <MapaDeCarrera zonas={zones} drivers={[]} relleno={relleno} elegida={elegida} className="size-full" />
          </div>
          <span className="pointer-events-none absolute left-3 top-3 rounded-full bg-ink px-3 py-1 text-caption text-on-ink">
            {verCifras ? 'Más oscuro = más carreras' : 'Zonas de la ciudad'}
          </span>
        </div>

        <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
          <div className="grid grid-cols-[1.5rem_minmax(0,1fr)_3.5rem_3.5rem] gap-2 border-b border-line bg-surface-sunk px-3 py-2 text-micro uppercase tracking-[0.05em] text-ink-muted">
            <span>#</span>
            <span>Zona · carreras</span>
            <span className="text-right">Sin taxi</span>
            <span className="text-right">Taxis ahora</span>
          </div>
          <ul className="max-h-[24rem] overflow-y-auto">
            {filas.map((f, i) => (
              <li key={f.zona.id}>
                <button
                  type="button"
                  onClick={() => setElegida(elegida === f.zona.id ? null : f.zona.id)}
                  aria-pressed={elegida === f.zona.id}
                  className={cn(
                    'grid w-full grid-cols-[1.5rem_minmax(0,1fr)_3.5rem_3.5rem] items-center gap-2 border-b border-line px-3 py-2 text-left text-base last:border-b-0 hover:bg-surface-sunk',
                    elegida === f.zona.id && 'bg-accent-soft/60',
                  )}
                >
                  <span className="tnum text-ink-muted">{i + 1}</span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 truncate text-ink">
                      <span className="truncate">{f.zona.name}</span>
                      {f.zona.esReferencia ? <Crosshair className="size-3.5 shrink-0 text-ink-muted" aria-label="Punto de partida" /> : null}
                      <span className="tnum shrink-0 text-ink-muted">· {hayCifras ? f.carreras : '—'}</span>
                      {f.zona.kind === 'rural' ? <span className="shrink-0 text-micro text-ink-muted">vereda</span> : null}
                    </span>
                    {hayCifras ? (
                      <span className="mt-1 block h-1.5 rounded-full bg-surface-sunk">
                        <span className="block h-1.5 rounded-full bg-brand-strong" style={{ width: `${Math.max(2, Math.round((f.carreras / maximo) * 100))}%` }} />
                      </span>
                    ) : null}
                  </span>
                  <span className={cn('tnum text-right', f.sinTaxi > 0 ? 'font-semibold text-danger' : 'text-ink-muted')}>{hayCifras ? f.sinTaxi : '—'}</span>
                  <span className="tnum text-right text-ink-secondary">{f.taxis}</span>
                </button>
              </li>
            ))}
          </ul>
          {seleccionada && editable ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-sunk px-3 py-2.5">
              <p className="min-w-0 truncate text-base font-medium text-ink">{seleccionada.name}</p>
              <div className="flex flex-wrap gap-2 [&>button]:whitespace-nowrap">
                <Button size="sm" onClick={() => setMoviendo(seleccionada)}>
                  Mover o cambiar tamaño
                </Button>
                {seleccionada.esReferencia ? null : (
                  <Button size="sm" loading={marcando} onClick={() => void usarDePartida(seleccionada)} title="Las carreras que no se pueden ubicar se despachan desde el centro de esta zona">
                    Usar de punto de partida
                  </Button>
                )}
                <Button
                  size="sm"
                  variant={porQuitar === seleccionada.id ? 'danger' : 'secondary'}
                  loading={quitando}
                  onClick={() => void quitar(seleccionada)}
                  onBlur={() => setPorQuitar(null)}
                  title="Deja de dibujarse y de recibir carreras. Las que ya tuvo siguen en los reportes."
                >
                  {porQuitar === seleccionada.id ? 'Confirmar: quitar' : 'Quitar zona'}
                </Button>
              </div>
            </div>
          ) : (
            <p className="border-t border-line px-3 py-2 text-caption text-ink-muted">
              {editable ? 'Toque una zona para resaltarla en el mapa, moverla o usarla de punto de partida.' : 'Toque una zona para resaltarla en el mapa.'}
              {verCifras ? (tablero.isError && !tablero.data ? ' No se pudieron cargar las cifras: revise la conexión.' : '') : ' Para ver las cifras hace falta «Ver reportes».'}
            </p>
          )}
        </div>
      </div>

      <FormularioMoverZona zona={moviendo ?? zones[0]!} open={moviendo !== null} onClose={() => setMoviendo(null)} />
    </div>
  );
}
