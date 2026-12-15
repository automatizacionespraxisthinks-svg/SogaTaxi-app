import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ListOrdered } from 'lucide-react';
import { MOTIVO_DE_SALIDA_LABEL, ZONA_HORARIA_LOCAL, type ColaDetalle, type ColaResumen, type ColasDelPanel, type PuestoDeCola } from '@tax/shared';
import { Button, Card, EmptyState, Modal, Skeleton, StatusPill, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { usePuede } from '../../api/queries';

/**
 * Colas (etapa 2, 11/12/2026): quién está enturnado en cada barrio.
 *
 * A la izquierda, los barrios con su cola y los servicios de hoy; a la
 * derecha, la cola del barrio elegido puesto por puesto y lo que pasó hoy
 * en ella. La oficina no mueve puestos: solo puede sacar a alguien, sin
 * sanción, y queda anotado quién lo hizo.
 */

const COLAS = ['admin', 'colas'] as const;

export function useColas() {
  return useQuery({ queryKey: COLAS, queryFn: () => api.get<ColasDelPanel>('/v1/admin/colas'), refetchInterval: 5_000 });
}

const hora = (iso: string) => new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: ZONA_HORARIA_LOCAL }).format(new Date(iso));

/** «4 min», «1 h 12 min». */
function hace(iso: string, ahora: number): string {
  const min = Math.max(0, Math.floor((ahora - new Date(iso).getTime()) / 60_000));
  if (min < 1) return 'recién';
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

const ESTADO: Record<PuestoDeCola['estado'], { texto: string; tono: 'positive' | 'info' | 'warning' }> = {
  esperando: { texto: 'Esperando', tono: 'positive' },
  con_oferta: { texto: 'Le está sonando', tono: 'info' },
  fuera: { texto: 'Fuera del barrio', tono: 'warning' },
  sin_senal: { texto: 'Sin señal', tono: 'warning' },
};

function Total({ numero, texto }: { numero: number; texto: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-4 py-3 shadow-sm">
      <p className="tnum text-2xl font-bold text-ink">{numero}</p>
      <p className="text-base text-ink-muted">{texto}</p>
    </div>
  );
}

export function Colas() {
  const colas = useColas();
  const puede = usePuede();
  const [elegida, setElegida] = useState<string | null>(null);
  const [todas, setTodas] = useState(false);

  /*
   * La primera queda elegida al abrir (15/12/2026): si no, cada vez que otra
   * cola pasaba a ser la más larga el detalle saltaba a ella, aun con
   * «Sacar» abierto.
   */
  const primera = [...(colas.data?.colas ?? [])]
    .filter((c) => c.enCola > 0 || c.serviciosHoy > 0)
    .sort((a, b) => b.enCola - a.enCola || b.serviciosHoy - a.serviciosHoy)[0]?.id;
  useEffect(() => {
    if (elegida === null && primera) setElegida(primera);
  }, [elegida, primera]);

  if (colas.isError && !colas.data) {
    return (
      <Card>
        <EmptyState
          icon={<ListOrdered className="size-4" />}
          title="No se pudieron leer las colas"
          description="Revise la conexión. Los turnos siguen funcionando: esto es solo la vista."
          action={<Button size="sm" onClick={() => void colas.refetch()}>Intentar de nuevo</Button>}
        />
      </Card>
    );
  }
  if (!colas.data) {
    return (
      <div className="space-y-3" aria-busy="true">
        <Skeleton className="h-20" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const datos = colas.data;
  if (!datos.activos) {
    return (
      <Card>
        <EmptyState
          icon={<ListOrdered className="size-4" />}
          title="Los turnos están apagados"
          description="Las carreras van de «al lado» a la cercanía, sin llamar a los turnos del barrio. Se prenden en la pestaña Despacho."
        />
      </Card>
    );
  }

  const conMovimiento = datos.colas.filter((c) => c.enCola > 0 || c.serviciosHoy > 0).sort((a, b) => b.enCola - a.enCola || b.serviciosHoy - a.serviciosHoy);
  const lista = todas ? [...conMovimiento, ...datos.colas.filter((c) => c.enCola === 0 && c.serviciosHoy === 0)] : conMovimiento;
  const abierta = lista.find((c) => c.id === elegida) ?? datos.colas.find((c) => c.id === elegida) ?? conMovimiento[0] ?? null;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Total numero={datos.enturnados} texto="enturnados ahora" />
        <Total numero={datos.libresSinEnturnarse} texto="libres sin enturnarse" />
        <Total numero={datos.suspendidos.length} texto="suspendidos por no aceptar" />
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Card flush className="overflow-hidden self-start">
          <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_4.5rem] sm:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] items-end gap-2 border-b border-line bg-surface-sunk px-4 py-2 text-caption font-semibold leading-tight text-ink-muted">
            <span>Barrio</span>
            <span className="text-right">En cola</span>
            <span className="text-right">Servicios hoy</span>
          </div>
          {lista.length === 0 ? (
            <p className="px-4 py-6 text-center text-base text-ink-muted">Todavía nadie se ha enturnado hoy.</p>
          ) : (
            <ul className="max-h-[32rem] overflow-y-auto">
              {lista.map((c) => (
                <FilaDeCola key={c.id} cola={c} abierta={abierta?.id === c.id} onAbrir={() => setElegida(c.id)} />
              ))}
            </ul>
          )}
          <button type="button" onClick={() => setTodas((v) => !v)} className="w-full border-t border-line px-4 py-2.5 text-left text-base text-ink-secondary hover:bg-surface-sunk">
            {todas ? 'Ver solo las que tienen movimiento' : `Ver las ${datos.colas.length} colas`}
          </button>
        </Card>

        <div className="min-w-0 space-y-3">
          {abierta ? (
            <Detalle key={abierta.id} colaId={abierta.id} nombre={abierta.nombre} puedeSacar={puede('carreras.despachar')} />
          ) : (
            <Card>
              <EmptyState icon={<ListOrdered className="size-4" />} title="Sin colas todavía" description="Cuando un conductor se enturne en su barrio, la cola aparece aquí." />
            </Card>
          )}

          <Card flush className="overflow-hidden">
            <h3 className="border-b border-line px-4 py-2.5 text-lg font-semibold text-ink">Suspendidos ahora</h3>
            {datos.suspendidos.length === 0 ? (
              <p className="px-4 py-4 text-base text-ink-muted">Nadie está en pausa por no aceptar su turno.</p>
            ) : (
              <ul>
                {datos.suspendidos.map((s) => (
                  <li key={s.driverId} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-2.5 last:border-0">
                    <span className="tnum w-12 shrink-0 text-lg font-bold text-ink">{s.movil ?? s.codigo}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-base text-ink">{s.conductor}</span>
                      <span className="block truncate text-base text-ink-muted">{s.motivo.replace(/^Automática:\s*/i, '').replace(/^./, (l) => l.toUpperCase())}</span>
                    </span>
                    <span className="text-base text-ink-secondary">Vuelve a las {hora(s.hasta)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function FilaDeCola({ cola, abierta, onAbrir }: { cola: ColaResumen; abierta: boolean; onAbrir: () => void }) {
  return (
    <li className="border-b border-line last:border-0">
      <button
        type="button"
        onClick={onAbrir}
        aria-current={abierta}
        className={cn(
          'grid w-full grid-cols-[minmax(0,1fr)_3.5rem_4.5rem] sm:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] items-center gap-2 px-4 py-2.5 text-left',
          abierta ? 'bg-accent-soft' : 'hover:bg-surface-sunk',
        )}
      >
        <span className="min-w-0">
          <span className={cn('block break-words text-base text-ink', abierta && 'font-semibold')}>{cola.nombre}</span>
          {cola.tipo !== 'barrio' ? <span className="block text-caption text-ink-muted">{cola.tipo === 'paradero' ? 'Paradero' : 'Pueblo'}</span> : null}
        </span>
        <span className={cn('tnum text-right text-lg', cola.enCola > 0 ? 'font-bold text-ink' : 'text-ink-muted')}>{cola.enCola}</span>
        <span className="tnum text-right text-base text-ink-secondary">{cola.serviciosHoy}</span>
      </button>
    </li>
  );
}

function Detalle({ colaId, nombre, puedeSacar }: { colaId: string; nombre: string; puedeSacar: boolean }) {
  const cliente = useQueryClient();
  const { push } = useToast();
  const detalle = useQuery({
    queryKey: [...COLAS, colaId],
    queryFn: () => api.get<ColaDetalle>(`/v1/admin/colas/${encodeURIComponent(colaId)}`),
    refetchInterval: 5_000,
  });
  const [aSacar, setASacar] = useState<PuestoDeCola | null>(null);
  const [sacando, setSacando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // El «esperando» de cada puesto avanza solo.
  const [ahora, setAhora] = useState(() => Date.now());
  useEffect(() => {
    const reloj = setInterval(() => setAhora(Date.now()), 20_000);
    return () => clearInterval(reloj);
  }, []);

  const sacar = async () => {
    if (!aSacar) return;
    setSacando(true);
    setError(null);
    try {
      const datos = await api.post<ColaDetalle>(`/v1/admin/colas/conductores/${aSacar.driverId}/sacar`, {});
      cliente.setQueryData([...COLAS, colaId], datos);
      void cliente.invalidateQueries({ queryKey: COLAS });
      push({ tone: 'positive', title: `Móvil ${aSacar.movil ?? aSacar.codigo} fuera de la cola`, description: 'Sin sanción. Puede volver a enturnarse cuando quiera.' });
      setASacar(null);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo sacar.');
    } finally {
      setSacando(false);
    }
  };

  const puestos = detalle.data?.puestos ?? [];
  const hoy = detalle.data?.hoy ?? [];

  return (
    <>
      <Card flush className="overflow-hidden">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-2.5">
          <h3 className="text-lg font-semibold text-ink">Cola de {nombre}</h3>
          <p className="text-base text-ink-muted">
            {puestos.length} en cola · {detalle.data?.serviciosHoy ?? 0} servicios hoy
          </p>
        </div>
        {detalle.isError && !detalle.data ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 text-base text-ink-muted">
            No se pudo leer esta cola.
            <Button size="sm" loading={detalle.isFetching} onClick={() => void detalle.refetch()}>
              Intentar de nuevo
            </Button>
          </div>
        ) : !detalle.data ? (
          <div className="space-y-2 p-4" aria-busy="true">
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
          </div>
        ) : puestos.length === 0 ? (
          <p className="px-4 py-5 text-base text-ink-muted">No hay nadie enturnado aquí en este momento.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-left text-base">
              <thead className="bg-surface-sunk text-caption text-ink-muted">
                <tr>
                  <th className="px-4 py-2 font-semibold">Puesto</th>
                  <th className="px-2 py-2 font-semibold">Móvil</th>
                  <th className="px-2 py-2 font-semibold">Conductor</th>
                  <th className="px-2 py-2 font-semibold">Esperando</th>
                  <th className="px-2 py-2 font-semibold">Estado</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {puestos.map((p) => (
                  <tr key={p.driverId} className="border-t border-line">
                    <td className="tnum px-4 py-2 text-lg font-bold text-ink">{p.puesto}</td>
                    <td className="tnum px-2 py-2 font-semibold text-ink">{p.movil ?? p.codigo}</td>
                    <td className="max-w-[14rem] truncate px-2 py-2 text-ink">{p.conductor}</td>
                    <td className="tnum px-2 py-2 text-ink-secondary">{hace(p.desde, ahora)}</td>
                    <td className="px-2 py-2">
                      <StatusPill tone={ESTADO[p.estado].tono}>{ESTADO[p.estado].texto}</StatusPill>
                      {p.conservaHasta ? <span className="ml-2 text-caption text-ink-muted">conserva el puesto hasta las {hora(p.conservaHasta)}</span> : null}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {puedeSacar ? (
                        <Button
                          size="sm"
                          disabled={p.estado === 'con_oferta'}
                          title={p.estado === 'con_oferta' ? 'Le está sonando una oferta: espere a que la responda' : undefined}
                          onClick={() => {
                            setError(null);
                            setASacar(p);
                          }}
                        >
                          Sacar
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card flush className="overflow-hidden">
        <h3 className="border-b border-line px-4 py-2.5 text-lg font-semibold text-ink">Hoy en {nombre}</h3>
        {hoy.length === 0 ? (
          <p className="px-4 py-4 text-base text-ink-muted">Sin movimientos desde las 5 a. m.</p>
        ) : (
          <ul className="max-h-72 overflow-y-auto">
            {hoy.map((e) => (
              <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 border-b border-line px-4 py-2 text-base last:border-0">
                <span className="tnum w-20 shrink-0 text-ink-muted">{hora(e.at)}</span>
                <span className="tnum w-12 shrink-0 font-semibold text-ink">{e.movil ?? e.codigo}</span>
                <span className="min-w-0 flex-1 text-ink-secondary">
                  {e.tipo === 'entro' ? 'Se enturnó' : e.tipo === 'recupero' ? 'Recuperó su puesto' : MOTIVO_DE_SALIDA_LABEL[e.tipo]}
                  {e.actor ? ` (${e.actor})` : ''}
                  {e.detalle && e.tipo !== 'recupero' ? <span className="text-ink-muted"> · {e.detalle}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal
        open={aSacar !== null}
        onClose={() => setASacar(null)}
        title={aSacar ? `Sacar al móvil ${aSacar.movil ?? aSacar.codigo} de la cola` : ''}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => setASacar(null)}>No sacar</Button>
            <Button variant="danger" disabled={sacando} onClick={() => void sacar()}>
              {sacando ? 'Sacando…' : 'Sí, sacar'}
            </Button>
          </div>
        }
      >
        <div className="space-y-2 text-base text-ink-secondary">
          <p>
            {aSacar?.conductor} pierde el puesto {aSacar?.puesto} en {nombre}. No tiene sanción: sigue disponible y puede enturnarse de nuevo, de último.
          </p>
          <p>Le llega un aviso al celular y queda anotado con su nombre.</p>
          {error ? <p className="font-semibold text-danger">{error}</p> : null}
        </div>
      </Modal>
    </>
  );
}
