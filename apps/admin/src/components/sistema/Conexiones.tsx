import { useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { AlertTriangle, Check, MapPinned, MessageCircle, Minus, RefreshCw, Smartphone, Workflow } from 'lucide-react';
import { WAHA_STATUS_LABEL, formatRelative, type ServiceCheck } from '@tax/shared';
import { Button, Card, EmptyState, Sheet, Skeleton, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { actions, useLive } from '../../live/store';
import { DetalleDeGoogle, ESTADO_DE_GOOGLE, useGeocodificador } from '../Geocodificador';

/**
 * Conexiones (29/11/2026): lo que el sistema necesita de fuera para trabajar.
 *
 * Cuatro tarjetas, una por cosa: las líneas de WhatsApp, Google (que ubica
 * las direcciones escritas), n8n (que crea las carreras del asistente) y la
 * app de los conductores. Cada una dice en una frase si funciona y qué pasa
 * si no.
 *
 * Aquí no se cambia ninguna clave: las claves viven en el servidor.
 */

type Estado = 'ok' | 'aviso' | 'fallo' | 'apagado';

interface AppDeConductores {
  versionCode: number | null;
  versionName: string | null;
  minVersionCode: number | null;
  conEnlace: boolean;
  dispositivos: number;
  vistosEnLaSemana: number;
  conductores: number;
  alDia: number;
  atrasados: number;
  sinDato: number;
}

interface Respuesta {
  checkedAt: string;
  whatsapp: ServiceCheck;
  n8n: ServiceCheck;
  clave: ServiceCheck;
  app: AppDeConductores;
}

/** Negro = funciona; dorado = hay que mirarlo; rojo = no funciona; gris = apagado. */
const SELLO: Record<Estado, { texto: string; clase: string; icono: ReactNode }> = {
  ok: { texto: 'Funciona', clase: 'bg-ink text-on-ink', icono: <Check className="size-3.5" /> },
  aviso: { texto: 'Para revisar', clase: 'bg-[var(--brand-tint)] text-ink border border-[var(--brand-strong)]', icono: <AlertTriangle className="size-3.5" /> },
  fallo: { texto: 'No funciona', clase: 'bg-[var(--danger-fill)] text-white', icono: <AlertTriangle className="size-3.5" /> },
  apagado: { texto: 'Apagado', clase: 'bg-surface-sunk text-ink-muted border border-line-strong', icono: <Minus className="size-3.5" /> },
};

function Tarjeta({
  icono,
  titulo,
  paraQue,
  estado,
  sello,
  accion,
  children,
}: {
  icono: ReactNode;
  titulo: string;
  paraQue: string;
  estado: Estado;
  /** Otro texto para el sello, cuando «Funciona» no dice lo que hay. */
  sello?: string;
  accion?: ReactNode;
  children: ReactNode;
}) {
  const s = SELLO[estado];
  return (
    <Card className={cn('flex flex-col gap-3', estado === 'fallo' && 'shadow-[inset_4px_0_0_var(--danger-fill)]')}>
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface-sunk text-ink">{icono}</span>
        <div className="min-w-0 flex-1">
          <p className="text-lg font-semibold text-ink">{titulo}</p>
          <p className="text-caption text-ink-muted">{paraQue}</p>
        </div>
        <span className={cn('flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-caption font-semibold', s.clase)}>
          {s.icono}
          {sello ?? s.texto}
        </span>
      </div>
      <div className="flex-1 space-y-2 text-base text-ink-secondary">{children}</div>
      {accion ? <div className="flex flex-wrap gap-2">{accion}</div> : null}
    </Card>
  );
}

export function Conexiones() {
  const toast = useToast();
  const lineas = useLive((s) => s.wahaSessions);
  const google = useGeocodificador();
  const [verGoogle, setVerGoogle] = useState(false);
  const [revisando, setRevisando] = useState(false);
  const conexiones = useQuery({
    queryKey: ['conexiones'],
    queryFn: () => api.get<Respuesta>('/v1/admin/system/conexiones'),
    refetchInterval: 60_000,
    retry: false,
  });

  if (conexiones.isError && !conexiones.data) {
    return (
      <Card>
        <EmptyState
          icon={<AlertTriangle className="size-4" />}
          tone="critical"
          title="No se pudieron revisar las conexiones"
          description={conexiones.error instanceof ApiError ? conexiones.error.message : 'Revise la conexión y vuelva a intentarlo.'}
          action={
            <Button size="sm" onClick={() => void conexiones.refetch()}>
              Reintentar
            </Button>
          }
        />
      </Card>
    );
  }
  const c = conexiones.data;
  if (!c) {
    return (
      <div className="grid gap-3 lg:grid-cols-2">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-44" />
        ))}
      </div>
    );
  }

  const revisar = async () => {
    setRevisando(true);
    try {
      const r = await actions.revisarLineas();
      await conexiones.refetch();
      toast.push(
        r.ok
          ? { tone: 'positive', title: `${r.conectadas} de ${r.lineas} líneas conectadas` }
          : { tone: 'critical', title: 'El servicio de WhatsApp no respondió', description: r.error ?? undefined },
      );
    } catch (causa) {
      toast.push({ tone: 'critical', title: 'No se pudo revisar', description: causa instanceof ApiError ? causa.message : undefined });
    } finally {
      setRevisando(false);
    }
  };

  const caidas = lineas.filter((l) => !l.connected).length;
  const g = google.data;
  const estadoGoogle: Estado = !g ? 'apagado' : g.estado === 'ok' ? 'ok' : g.estado === 'sin_clave' ? 'apagado' : g.estado === 'sin_verificar' ? 'aviso' : 'fallo';
  // n8n depende de dos cosas: que los avisos salgan y que tenga con qué crear carreras.
  const orden: Estado[] = ['ok', 'apagado', 'aviso', 'fallo'];
  const estadoN8n = orden[Math.max(orden.indexOf(c.n8n.state), orden.indexOf(c.clave.state))]!;
  const app = c.app;
  const estadoApp: Estado = !app.versionCode ? 'apagado' : app.atrasados > 0 ? 'aviso' : 'ok';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base text-ink-secondary">
          Lo que el sistema necesita de fuera para trabajar. Las claves no se ven ni se cambian aquí: están en el servidor.
        </p>
        <p className="text-caption text-ink-muted">Revisado {formatRelative(c.checkedAt)}</p>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Tarjeta
          icono={<MessageCircle className="size-5" />}
          titulo="WhatsApp"
          paraQue="Por donde los clientes piden carrera al asistente."
          estado={c.whatsapp.state}
          sello={c.whatsapp.state === 'ok' ? `${lineas.length} ${lineas.length === 1 ? 'línea conectada' : 'líneas conectadas'}` : caidas > 0 ? `${caidas} ${caidas === 1 ? 'línea caída' : 'líneas caídas'}` : undefined}
          accion={
            <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={revisando} onClick={() => void revisar()}>
              Revisar ahora
            </Button>
          }
        >
          {lineas.length === 0 ? (
            <p>{c.whatsapp.detail}.</p>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {lineas.map((l) => (
                <li key={l.id} className="flex items-center gap-3 px-3 py-2">
                  <span className={cn('size-2.5 shrink-0 rounded-full', l.connected ? 'bg-ink' : 'bg-[var(--danger-fill)]')} />
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{l.label}</span>
                  <span className="tnum text-caption text-ink-muted">{l.phone ?? 'sin número'}</span>
                  <span className={cn('text-caption font-semibold', l.connected ? 'text-ink' : 'text-danger')}>{WAHA_STATUS_LABEL[l.status]}</span>
                </li>
              ))}
            </ul>
          )}
          {c.whatsapp.state === 'fallo' || caidas > 0 ? (
            <p className="font-medium text-danger">Mientras una línea esté caída, los mensajes que lleguen a ese número no se atienden.</p>
          ) : null}
        </Tarjeta>

        <Tarjeta
          icono={<MapPinned className="size-5" />}
          titulo="Google"
          paraQue="Ubica en el mapa las direcciones que se escriben."
          estado={estadoGoogle}
          accion={
            g ? (
              <Button size="sm" onClick={() => setVerGoogle(true)}>
                Ver el uso y probar
              </Button>
            ) : undefined
          }
        >
          {g ? (
            <>
              <p>{ESTADO_DE_GOOGLE[g.estado].texto}</p>
              <dl className="grid grid-cols-3 gap-2 rounded-md bg-surface-sunk p-3">
                <Cifra titulo="Consultas hoy" valor={g.hoy.consultasAGoogle} />
                <Cifra titulo="En el mes" valor={g.mes.consultasAGoogle} />
                <Cifra titulo="Respondió" texto={g.respondioEn ? formatRelative(g.respondioEn) : '—'} />
              </dl>
            </>
          ) : (
            <p>
              {google.isError ? (
                <>
                  No se pudo consultar.{' '}
                  <button type="button" className="underline underline-offset-2" onClick={() => void google.refetch()}>
                    Reintentar
                  </button>
                </>
              ) : (
                'Consultando…'
              )}
            </p>
          )}
        </Tarjeta>

        <Tarjeta
          icono={<Workflow className="size-5" />}
          titulo="Asistente de WhatsApp"
          paraQue="Lee los mensajes, crea las carreras y le avisa al cliente."
          estado={estadoN8n}
        >
          <Renglon titulo="Avisos al cliente" check={c.n8n} />
          <Renglon titulo="Clave con la que crea carreras" check={c.clave} />
          {estadoN8n === 'fallo' ? (
            <p className="font-medium text-danger">Sin esto, las carreras de WhatsApp no entran o el cliente no recibe la placa del taxi.</p>
          ) : null}
        </Tarjeta>

        <Tarjeta
          icono={<Smartphone className="size-5" />}
          titulo="App de los conductores"
          paraQue="La aplicación de Android y la del iPhone, que se abre en el navegador."
          estado={estadoApp}
          sello={app.versionCode ? `Versión ${app.versionName ?? app.versionCode}` : 'Sin versión publicada'}
        >
          {app.versionCode ? (
            <p>
              Publicada la <strong className="text-ink">{app.versionName ?? app.versionCode}</strong> (número {app.versionCode})
              {app.minVersionCode ? `; por debajo del número ${app.minVersionCode} no deja abrir turno.` : '; ninguna versión está obligada todavía.'}
            </p>
          ) : (
            <p>El servidor no tiene una versión publicada: la app no avisa de actualizaciones. Se configura en el servidor.</p>
          )}
          <dl className="grid grid-cols-3 gap-2 rounded-md bg-surface-sunk p-3">
            <Cifra titulo="Celulares con sesión" valor={app.dispositivos} />
            <Cifra titulo="Usados esta semana" valor={app.vistosEnLaSemana} />
            <Cifra titulo="Conductores" valor={app.conductores} />
          </dl>
          {app.versionCode ? (
            <p className="text-caption">
              {app.alDia} con la versión publicada
              {app.atrasados > 0 ? <strong className="text-ink"> · {app.atrasados} con una anterior</strong> : ' · 0 con una anterior'} · {app.sinDato} sin
              dato (iPhone, o una app que todavía no informa su versión).
            </p>
          ) : null}
        </Tarjeta>
      </div>

      <AvisosQueNoSalieron />

      <Sheet open={verGoogle} onClose={() => setVerGoogle(false)} title="Ubicación de direcciones" subtitle="Google">
        {g ? <DetalleDeGoogle estado={g} /> : null}
      </Sheet>
    </div>
  );
}

function Cifra({ titulo, valor, texto }: { titulo: string; valor?: number; texto?: string }) {
  return (
    <div>
      <dt className="text-micro uppercase tracking-[0.05em] text-ink-muted">{titulo}</dt>
      <dd className="text-lg font-semibold tnum text-ink">{texto ?? (valor ?? 0).toLocaleString('es-CO')}</dd>
    </div>
  );
}

function Renglon({ titulo, check }: { titulo: string; check: ServiceCheck }) {
  const color = check.state === 'ok' ? 'bg-ink' : check.state === 'fallo' ? 'bg-[var(--danger-fill)]' : check.state === 'aviso' ? 'bg-[var(--brand-strong)]' : 'bg-line-strong';
  return (
    <div className="flex items-start gap-2.5">
      <span className={cn('mt-1.5 size-2.5 shrink-0 rounded-full', color)} />
      <p className="min-w-0">
        <span className="font-medium text-ink">{titulo}:</span> {check.detail}
      </p>
    </div>
  );
}

interface AvisoFallido {
  eventId: string;
  tipo: string;
  rideId: string | null;
  rideCode: string | null;
  creado: string;
  intentos: number;
  estado: 'reintentando' | 'reenviable' | 'ya_no_sirve';
  quePaso: string;
}

/** Qué le iba a decir al cliente, en palabras de la oficina. */
const AVISO: Record<string, string> = {
  'ride.created': 'Pedido recibido',
  'ride.assigned': 'Taxi en camino',
  'ride.reassigned': 'Cambio de taxi',
  'ride.eta_updated': 'Tiempo de llegada',
  'ride.driver_arrived': 'El taxi llegó',
  'ride.started': 'Viaje iniciado',
  'ride.completed': 'Viaje terminado',
  'ride.cancelled': 'Carrera cancelada',
  'ride.no_driver': 'No hay taxi',
};

const horaCorta = (iso: string) =>
  new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' });

/**
 * Avisos al cliente que no salieron (03/12/2026): hasta ahora solo se veía un
 * número. Las últimas 24 horas; se reenvía solo lo que todavía le sirve al
 * cliente. Sin nombre ni celular: se llega a él desde la carrera.
 */
function AvisosQueNoSalieron() {
  const toast = useToast();
  const qc = useQueryClient();
  const fallidos = useQuery({
    queryKey: ['avisos-fallidos'],
    queryFn: () => api.get<AvisoFallido[]>('/v1/admin/outbox/fallidos'),
    refetchInterval: 60_000,
    retry: false,
  });
  const reenviar = useMutation({
    mutationFn: (eventId: string) => api.post(`/v1/admin/outbox/${eventId}/retry`),
    onSuccess: async () => {
      toast.push({ tone: 'positive', title: 'Aviso reenviado', description: 'Si el asistente responde, le llega al cliente en segundos.' });
      await qc.invalidateQueries({ queryKey: ['avisos-fallidos'] });
    },
    onError: (causa: unknown) =>
      toast.push({ tone: 'critical', title: 'No se pudo reenviar', description: causa instanceof ApiError ? causa.message : undefined }),
  });

  const lista = fallidos.data ?? [];
  const sinEnviar = lista.filter((a) => a.estado !== 'ya_no_sirve').length;

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-lg font-semibold text-ink">Avisos al cliente que no salieron</p>
          <p className="text-caption text-ink-muted">Últimas 24 horas. Lo que todavía le sirve al cliente se puede reenviar.</p>
        </div>
        {fallidos.isError && !fallidos.data ? (
          <span className="text-caption font-semibold text-danger">No se pudo consultar</span>
        ) : sinEnviar > 0 ? (
          <span className="text-caption font-semibold text-danger">{sinEnviar === 1 ? '1 todavía le sirve al cliente' : `${sinEnviar} todavía le sirven al cliente`}</span>
        ) : null}
      </div>

      {fallidos.isLoading ? (
        <Skeleton className="h-16" />
      ) : fallidos.isError && !fallidos.data ? (
        <p className="text-base text-ink-secondary">
          {fallidos.error instanceof ApiError ? fallidos.error.message : 'Revise la conexión y vuelva a intentarlo.'}
        </p>
      ) : lista.length === 0 ? (
        <p className="flex items-center gap-2 text-base font-medium text-ink">
          <Check className="size-4" /> Todos los avisos salieron.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-base">
            <thead>
              <tr className="border-b border-line text-micro uppercase tracking-[0.06em] text-ink-muted">
                <th className="py-2 pr-3 font-medium">Hora</th>
                <th className="px-3 py-2 font-medium">Carrera</th>
                <th className="px-3 py-2 font-medium">Aviso</th>
                <th className="px-3 py-2 font-medium">Qué pasó</th>
                <th className="py-2 pl-3" />
              </tr>
            </thead>
            <tbody>
              {lista.map((a) => {
                const gris = a.estado === 'ya_no_sirve';
                return (
                  <tr key={a.eventId} className={cn('border-b border-line last:border-b-0', gris && 'text-ink-muted')}>
                    <td className="py-2 pr-3 tnum">{horaCorta(a.creado)}</td>
                    <td className="px-3 py-2">
                      {a.rideId && a.rideCode ? (
                        <Link to={`/carreras/${a.rideId}`} className="font-medium underline underline-offset-2">
                          {a.rideCode}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-3 py-2">{AVISO[a.tipo] ?? a.tipo}</td>
                    <td className="px-3 py-2">{a.quePaso}</td>
                    <td className="py-2 pl-3 text-right">
                      {a.estado === 'reenviable' ? (
                        <Button
                          size="sm"
                          icon={<RefreshCw className="size-3.5" />}
                          loading={reenviar.isPending && reenviar.variables === a.eventId}
                          onClick={() => reenviar.mutate(a.eventId)}
                        >
                          Reenviar
                        </Button>
                      ) : (
                        <span className="text-caption">{a.estado === 'reintentando' ? 'Reintentando' : '—'}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
