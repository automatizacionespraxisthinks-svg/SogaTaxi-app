import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Ban, Banknote, Camera, Car, CreditCard, ExternalLink, MapPin, MapPinOff, MessageSquare, RefreshCw } from 'lucide-react';
import type { Driver, MedioDePago, Ride, RideOffer, WaveLogEntry } from '@tax/shared';
import { MEDIOS_DE_PAGO, MEDIO_DE_PAGO_LABEL, SERVICIO_LABEL, conductorPuede, resumenDeExigencias } from '@tax/shared';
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
  OLEADA_A_TODOS,
  QUIEN_CANCELA,
  enlaceDeMapaValido,
  transitionsFrom,
} from '@tax/shared';
import {
  Banner,
  Button,
  Field,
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
import { actions, loadRideDetail, useLive } from '../live/store';
import { API_BASE, api } from '../api/client';
import { usePlazos, usePuede } from '../api/queries';

type DetailTab = 'resumen' | 'oleadas' | 'bitacora';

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

  /*
   * El listado trae la carrera sin historial ni ofertas: traerlos para
   * doscientas filas sería un desperdicio cuando solo se abre una. Se piden
   * al abrir el detalle, y el store los guarda en la misma carrera.
   */
  useEffect(() => {
    void loadRideDetail(ride.id).catch(() => undefined);
  }, [ride.id]);
  const driver = ride.driverId ? drivers.find((d) => d.id === ride.driverId) : undefined;

  return (
    <div className="space-y-5">
      <Header ride={ride} driver={driver} />

      <div ref={pestanas}>
        <Tabs
          value={tab}
          onChange={cambiarPestana}
          options={[
            { value: 'resumen', label: 'Resumen' },
            { value: 'oleadas', label: 'Oleadas', count: ride.waveLog?.length || ride.offers.length },
            { value: 'bitacora', label: 'Bitácora', count: ride.history.length },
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
          {tab === 'resumen' ? <Resumen ride={ride} driver={driver} /> : null}
          {tab === 'oleadas' ? <Oleadas ride={ride} /> : null}
          {tab === 'bitacora' ? <Bitacora ride={ride} /> : null}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function Header({ ride, driver }: { ride: Ride; driver?: Driver }) {
  const distance =
    ride.pickup.point && driver?.position ? haversineKm(driver.position, ride.pickup.point) : undefined;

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

      {ride.status === 'CANCELLED' ? <QuienCancelo ride={ride} /> : null}

      {ride.customerId ? <TelefonoDePrueba ride={ride} /> : null}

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
                ? `Hasta donde el conductor la finalizó · zona ${zone?.name ?? '—'}`
                : `Hasta el destino que dijo el cliente · zona ${zone?.name ?? '—'}`
              : `Se mide al finalizar · zona ${zone?.name ?? '—'}`}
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
function OrigenDelPunto({ ride }: { ride: Ride }) {
  if (!ride.pickupSource || ride.pickupSource === 'compartida') return null;
  if (ride.pickupSource === 'sin_ubicar') {
    return (
      <Banner tone="warning" icon={<MapPinOff className="size-4" />}>
        No se pudo ubicar la dirección, así que no sale en el mapa: se despachó desde el punto de
        partida del pueblo y el conductor llega leyendo la dirección. Pídele al cliente su ubicación
        por WhatsApp.
      </Banner>
    );
  }
  return (
    <p className="flex items-center gap-1.5 text-caption text-ink-muted">
      <MapPin className="size-3.5 shrink-0" />
      {ride.pickupSource === 'catalogo'
        ? 'Ubicada por un lugar del catálogo que nombró el cliente.'
        : 'Ubicada por la dirección escrita: el cliente no compartió ubicación.'}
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
  // Cancelar pide un segundo clic (29/11/2026): uno solo, sin querer, le
  // quitaba el taxi al cliente. La confirmación se deshace sola a los 4 s.
  const [confirmandoCancelar, setConfirmandoCancelar] = useState(false);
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
  const exige = resumenDeExigencias(ride);
  const allowed = transitionsFrom(ride.status, 'operator');
  if (allowed.length === 0) return null;

  /** Solo sin asignar: es la salida cuando nadie con pago electrónico la tomó. */
  const cambiarPago = (medioPago: MedioDePago) => {
    setCambiandoPago(true);
    void api
      .patch(`/v1/admin/rides/${ride.id}/payment`, { medioPago })
      .then(() => loadRideDetail(ride.id))
      .then(() =>
        push({
          tone: 'info',
          title: `Ahora paga con ${medioPago === 'efectivo' ? 'efectivo' : MEDIO_DE_PAGO_LABEL[medioPago]}`,
          description: 'Relanza el despacho para volver a buscar taxi.',
        }),
      )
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
  const canRelaunch = puede('carreras.despachar') && allowed.some((t) => t.to === 'NOTIFIED');
  const canAssign = puede('carreras.despachar') && allowed.some((t) => t.to === 'ASSIGNED');
  const canCancel = puede('carreras.cancelar') && allowed.some((t) => t.to === 'CANCELLED');
  const canPago = puede('carreras.corregir') && ride.status === 'UNASSIGNED';
  if (!canRelaunch && !canAssign && !canCancel && !canPago) return null;

  return (
    <div className="space-y-3 border-t border-line pt-4">
      <SectionLabel>Acciones del operador</SectionLabel>

      <div className="flex flex-wrap gap-2">
        {canRelaunch ? (
          <Button
            icon={<RefreshCw className="size-3.5" />}
            onClick={() => {
              void actions
                .relaunch(ride.id)
                .then(() =>
                  push({
                    tone: 'info',
                    title: 'Despacho relanzado',
                    description: `${ride.code} vuelve a oleada 1.`,
                  }),
                )
                .catch((error: unknown) =>
                  push({
                    tone: 'critical',
                    title: 'No se pudo relanzar',
                    description: error instanceof Error ? error.message : undefined,
                  }),
                );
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
            onClick={() => {
              if (!confirmandoCancelar) {
                setConfirmandoCancelar(true);
                return;
              }
              setConfirmandoCancelar(false);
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
                );
            }}
          >
            {confirmandoCancelar ? '¿Cancelar la carrera? Toque otra vez' : 'Cancelar'}
          </Button>
        ) : null}
      </div>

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
                <Select id="assign-driver" value={choice} onChange={(e) => setChoice(e.target.value)}>
                  <option value="">Selecciona un conductor…</option>
                  {available.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.code} · {d.name} · {d.vehicle.plate}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                variant="primary"
                disabled={!choice}
                onClick={() => {
                  void actions
                    .assign(ride.id, choice)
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
                    );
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
        Solo aparecen las transiciones que la máquina de estados permite desde{' '}
        <span className="font-medium">{RIDE_STATUS_LABEL[ride.status]}</span>.
      </p>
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
        Cada oleada busca más lejos y espera más, y quien no contestó sigue con la oferta en las
        siguientes. Si no hay nadie a quien esperar, pasa a la siguiente sin esperar el reloj.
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
  // La cuarta ronda es «a todos» (prueba) o «los más cercanos que haya»
  // cuando no había ningún taxi dentro del tope.
  const titulo = aTodos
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
    return { texto: 'Le llegó', clase: TONE_CLASS.positive, titulo: `El teléfono confirmó el aviso a las ${new Date(offer.recibidaAt).toLocaleTimeString('es-CO')}` };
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
      return { texto: 'Avisos apagados', clase: TONE_CLASS.critical, titulo: 'La API no tiene configurados los avisos (claves VAPID)' };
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
                {ACTOR_LABEL[entry.actor]} · {entry.actorName} ·{' '}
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
              : 'No se pudo cargar la foto. Vuelve a abrir la carrera en un momento.'}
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
            : 'Márcalo si es del equipo y se usó para probar el servicio.'}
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
