import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Ban, Banknote, Camera, Car, CreditCard, ExternalLink, FlagTriangleRight, Lock, MapPin, MapPinOff, MessageSquare, RefreshCw } from 'lucide-react';
import type { Driver, MedioDePago, Ride, RideOffer, WaveLogEntry } from '@tax/shared';
import { MEDIOS_DE_PAGO, MEDIO_DE_PAGO_LABEL, SERVICIO_LABEL, conductorPuede, lanzamientoDeReserva, resumenDeExigencias } from '@tax/shared';
import {
  VEHICLE_TYPE_LABEL,
  ACTOR_LABEL,
  RIDE_STATUS_LABEL,
  RIDE_STATUS_TONE,
  formatDateTime,
  formatDistance,
  formatTime,
  haversineKm,
  maskPhone,
  ETAPA_DE_BUSQUEDA_LABEL,
  OLEADA_A_TODOS,
  QUIEN_CANCELA,
  enlaceDeMapaValido,
  cuandoPuedePedir,
  transitionsFrom,
} from '@tax/shared';
import {
  Banner,
  Button,
  Field,
  Input,
  Meta,
  SectionLabel,
  Select,
  StatusPill,
  TONE_CLASS,
  Tabs,
  cn,
  transition,
  useToast,
} from '@tax/ui';
import { actions, loadRideDetail, mantenerFicha, useLive } from '../live/store';
import { cuandoEs, elDiaALas } from '../api/reservas';
import { API_BASE, api } from '../api/client';
import { usePlazos, usePuede } from '../api/queries';
import { autorDeLaNota } from './NotaDelCliente';
import { RecorridoDeCarrera } from './Recorrido';

type DetailTab = 'resumen' | 'oleadas' | 'bitacora' | 'recorrido';

/**
 * Distancia con coma decimal.
 *
 * `toFixed` escribe «1.3», y justo encima de un «$ 7.600» donde el punto son
 * miles eso se lee por un momento como mil trescientos. En la misma tarjeta
 * no pueden convivir los dos usos del punto.
 */
function formatKm(km: number): string {
  return `${km.toLocaleString('es-CO', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
}

export function RideDetail({ ride }: { ride: Ride }) {
  const [tab, setTab] = useState<DetailTab>('resumen');
  const pestanas = useRef<HTMLDivElement>(null);

  // La pestaña de oleadas puede ser larga. Sin esto, al pasar a la bitácora
  // el panel se quedaba donde terminaban las oleadas y se veía en blanco.
  const cambiarPestana = (siguiente: DetailTab) => {
    setTab(siguiente);
    pestanas.current?.scrollIntoView({ block: 'nearest' });
  };
  const drivers = useLive((s) => s.drivers);
  // La pestaña «Recorrido» pide su permiso, como la API (03/12/2026).
  const puede = usePuede();
  const verRecorrido = Boolean(ride.driverId) && puede('recorridos.ver');

  /*
   * El listado trae la carrera sin historial ni ofertas: traerlos para
   * doscientas filas sería un desperdicio cuando solo se abre una. Se piden
   * al abrir el detalle, y el store los guarda en la misma carrera.
   */
  const [sinDetalle, setSinDetalle] = useState(false);
  const pedirDetalle = () => {
    setSinDetalle(false);
    void loadRideDetail(ride.id).catch(() => setSinDetalle(true));
  };
  useEffect(() => {
    // Mientras la ficha esté abierta, el listado no la saca del estado (03/12/2026).
    const soltar = mantenerFicha(ride.id);
    pedirDetalle();
    return soltar;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ride.id]);
  const driver = ride.driverId ? drivers.find((d) => d.id === ride.driverId) : undefined;

  return (
    <div className="space-y-5">
      <Header ride={ride} driver={driver} />

      {sinDetalle ? (
        <Banner
          tone="warning"
          action={
            <Button size="sm" onClick={pedirDetalle}>
              Reintentar
            </Button>
          }
        >
          No se pudo cargar todo el detalle: la búsqueda y la bitácora pueden verse vacías.
        </Banner>
      ) : null}

      <div ref={pestanas}>
        <Tabs
          value={tab === 'recorrido' && !verRecorrido ? 'resumen' : tab}
          onChange={cambiarPestana}
          options={[
            { value: 'resumen', label: 'Resumen' },
            { value: 'oleadas', label: 'Búsqueda', count: ride.waveLog?.length || ride.offers.length },
            { value: 'bitacora', label: 'Bitácora', count: ride.history.length },
            // Solo si alguien la tomó: sin conductor no hay recorrido que ver.
            ...(verRecorrido ? [{ value: 'recorrido' as const, label: 'Recorrido' }] : []),
          ]}
        />
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={tab}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={transition.fast}
        >
          {tab === 'resumen' || (tab === 'recorrido' && !verRecorrido) ? <Resumen ride={ride} driver={driver} /> : null}
          {tab === 'oleadas' ? <Oleadas ride={ride} /> : null}
          {tab === 'bitacora' ? <Bitacora ride={ride} /> : null}
          {tab === 'recorrido' && verRecorrido ? <RecorridoDeCarrera key={ride.id} ride={ride} driver={driver} /> : null}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function Header({ ride, driver }: { ride: Ride; driver?: Driver }) {
  // Solo mientras va a recogerlo: en una terminada decía dónde anda hoy ese taxi (15/12/2026).
  const distance =
    ride.status === 'ASSIGNED' && ride.pickup.point && driver?.position ? haversineKm(driver.position, ride.pickup.point) : undefined;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <StatusPill tone={RIDE_STATUS_TONE[ride.status]} size="md" live={ride.status === 'NOTIFIED'}>
        {RIDE_STATUS_LABEL[ride.status]}
      </StatusPill>
      <span className="rounded-full border border-line px-2 py-0.5 text-micro text-ink-muted">
        versión {ride.version}
      </span>
      {distance !== undefined ? (
        <span className="rounded-full border border-line px-2 py-0.5 text-micro text-ink-muted">
          conductor a {formatDistance(distance)}
        </span>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ resumen */

function Resumen({ ride, driver }: { ride: Ride; driver?: Driver }) {
  const zone = useLive((s) => s.zones.find((z) => z.id === ride.zoneId));
  // Casco urbano o vereda (03/12/2026).
  const donde = ride.ambito ? ` · ${ride.ambito === 'rural' ? 'vereda' : 'casco urbano'}` : '';

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4">
        <Meta label="Cliente">{ride.customerName}</Meta>
        <Meta label="Teléfono" mono>
          {/* El operador sí lo ve; el conductor solo tras aceptar (§8.1). */}
          {ride.customerPhone}
        </Meta>
        <Meta label="Línea">{ride.line}</Meta>
        <Meta label="Pasajeros">{ride.passengers}</Meta>
        <Meta label="Paga con">
          <span className={cn('inline-flex items-center gap-1.5', ride.pagoElectronico && 'font-medium text-brand-ink')}>
            {ride.pagoElectronico ? <CreditCard className="size-3.5" /> : <Banknote className="size-3.5" />}
            {MEDIO_DE_PAGO_LABEL[ride.medioPago ?? 'efectivo']}
          </span>
        </Meta>
        {ride.servicio ? (
          <Meta label="Servicio">
            <span className="font-medium text-brand-ink">{SERVICIO_LABEL[ride.servicio]}</span>
          </Meta>
        ) : null}
      </div>

      {ride.scheduledFor ? (
        <div className="rounded-md border border-line px-3 py-2.5">
          <p className="text-caption font-medium text-ink">
            {ride.status === 'SCHEDULED' ? 'Reserva' : 'Fue una reserva'} · para {cuandoEs(ride.scheduledFor).toLowerCase()}
          </p>
          <p className="mt-0.5 text-micro text-ink-muted">
            {ride.status === 'SCHEDULED'
              ? `Sale a buscar taxi sola ${elDiaALas(lanzamientoDeReserva(ride.scheduledFor, ride.scheduledLeadMinutes ?? 10))}, al más cercano. La hora se cambia en Carreras → Reservas.`
              : ride.reservadaEn
                ? `Se reservó ${elDiaALas(ride.reservadaEn)} y empezó a buscar taxi ${elDiaALas(ride.createdAt)}`
                : 'Se canceló antes de salir a buscar taxi.'}
          </p>
        </div>
      ) : null}

      {ride.status === 'CANCELLED' ? <QuienCancelo ride={ride} /> : null}

      <NotaDelClienteEnLaFicha ride={ride} />
      {ride.customerId ? <TelefonoDePrueba ride={ride} /> : null}
      {ride.clienteAppId ? <BloqueoEnLaAplicacion key={ride.clienteAppId} id={ride.clienteAppId} /> : null}

      <div className="rounded-md border border-line">
        <Route label="Recogida" text={ride.pickup.text} reference={ride.pickup.reference} />
        {ride.dropoff ? (
          <Route
            label="Destino"
            text={ride.dropoff.text}
            /* Un destino que puso el conductor al cerrar no es el que pidio
               el cliente: quien lee la ficha tiene que poder distinguirlos. */
            reference={
              ride.dropoffSource === 'conductor' ? 'Registrado donde terminó la carrera' : undefined
            }
            last
          />
        ) : null}
      </div>

      <OrigenDelPunto ride={ride} />

      {enlaceDeMapaValido(ride.pickupLink) ? (
        // El mismo enlace que abre el conductor con «Ir con Maps».
        <a
          href={enlaceDeMapaValido(ride.pickupLink)!}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-caption font-medium text-brand-ink hover:underline"
        >
          <ExternalLink className="size-3.5" />
          Ver la ubicación que envió el cliente
        </a>
      ) : null}

      {ride.notes ? (
        <div className="flex gap-2 rounded-md border border-line bg-surface-sunk p-2.5">
          <MessageSquare className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
          <p className="text-base text-ink-secondary">{ride.notes}</p>
        </div>
      ) : null}

      {ride.pickupPhotoAt ? <FotoDelLugar rideId={ride.id} version={ride.pickupPhotoAt} /> : null}

      {/* Sin precios: la empresa no los maneja desde el sistema. Lo que sí
          cuenta para la operación es cuánto se recorrió. */}
      <div>
        <SectionLabel>Recorrido</SectionLabel>
        <div className="mt-2 rounded-md border border-line bg-surface-sunk px-3 py-2.5">
          <p className="text-title font-semibold tnum text-ink">
            {ride.distanceKm !== undefined ? formatKm(ride.distanceKm) : '—'}
          </p>
          <p className="text-micro text-ink-muted">
            {ride.distanceKm !== undefined
              ? ride.dropoffSource === 'conductor'
                ? `Hasta donde el conductor la finalizó · zona ${zone?.name ?? '—'}${donde}`
                : `Hasta el destino que dijo el cliente · zona ${zone?.name ?? '—'}${donde}`
              : `Se mide al finalizar · zona ${zone?.name ?? '—'}${donde}`}
          </p>
        </div>
      </div>

      {driver ? (
        <div>
          <SectionLabel>Conductor asignado</SectionLabel>
          <div className="mt-2 flex items-center gap-3 rounded-md border border-line p-2.5">
            <div className="flex size-9 items-center justify-center rounded-md bg-surface-sunk">
              <Car className="size-4 text-ink-secondary" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-base font-medium text-ink">{driver.name}</p>
              <p className="text-micro text-ink-muted">
                Código {driver.code} · {driver.vehicle.plate}
                {driver.vehicle.type ? ` · ${VEHICLE_TYPE_LABEL[driver.vehicle.type]}` : ''}
              </p>
            </div>
            <span className="font-mono text-caption text-ink-muted">{maskPhone(driver.phone)}</span>
          </div>
        </div>
      ) : null}

      <RideActions ride={ride} />
    </div>
  );
}

/**
 * Quién canceló y por qué, arriba de todo. El nombre sale de la bitácora: el
 * último paso a «Cancelada».
 */
function QuienCancelo({ ride }: { ride: Ride }) {
  const paso = [...ride.history].reverse().find((h) => h.to === 'CANCELLED');
  const quien = ride.cancelledBy ?? paso?.actor;
  const nombre = paso && paso.actor !== 'system' ? paso.actorName : undefined;
  const delConductor = quien === 'driver';
  return (
    <Banner tone={delConductor ? 'critical' : 'neutral'} icon={<Ban className="size-4" />}>
      <span className="font-medium">
        {delConductor
          ? `La canceló el conductor${nombre ? ` ${nombre}` : ''}, antes de recoger al cliente.`
          : quien
            ? `Cancelada por: ${QUIEN_CANCELA[quien].toLowerCase()}${nombre ? ` (${nombre})` : ''}.`
            : 'Cancelada.'}
      </span>{' '}
      {ride.cancelReason ? `Motivo: ${ride.cancelReason}` : 'Sin motivo registrado.'}
    </Banner>
  );
}

/**
 * De dónde salió el punto del mapa. Sin esto, una carrera que no se pudo
 * ubicar se veía con su punto como cualquier otra, y la oficina no sabía que
 * ese punto era el de partida del pueblo y no el del cliente.
 */
/** Cómo se dice el nivel del punto junto a «Ubicada por la dirección escrita» (11/12/2026). */
const PUNTO_SEGUN_EL_NIVEL: Record<string, string> = {
  verificada: ' (punto verificado)',
  confiable: ' (punto confiable)',
  aproximada: ' (punto aproximado)',
};

function OrigenDelPunto({ ride }: { ride: Ride }) {
  if (!ride.pickupSource || ride.pickupSource === 'compartida') return null;
  if (ride.pickupSource === 'sin_ubicar') {
    return (
      <Banner tone="warning" icon={<MapPinOff className="size-4" />}>
        No se pudo ubicar la dirección, así que no sale en el mapa: se despachó desde el punto de
        partida del pueblo y el conductor llega leyendo la dirección. Pídale al cliente su ubicación
        por WhatsApp.
      </Banner>
    );
  }
  return (
    <p className="flex items-center gap-1.5 text-caption text-ink-muted">
      <MapPin className="size-3.5 shrink-0" />
      {ride.pickupSource === 'catalogo'
        ? 'Ubicada por un lugar del catálogo que nombró el cliente.'
        : `Ubicada por la dirección escrita${PUNTO_SEGUN_EL_NIVEL[ride.pickupNivel ?? ''] ?? ''}: el cliente no compartió ubicación.`}
    </p>
  );
}

function Route({
  label,
  text,
  reference,
  last,
}: {
  label: string;
  text: string;
  reference?: string;
  last?: boolean;
}) {
  return (
    <div className={cn('flex gap-2.5 p-2.5', !last && 'border-b border-line')}>
      <div className="flex flex-col items-center pt-1">
        <span className={cn('size-2 rounded-full', last ? 'bg-ink' : 'border-2 border-accent bg-surface')} />
        {!last ? <span className="mt-1 w-px flex-1 bg-line" /> : null}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-micro font-medium uppercase tracking-[0.06em] text-ink-muted">{label}</p>
        <p className="text-base text-ink">{text}</p>
        {reference ? <p className="text-caption text-ink-muted">{reference}</p> : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ acciones */

function RideActions({ ride }: { ride: Ride }) {
  const { push } = useToast();
  const drivers = useLive((s) => s.drivers);
  const [assigning, setAssigning] = useState(false);
  const [choice, setChoice] = useState('');
  const [cambiandoPago, setCambiandoPago] = useState(false);
  /*
   * Relanzar y asignar esperan la respuesta con el botón ocupado (03/12/2026):
   * antes se podían pulsar dos veces mientras la API contestaba, y el segundo
   * envío salía con error o relanzaba otra vez.
   */
  const [relanzando, setRelanzando] = useState(false);
  const [asignandoA, setAsignandoA] = useState(false);
  // Cancelar pide un segundo clic (29/11/2026): uno solo, sin querer, le
  // quitaba el taxi al cliente. La confirmación se deshace sola a los 4 s.
  const [confirmandoCancelar, setConfirmandoCancelar] = useState(false);
  const [cancelando, setCancelando] = useState(false);
  // Un doble clic no es una confirmación (15/12/2026): como en «Terminar», el
  // segundo toque cuenta pasado un momento.
  const pidioCancelar = useRef(0);
  useEffect(() => {
    if (!confirmandoCancelar) return;
    const t = window.setTimeout(() => setConfirmandoCancelar(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmandoCancelar]);
  const puede = usePuede();

  // Las mismas reglas que el despacho: ni suspendidos, ni quien no recibe
  // ese medio de pago o no presta ese servicio. La API también lo exige.
  const available = drivers.filter(
    (d) => d.status === 'AVAILABLE' && !d.suspendidoHasta && conductorPuede(d, ride),
  );
  // El que se eligió pudo ocuparse mientras tanto: entonces no hay nadie elegido.
  const elegido = available.some((d) => d.id === choice) ? choice : '';
  const exige = resumenDeExigencias(ride);
  const allowed = transitionsFrom(ride.status, 'operator');
  if (allowed.length === 0) return null;

  /**
   * Se puede cambiar mientras la carrera no tenga al conductor con el cliente
   * (03/12/2026; `MEDIO_DE_PAGO_CAMBIABLE` en la API). Qué pasa después
   * depende de cómo estaba: el aviso dice lo que hizo la API, que ya relanza
   * sola cuando hace falta.
   */
  const cambiarPago = (medioPago: MedioDePago) => {
    const antes = { status: ride.status, driverId: ride.driverId ?? null };
    const nombre = medioPago === 'efectivo' ? 'efectivo' : MEDIO_DE_PAGO_LABEL[medioPago];
    setCambiandoPago(true);
    void api
      .patch<{ status: Ride['status']; driverId: string | null }>(`/v1/admin/rides/${ride.id}/payment`, { medioPago })
      .then(async (despues) => {
        await loadRideDetail(ride.id).catch(() => undefined);
        push({ tone: 'info', title: `Ahora paga con ${nombre}`, description: queSigueTrasCambiarPago(antes, despues) });
      })
      .catch((error: unknown) =>
        push({
          tone: 'critical',
          title: 'No se pudo cambiar el medio de pago',
          description: error instanceof Error ? error.message : undefined,
        }),
      )
      .finally(() => setCambiandoPago(false));
  };

  // Lo que permite la máquina de estados, y de eso, lo que permite el rol.
  // Solo sin asignar (03/12/2026): la API relanza solo desde ahí, y con la
  // carrera asignada el botón salía y siempre fallaba.
  const canRelaunch = puede('carreras.despachar') && ride.status === 'UNASSIGNED' && allowed.some((t) => t.to === 'NOTIFIED');
  const canAssign = puede('carreras.despachar') && allowed.some((t) => t.to === 'ASSIGNED');
  const canCancel = puede('carreras.cancelar') && allowed.some((t) => t.to === 'CANCELLED');
  const canPago = puede('carreras.corregir') && PAGO_CAMBIABLE.includes(ride.status);
  // Terminar (14/12/2026): también con el taxi en camino o en el lugar. Es
  // distinto de cancelar: el servicio sí se hizo.
  const canFinalizar = puede('carreras.cancelar') && TERMINABLE.includes(ride.status);
  if (!canRelaunch && !canAssign && !canCancel && !canPago && !canFinalizar) return null;

  if (canFinalizar && ride.status === 'IN_PROGRESS') {
    return (
      <div className="space-y-3 border-t border-line pt-4">
        <SectionLabel>Acciones de la oficina</SectionLabel>
        <FinalizarPorLaOficina key={ride.id} ride={ride} />
      </div>
    );
  }

  return (
    <div className="space-y-3 border-t border-line pt-4">
      <SectionLabel>Acciones de la oficina</SectionLabel>

      <div className="flex flex-wrap gap-2">
        {canRelaunch ? (
          <Button
            icon={<RefreshCw className="size-3.5" />}
            loading={relanzando}
            onClick={() => {
              if (relanzando) return;
              setRelanzando(true);
              void actions
                .relaunch(ride.id)
                .then((resultado) =>
                  push(
                    resultado === 'ya-buscaba'
                      ? { tone: 'info', title: `${ride.code} ya está buscando taxi` }
                      : { tone: 'info', title: 'Despacho relanzado', description: `${ride.code} vuelve a buscar taxi desde el principio.` },
                  ),
                )
                .catch((error: unknown) =>
                  push({
                    tone: 'critical',
                    title: 'No se pudo relanzar',
                    description: error instanceof Error ? error.message : undefined,
                  }),
                )
                .finally(() => setRelanzando(false));
            }}
          >
            Relanzar despacho
          </Button>
        ) : null}

        {canPago ? (
          <label className="flex items-center gap-2 text-base text-ink-secondary">
            Cambiar pago a
            <Select
              aria-label="Cambiar el medio de pago"
              value=""
              disabled={cambiandoPago}
              onChange={(e) => {
                if (e.target.value) cambiarPago(e.target.value as MedioDePago);
              }}
              className="w-auto"
            >
              <option value="">Elegir…</option>
              {MEDIOS_DE_PAGO.filter((m) => m !== ride.medioPago).map((m) => (
                <option key={m} value={m}>
                  {MEDIO_DE_PAGO_LABEL[m]}
                </option>
              ))}
            </Select>
          </label>
        ) : null}

        {canAssign ? (
          <Button variant={assigning ? 'primary' : 'secondary'} onClick={() => setAssigning((v) => !v)}>
            Asignar manualmente
          </Button>
        ) : null}

        {canCancel ? (
          <Button
            variant="danger"
            icon={<Ban className="size-3.5" />}
            loading={cancelando}
            onClick={() => {
              if (cancelando) return;
              if (!confirmandoCancelar) {
                pidioCancelar.current = Date.now();
                setConfirmandoCancelar(true);
                return;
              }
              if (Date.now() - pidioCancelar.current < 600) return;
              setConfirmandoCancelar(false);
              setCancelando(true);
              void actions
                .cancel(ride.id, 'Cancelada por la oficina')
                .then(() =>
                  push({
                    tone: 'warning',
                    title: 'Carrera cancelada',
                    description: `${ride.code} quedó cancelada.`,
                  }),
                )
                .catch((error: unknown) =>
                  push({
                    tone: 'critical',
                    title: 'No se pudo cancelar',
                    description: error instanceof Error ? error.message : undefined,
                  }),
                )
                .finally(() => setCancelando(false));
            }}
          >
            {confirmandoCancelar ? '¿Cancelar la carrera? Toque otra vez' : 'Cancelar'}
          </Button>
        ) : null}
      </div>

      {/* `key`: al abrir otra carrera, el motivo y el «toque otra vez» no pasan a ella. */}
      {canFinalizar ? <FinalizarPorLaOficina key={ride.id} ride={ride} /> : null}

      <AnimatePresence initial={false}>
        {assigning ? (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={transition.base}
            className="overflow-hidden"
          >
            <div className="flex items-end gap-2 pt-1">
              <Field
                label={exige ? `Conductor disponible con ${exige}` : 'Conductor disponible'}
                className="flex-1"
                htmlFor="assign-driver"
              >
                <Select id="assign-driver" value={elegido} disabled={asignandoA} onChange={(e) => setChoice(e.target.value)}>
                  <option value="">Elija un conductor…</option>
                  {available.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.code} · {d.name} · {d.vehicle.plate}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                variant="primary"
                disabled={!elegido}
                loading={asignandoA}
                onClick={() => {
                  if (asignandoA || !elegido) return;
                  setAsignandoA(true);
                  void actions
                    .assign(ride.id, elegido)
                    .then(() => {
                      setAssigning(false);
                      setChoice('');
                      push({
                        tone: 'positive',
                        title: 'Conductor asignado',
                        description: `${ride.code} quedó asignada.`,
                      });
                    })
                    .catch((error: unknown) =>
                      push({
                        tone: 'critical',
                        title: 'No se pudo asignar',
                        description: error instanceof Error ? error.message : undefined,
                      }),
                    )
                    .finally(() => setAsignandoA(false));
                }}
              >
                Confirmar
              </Button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {ride.status === 'UNASSIGNED' && exige ? (
        <p className="text-caption text-ink-secondary">
          Se ofreció solo a conductores con {exige}.
          {ride.pagoElectronico ? ' Si el cliente puede pagar de otra forma, cámbiela y relance el despacho.' : ''}
        </p>
      ) : null}

      <p className="text-micro text-ink-muted">
        Solo aparecen las acciones que se pueden hacer con una carrera{' '}
        <span className="font-medium">{RIDE_STATUS_LABEL[ride.status].toLowerCase()}</span>.
      </p>
    </div>
  );
}

/** Con taxi: en camino, en el lugar o en curso. */
const TERMINABLE: Ride['status'][] = ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'];

const MOTIVOS_DE_FINALIZAR = [
  'El conductor no la pudo finalizar',
  'El conductor no marcó que llegó o que subió el pasajero',
  'Al conductor se le dañó o apagó el celular',
  'Otro',
] as const;

/**
 * «Terminar carrera»: la oficina cierra una carrera que el conductor no cerró
 * (03/12/2026; desde el 14/12 también en camino o en el lugar). El taxi
 * quedaba «en carrera» para siempre. Con motivo y segundo clic; queda en la
 * historia de la carrera y en la bitácora. Cancelar es otra cosa: no hubo
 * servicio.
 */
function FinalizarPorLaOficina({ ride }: { ride: Ride }) {
  const { push } = useToast();
  const [motivo, setMotivo] = useState('');
  const [otro, setOtro] = useState('');
  const [confirmando, setConfirmando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  // Un doble clic no es una confirmación: el segundo toque cuenta pasado un momento.
  const pidioConfirmar = useRef(0);
  // Lo que la operadora veía al primer toque: si cambia antes del segundo, el servidor no la termina.
  const visto = useRef<{ driverId: string | null; status: string }>({ driverId: null, status: '' });
  useEffect(() => {
    if (!confirmando) return;
    const t = window.setTimeout(() => setConfirmando(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmando]);

  const texto = motivo === 'Otro' ? otro.trim() : motivo;
  const listo = texto.length >= 3;

  return (
    <div className="space-y-2">
      <p className="text-base text-ink-secondary">
        <span className="font-medium text-ink">Terminar:</span> el servicio se hizo y el conductor no la cerró; cuenta
        como finalizada y el taxi queda libre.{' '}
        {ride.status === 'IN_PROGRESS' ? null : (
          <>
            <span className="font-medium text-ink">Cancelar:</span> no hubo servicio.
          </>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Por qué la termina la oficina"
          value={motivo}
          onChange={(e) => {
            setMotivo(e.target.value);
            setConfirmando(false);
          }}
          className="w-auto"
        >
          <option value="">¿Por qué la termina la oficina?</option>
          {MOTIVOS_DE_FINALIZAR.filter((m) => ride.status !== 'IN_PROGRESS' || !m.startsWith('El conductor no marcó')).map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
        {motivo === 'Otro' ? (
          <Input
            aria-label="Escriba el motivo"
            placeholder="Escriba el motivo"
            value={otro}
            maxLength={300}
            onChange={(e) => setOtro(e.target.value)}
            className="w-64"
          />
        ) : null}
        <Button
          variant="success-solid"
          icon={<FlagTriangleRight className="size-3.5" />}
          loading={enviando}
          onClick={() => {
            if (enviando) return;
            if (!listo) {
              push({ tone: 'warning', title: 'Elija o escriba por qué la termina' });
              return;
            }
            if (!confirmando) {
              pidioConfirmar.current = Date.now();
              visto.current = { driverId: ride.driverId ?? null, status: ride.status };
              setConfirmando(true);
              return;
            }
            if (Date.now() - pidioConfirmar.current < 600) return;
            setConfirmando(false);
            setEnviando(true);
            void api
              .post(`/v1/admin/rides/${ride.id}/finalizar`, { motivo: texto, driverId: visto.current.driverId, estado: visto.current.status })
              // Si solo falla la relectura, la carrera sí quedó finalizada.
              .then(() => loadRideDetail(ride.id).catch(() => undefined))
              .then(() =>
                push({
                  tone: 'positive',
                  title: `${ride.code} terminada`,
                  description: 'El taxi vuelve a estar disponible. Quedó anotado en la bitácora.',
                }),
              )
              .catch((error: unknown) =>
                push({
                  tone: 'critical',
                  title: 'No se pudo terminar',
                  description: error instanceof Error ? error.message : undefined,
                }),
              )
              .finally(() => setEnviando(false));
          }}
        >
          {confirmando ? `¿Terminar ${ride.code}? Toque otra vez` : 'Terminar carrera'}
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ oleadas */

const RESPUESTA: Record<RideOffer['response'], { label: string; tone: 'positive' | 'warning' | 'critical' | 'neutral' }> = {
  accepted: { label: 'Aceptó', tone: 'positive' },
  pending: { label: 'Pendiente', tone: 'warning' },
  rejected: { label: 'Rechazó', tone: 'critical' },
  expired: { label: 'No contestó', tone: 'neutral' },
  revoked: { label: 'Revocada', tone: 'neutral' },
};

/**
 * El reloj de la pestaña. Solo late mientras hay una oleada en curso: con la
 * carrera ya asignada o sin asignar no hay nada que contar, y un intervalo
 * corriendo para nada en cada ficha abierta es trabajo regalado.
 */
function useAhora(activo: boolean): number {
  const [ahora, setAhora] = useState(() => Date.now());
  useEffect(() => {
    if (!activo) return;
    setAhora(Date.now());
    const id = window.setInterval(() => setAhora(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [activo]);
  return ahora;
}

/**
 * Parte el registro en lanzamientos: el primero, y uno por cada «Relanzar».
 *
 * Las entradas nuevas dicen a qué intento pertenecen. Las de antes no, y ahí
 * cada oleada 1 marca el comienzo de uno: el despacho siempre arranca por la
 * oleada 1, así que es la misma regla dicha de otra forma. Se agrupa por
 * secuencia y no por número para que un registro viejo seguido de uno nuevo
 * no mezcle dos lanzamientos distintos que compartan número.
 */
function agruparPorIntento(registro: WaveLogEntry[]): WaveLogEntry[][] {
  const grupos: WaveLogEntry[][] = [];
  for (const entrada of registro) {
    const previa = grupos.at(-1)?.at(-1);
    const abreOtro =
      previa === undefined ||
      (entrada.intento !== undefined ? entrada.intento !== previa.intento : entrada.wave === 1);
    if (abreOtro) grupos.push([entrada]);
    else grupos.at(-1)!.push(entrada);
  }
  return grupos;
}

function mmss(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function Oleadas({ ride }: { ride: Ride }) {
  const registro = ride.waveLog ?? [];
  const ultima = registro.at(-1);
  const enCurso =
    ride.status === 'NOTIFIED' && ultima !== undefined && ultima.expiresAt !== null ? ultima : undefined;
  const ahora = useAhora(Boolean(enCurso));
  const grupos = agruparPorIntento(registro);

  /*
   * Una oleada que no halló a nadie no tiene ofertas, aunque haya otras de
   * su mismo número en otro lanzamiento. Sin esta guarda, los relanzamientos
   * vacíos mostraban las ofertas del primero como si fueran suyas.
   */
  const ofertasDe = (entrada: WaveLogEntry) =>
    entrada.candidates === 0
      ? []
      : ride.offers.filter((o) => o.wave === entrada.wave && o.intento === (entrada.intento ?? 1));
  const aceptadaEn = (intento: number | undefined) =>
    ride.offers.some((o) => o.intento === (intento ?? 1) && o.response === 'accepted');

  // Carreras de antes de que existiera el registro: solo hay ofertas, así
  // que se agrupan por oleada como se hacía siempre.
  if (registro.length === 0) {
    return ride.offers.length > 0 ? (
      <OleadasSinRegistro ride={ride} />
    ) : (
      <p className="text-caption text-ink-muted">
        {ride.status === 'PENDING'
          ? 'Buscando conductores…'
          : 'Esta carrera no pasó por el despacho automático.'}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-caption text-ink-muted">
        {registro.some((x) => x.etapa === 'movil') ? 'La oficina escogió un móvil: se le ofrece primero solo a él. Si no la toma, sigue la búsqueda. ' : ''}
        Primero el taxi que está al lado, luego los turnos del barrio y después por cercanía. Quien no
        contestó sigue con la oferta en las siguientes. Si no hay nadie a quien esperar, pasa a la
        siguiente sin esperar el reloj.
      </p>

      {grupos.map((grupo, g) => (
        <section key={grupo[0]!.startedAt} className="space-y-2">
          {/* Con un solo lanzamiento, el título sobra. */}
          {grupos.length > 1 ? (
            <SectionLabel>{g === 0 ? 'Primer lanzamiento' : `Relanzamiento ${g}`}</SectionLabel>
          ) : null}
          <ol className="space-y-3">
            {grupo.map((entrada, i) => (
              <OleadaFila
                key={`${entrada.wave}-${entrada.startedAt}`}
                entrada={entrada}
                ofertas={ofertasDe(entrada)}
                enCurso={entrada === enCurso}
                ahora={ahora}
                esLaUltima={entrada === ultima}
                estado={ride.status}
                // Las entradas nuevas dicen cuántos siguieron; las de antes
                // de que las oleadas sumaran, no.
                siguioAbierta={grupo[i + 1]?.arrastrados !== undefined}
                seAceptoAqui={i === grupo.length - 1 && aceptadaEn(entrada.intento)}
              />
            ))}
          </ol>
        </section>
      ))}

      {/* Agotadas todas: que se lea el final, no solo que paró de moverse. */}
      {ride.status === 'UNASSIGNED' ? (
        <p className="tone-critical rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-3 py-2 text-caption text-[var(--tone-ink)]">
          Nadie aceptó. La carrera quedó sin asignar y espera a la oficina.
        </p>
      ) : null}
    </div>
  );
}

function OleadaFila({
  entrada,
  ofertas,
  enCurso,
  ahora,
  esLaUltima,
  estado,
  siguioAbierta,
  seAceptoAqui,
}: {
  entrada: WaveLogEntry;
  ofertas: RideOffer[];
  enCurso: boolean;
  ahora: number;
  esLaUltima: boolean;
  estado: Ride['status'];
  /** Sus ofertas pasaron vivas a la oleada siguiente. */
  siguioAbierta: boolean;
  /** Es la última del lanzamiento y alguien —de esta o de una anterior— aceptó. */
  seAceptoAqui: boolean;
}) {
  const aTodos = entrada.wave === OLEADA_A_TODOS;
  // Las carreras buscadas por turnos dicen su etapa; las de antes del
  // 12/12/2026 se buscaron por rondas y se muestran como fueron.
  const titulo = entrada.etapa
    ? entrada.etapa === 'turno' && entrada.cola
      ? `Turno · ${entrada.cola}${entrada.puesto ? `, puesto ${entrada.puesto}` : ''}`
      : ETAPA_DE_BUSQUEDA_LABEL[entrada.etapa]
    : aTodos
      ? entrada.masCercanos
        ? 'Los más cercanos que había'
        : 'Todos los disponibles'
      : `Ronda ${entrada.wave}`;
  const alcance =
    entrada.radiusKm === null ? 'sin límite de distancia' : `hasta ${formatDistance(entrada.radiusKm)}`;

  const inicio = new Date(entrada.startedAt).getTime();
  const fin = entrada.expiresAt ? new Date(entrada.expiresAt).getTime() : inicio;
  const restante = fin - ahora;
  const fraccion = enCurso && fin > inicio ? Math.min(1, Math.max(0, restante / (fin - inicio))) : 0;
  const aceptada = ofertas.some((o) => o.response === 'accepted');

  const arrastrados = entrada.arrastrados ?? 0;

  let lateral: string;
  // Sin vencimiento es que no tuvo a quién esperar y escaló en el acto.
  if (entrada.expiresAt === null) lateral = 'Pasó al instante';
  else if (aceptada) lateral = 'Aceptada';
  else if (enCurso) lateral = restante > 0 ? mmss(restante) : 'Pasando…';
  else if (esLaUltima && estado === 'NOTIFIED') lateral = 'Pasando…';
  // Si todos dijeron que no, la oleada no venció: la cerraron antes de tiempo.
  else if (ofertas.length > 0 && ofertas.every((o) => o.response === 'rejected')) lateral = 'Rechazada';
  // La tomó alguien de una oleada anterior mientras corría esta.
  else if (seAceptoAqui) lateral = 'Se aceptó';
  else if (siguioAbierta) lateral = 'Siguió en la siguiente';
  else lateral = 'Venció';

  const disponiblesSinGps = entrada.sinGps ?? 0;

  return (
    <li className={cn('rounded-md border px-3 py-2.5', enCurso ? 'tone-warning border-[var(--tone-line)]' : 'border-line')}>
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-medium text-ink">
            {titulo}
            <span className="ml-1.5 text-caption font-normal text-ink-muted">· {alcance}</span>
          </p>
          <p className="text-micro text-ink-muted">
            <time title={formatDateTime(entrada.startedAt)}>{formatTime(entrada.startedAt)}</time>
            {' · '}
            {entrada.candidates === 0
              ? arrastrados > 0
                ? 'nadie nuevo'
                : 'nadie disponible'
              : `${entrada.candidates} ${entrada.candidates === 1 ? 'conductor' : 'conductores'}${arrastrados > 0 ? (entrada.candidates === 1 ? ' nuevo' : ' nuevos') : ''}`}
            {arrastrados > 0
              ? ` · ${arrastrados === 1 ? 'sigue 1' : `siguen ${arrastrados}`} de antes`
              : ''}
            {disponiblesSinGps > 0
              ? ` · ${disponiblesSinGps} disponible${disponiblesSinGps === 1 ? '' : 's'} sin GPS`
              : ''}
          </p>
        </div>
        <span
          className={cn(
            'tnum shrink-0 text-caption font-medium',
            aceptada && TONE_CLASS.positive,
            enCurso || aceptada ? 'text-[var(--tone-ink)]' : 'text-ink-muted',
          )}
        >
          {lateral}
        </span>
      </div>

      {/* La barra se vacía con el reloj: se ve de un vistazo cuánto le queda. */}
      {enCurso ? (
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--tone-bg)]">
          <div
            className="h-full rounded-full bg-[var(--tone-solid)] transition-[width] duration-500 ease-linear"
            style={{ width: `${fraccion * 100}%` }}
          />
        </div>
      ) : null}

      {ofertas.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {ofertas.map((offer) => (
            <OfertaFila key={`${offer.driverId}-${offer.sentAt}`} offer={offer} />
          ))}
        </ul>
      ) : null}

      {disponiblesSinGps > 0 && entrada.candidates === 0 ? (
        <p className="mt-1.5 text-micro text-ink-muted">
          Hay conductores en turno, pero ninguno ha mandado su ubicación: sin ella no se les puede
          ofrecer la carrera.
        </p>
      ) : null}
    </li>
  );
}

/**
 * Si el aviso llegó de verdad al teléfono (21/11/2026). «Recibida» solo se
 * muestra cuando el teléfono lo confirmó; lo demás dice por qué no hay
 * prueba de entrega, para que la oficina sepa a quién llamar.
 */
function entregaDe(offer: RideOffer): { texto: string; clase: string; titulo: string } | null {
  if (offer.recibidaAt) {
    return { texto: 'Le llegó', clase: TONE_CLASS.positive, titulo: `El teléfono confirmó el aviso a las ${formatTime(offer.recibidaAt)}` };
  }
  // Quien contestó la oferta la tuvo en la pantalla: no hay mejor prueba.
  if (offer.response === 'accepted' || offer.response === 'rejected') {
    return { texto: 'Le llegó', clase: TONE_CLASS.positive, titulo: 'El conductor la contestó desde la aplicación' };
  }
  switch (offer.aviso) {
    // La aplicación estaba conectada y la oferta salió por ahí; el celular no
    // usa avisos web (lo normal en la aplicación de Android).
    case 'solo_app':
      return { texto: 'Por la aplicación, sin confirmar', clase: TONE_CLASS.warning, titulo: 'La oferta salió por la aplicación, que estaba conectada, pero el teléfono todavía no confirmó que le llegó' };
    case 'enviado':
    case 'reenviado':
      return { texto: offer.aviso === 'reenviado' ? 'Reenviado, sin confirmar' : 'Enviado, sin confirmar', clase: TONE_CLASS.warning, titulo: 'El aviso salió, pero el teléfono todavía no confirmó que le llegó' };
    case 'sin_dispositivo':
      return { texto: 'Sin conexión ni avisos', clase: TONE_CLASS.critical, titulo: 'En ese momento la aplicación no estaba conectada y el celular no tiene avisos activados: no había por dónde entregarla' };
    case 'fallido':
      return { texto: 'Falló el aviso', clase: TONE_CLASS.critical, titulo: 'El servicio de avisos rechazó el envío' };
    case 'apagado':
      return { texto: 'Avisos apagados', clase: TONE_CLASS.critical, titulo: 'El servidor no tiene configurados los avisos al celular: avise al técnico' };
    default:
      return null;
  }
}

function OfertaFila({ offer }: { offer: RideOffer }) {
  const { label, tone } = RESPUESTA[offer.response];
  const entrega = entregaDe(offer);
  return (
    <li
      className={cn(
        TONE_CLASS[tone],
        'flex items-center gap-3 rounded border border-transparent px-2 py-1.5',
        offer.response === 'accepted' && 'border-[var(--tone-line)] bg-[var(--tone-bg)]',
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-[var(--tone-solid)]" />
      <span className="min-w-0 flex-1 truncate text-base text-ink">{offer.driverName}</span>
      <span className="tnum shrink-0 text-caption text-ink-muted">
        {formatDistance(offer.distanceKm)} · {offer.etaMinutes} min
      </span>
      {entrega ? (
        <span className={cn('shrink-0 text-micro font-medium text-[var(--tone-ink)]', entrega.clase)} title={entrega.titulo}>
          {entrega.texto}
        </span>
      ) : null}
      <span className="shrink-0 text-caption font-medium text-[var(--tone-ink)]">{label}</span>
    </li>
  );
}

/** Para carreras anteriores al registro de oleadas: solo hay ofertas. */
function OleadasSinRegistro({ ride }: { ride: Ride }) {
  const waves = [...new Set(ride.offers.map((o) => o.wave))].sort();
  return (
    <div className="space-y-4">
      {waves.map((wave) => (
        <div key={wave}>
          <SectionLabel>{wave === OLEADA_A_TODOS ? 'Ronda final' : `Ronda ${wave}`}</SectionLabel>
          <ul className="mt-2 space-y-1.5">
            {ride.offers
              .filter((o) => o.wave === wave)
              .map((offer) => (
                <OfertaFila key={`${offer.driverId}-${offer.sentAt}`} offer={offer} />
              ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/* ----------------------------------------------------------------- bitácora */

function Bitacora({ ride }: { ride: Ride }) {
  return (
    <ol className="relative space-y-0">
      {ride.history.map((entry, index) => {
        const last = index === ride.history.length - 1;
        return (
          <li key={`${entry.to}-${entry.at}`} className="flex gap-3">
            <div className="flex flex-col items-center">
              <span
                className={cn(
                  TONE_CLASS[RIDE_STATUS_TONE[entry.to]],
                  'mt-1.5 size-2.5 shrink-0 rounded-full border-2 border-surface bg-[var(--tone-solid)]',
                )}
              />
              {!last ? <span className="w-px flex-1 bg-line" /> : null}
            </div>
            <div className={cn('min-w-0 flex-1', !last && 'pb-4')}>
              <p className="text-base font-medium text-ink">{RIDE_STATUS_LABEL[entry.to]}</p>
              <p className="text-caption text-ink-muted">
                {/* La asignación a mano queda a nombre del conductor que la recibe, no de quien la hizo. */}
                {entry.actor === 'operator' && entry.to === 'ASSIGNED'
                  ? `La oficina se la asignó a ${entry.actorName}`
                  : `${ACTOR_LABEL[entry.actor]} · ${entry.actorName}`}{' '}
                ·{' '}
                <time title={formatDateTime(entry.at)}>{formatTime(entry.at)}</time>
              </p>
              {entry.note ? <p className="mt-0.5 text-caption text-ink-secondary">{entry.note}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * La foto del lugar que mandó el cliente, la misma que ve el conductor. Va
 * con la sesión de la oficina, que un `<img src>` no lleva a otro dominio.
 */
function FotoDelLugar({ rideId, version }: { rideId: string; version: string }) {
  const [url, setUrl] = useState<string>();
  /** Por qué no se ve: ya se borró (404) u otro problema (red, sesión, servidor). */
  const [fallo, setFallo] = useState<'borrada' | 'error' | false>(false);
  const plazos = usePlazos();

  useEffect(() => {
    let creada: string | undefined;
    let cancelado = false;
    setFallo(false);
    fetch(`${API_BASE}/v1/admin/rides/${rideId}/photo`, { credentials: 'include' })
      .then(async (respuesta) => {
        if (respuesta.status === 404) {
          if (!cancelado) setFallo('borrada');
          return;
        }
        if (!respuesta.ok) throw new Error(String(respuesta.status));
        const blob = await respuesta.blob();
        if (cancelado) return;
        creada = URL.createObjectURL(blob);
        setUrl(creada);
      })
      .catch(() => {
        if (!cancelado) setFallo('error');
      });
    return () => {
      cancelado = true;
      if (creada) URL.revokeObjectURL(creada);
    };
  }, [rideId, version]);

  return (
    <div>
      <SectionLabel>Foto del lugar</SectionLabel>
      <div className="mt-2 overflow-hidden rounded-md border border-line bg-surface-sunk">
        {fallo ? (
          <p className="px-3 py-2.5 text-caption text-ink-muted">
            {fallo === 'borrada'
              ? `La foto ya no está disponible${plazos.data ? `: se borran a los ${plazos.data.fotosDias} días` : ''}.`
              : 'No se pudo cargar la foto. Vuelva a abrir la carrera en un momento.'}
          </p>
        ) : url ? (
          <a href={url} target="_blank" rel="noreferrer" title="Abrir la foto en grande">
            <img src={url} alt="Foto del lugar de recogida" className="max-h-64 w-full object-cover" />
          </a>
        ) : (
          <div className="animate-breathe h-40 w-full" />
        )}
        <p className="flex items-center gap-1.5 border-t border-line px-3 py-1.5 text-micro text-ink-muted">
          <Camera className="size-3" />
          La mandó el cliente por WhatsApp · el conductor la ve mientras va a recogerlo
        </p>
      </div>
    </div>
  );
}

/**
 * Lo que la oficina anotó sobre este cliente, para quien atienda después.
 * Aquí solo se lee: se edita en «Nueva carrera», al digitar su celular.
 */
function NotaDelClienteEnLaFicha({ ride }: { ride: Ride }) {
  const nota = ride.notaDelCliente;
  if (!nota) return null;
  const autor = autorDeLaNota(nota);
  return (
    <div className="rounded-md border border-line px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-caption font-medium text-ink">
        <Lock className="size-3.5 text-ink-muted" aria-hidden="true" />
        Nota de este cliente · solo la ve la oficina
      </p>
      <p className="mt-1 whitespace-pre-wrap text-base text-ink">{nota.texto}</p>
      {autor ? <p className="mt-1 text-micro text-ink-muted">Última edición: {autor}</p> : null}
    </div>
  );
}

/**
 * Un teléfono del equipo con el que se prueba el servicio. Marcarlo saca de
 * Reportes todas sus carreras, también las de antes, cuando está puesto
 * «No incluir pruebas».
 */
function TelefonoDePrueba({ ride }: { ride: Ride }) {
  const toast = useToast();
  const [marcado, setMarcado] = useState(ride.customerEsPrueba ?? false);
  const [guardando, setGuardando] = useState(false);
  const editable = usePuede()('clientes.marcar');

  useEffect(() => setMarcado(ride.customerEsPrueba ?? false), [ride.customerEsPrueba]);

  const cambiar = async () => {
    setGuardando(true);
    try {
      await api.patch(`/v1/admin/customers/${ride.customerId}`, { esPrueba: !marcado });
      setMarcado(!marcado);
      toast.push({
        tone: 'info',
        title: marcado ? 'Ya no es un teléfono de prueba' : 'Marcado como teléfono de prueba',
        description: marcado
          ? 'Sus carreras vuelven a contar en Reportes.'
          : 'Reportes puede dejar fuera todas sus carreras, también las de antes.',
      });
    } catch {
      toast.push({ tone: 'critical', title: 'No se pudo cambiar la marca de prueba' });
    } finally {
      setGuardando(false);
    }
  };

  // Sin el permiso solo se informa, y solo si ya está marcado.
  if (!editable && !marcado) return null;

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
      <div className="min-w-0">
        <p className="text-caption font-medium text-ink">
          {marcado ? 'Teléfono de prueba' : '¿Es un teléfono de prueba?'}
        </p>
        <p className="text-micro text-ink-muted">
          {marcado
            ? 'Sus carreras no cuentan en Reportes con «No incluir pruebas».'
            : 'Márquelo si es del equipo y se usó para probar el servicio.'}
        </p>
      </div>
      {editable ? (
        <Button size="sm" variant="secondary" loading={guardando} onClick={() => void cambiar()}>
          {marcado ? 'Quitar marca' : 'Marcar'}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Quien pidió por la aplicación no comprobó su celular: si hace pedidos
 * falsos, la oficina bloquea ese teléfono aquí mismo (15/12/2026).
 */
function BloqueoEnLaAplicacion({ id }: { id: string }) {
  const toast = useToast();
  const editable = usePuede()('clientes.marcar');
  const [bloqueado, setBloqueado] = useState<boolean | null>(null);
  const [suspendidoHasta, setSuspendidoHasta] = useState<string | null>(null);
  const [preguntar, setPreguntar] = useState(false);
  const [guardando, setGuardando] = useState(false);

  useEffect(() => {
    if (!editable) return;
    let vivo = true;
    // Si ya borró su cuenta no hay nada que bloquear: no se muestra.
    api.get<{ bloqueado: boolean; suspendidoHasta?: string | null }>(`/v1/admin/clientes-app/${id}`).then(
      (r) => {
        if (!vivo) return;
        setBloqueado(r.bloqueado);
        setSuspendidoHasta(r.suspendidoHasta ?? null);
      },
      () => undefined,
    );
    return () => {
      vivo = false;
    };
  }, [id, editable]);

  if (bloqueado === null) return null;

  const cambiar = async () => {
    setGuardando(true);
    try {
      await api.put(`/v1/admin/clientes-app/${id}/bloqueo`, { bloqueado: !bloqueado });
      setBloqueado(!bloqueado);
      setPreguntar(false);
      toast.push({ tone: 'info', title: bloqueado ? 'Ya puede volver a pedir por la aplicación' : 'Celular bloqueado en la aplicación' });
    } catch {
      toast.push({ tone: 'critical', title: 'No se pudo cambiar el bloqueo' });
    } finally {
      setGuardando(false);
    }
  };
  const quitarSuspension = async () => {
    setGuardando(true);
    try {
      await api.del(`/v1/admin/clientes-app/${id}/suspension`);
      setSuspendidoHasta(null);
      toast.push({ tone: 'info', title: 'Ya puede volver a pedir por la aplicación' });
    } catch {
      toast.push({ tone: 'critical', title: 'No se pudo quitar la suspensión' });
    } finally {
      setGuardando(false);
    }
  };
  /** Canceló muchos taxis seguidos (27/12/2026): se le pasa solo, o se le quita aquí. */
  const suspendido = !bloqueado && suspendidoHasta !== null && new Date(suspendidoHasta) > new Date();

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
      <div className="min-w-0">
        <p className="text-caption font-medium text-ink">{bloqueado ? 'Bloqueado en la aplicación' : suspendido ? 'Suspendido en la aplicación' : 'Pidió por la aplicación'}</p>
        <p className="text-micro text-ink-muted">
          {bloqueado
            ? 'Desde ese celular no se puede pedir por la aplicación.'
            : preguntar
              ? '¿Bloquearlo? No podrá pedir por la aplicación, aunque se registre con otro número.'
              : suspendido
                ? `Canceló muchos taxis seguidos. Podrá pedir ${cuandoPuedePedir(new Date(suspendidoHasta!))}`
                : 'Si hace pedidos falsos, bloquee ese celular.'}
        </p>
      </div>
      <span className="flex shrink-0 gap-2">
        {preguntar ? (
          <Button size="sm" variant="secondary" onClick={() => setPreguntar(false)}>
            No
          </Button>
        ) : suspendido ? (
          <Button size="sm" variant="secondary" loading={guardando} onClick={() => void quitarSuspension()}>
            Quitar suspensión
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={preguntar ? 'danger' : 'secondary'}
          loading={guardando}
          onClick={() => (bloqueado || preguntar ? void cambiar() : setPreguntar(true))}
        >
          {bloqueado ? 'Desbloquear' : preguntar ? 'Sí, bloquear' : 'Bloquear'}
        </Button>
      </span>
    </div>
  );
}

/** Los estados en que la API deja cambiar el medio de pago (`MEDIO_DE_PAGO_CAMBIABLE`). */
const PAGO_CAMBIABLE: Ride['status'][] = ['SCHEDULED', 'PENDING', 'NOTIFIED', 'UNASSIGNED', 'ASSIGNED'];

/** Qué le pasó a la carrera al cambiar el pago, según cómo estaba y cómo quedó. */
function queSigueTrasCambiarPago(
  antes: { status: Ride['status']; driverId: string | null },
  despues: { status: Ride['status']; driverId: string | null },
): string | undefined {
  switch (antes.status) {
    case 'SCHEDULED':
      return 'La reserva saldrá con el medio de pago nuevo.';
    case 'UNASSIGNED':
      return 'Relance el despacho para volver a buscar taxi.';
    case 'PENDING':
    case 'NOTIFIED':
      return 'La búsqueda sigue. A los taxis que no reciben ese pago se les retiró la oferta; si no quedaba ninguno, se volvió a buscar desde el principio.';
    case 'ASSIGNED':
      return despues.status === 'ASSIGNED' && despues.driverId === antes.driverId
        ? 'El conductor asignado recibe ese pago y sigue con la carrera. Ya se le avisó.'
        : 'El conductor asignado no recibe ese pago: se le soltó la carrera sin sanción y ya se busca otro taxi.';
    default:
      return undefined;
  }
}
