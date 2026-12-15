import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { ArrowUpRight, Lock, MapPinOff, Maximize2, Minimize2, Pause, Play, Search, SignalZero, X } from 'lucide-react';
import { DRIVER_STATUS_LABEL, RIDE_STATUS_LABEL, RIDE_STATUS_TONE, diaLocal, formatDateTime, formatRelative, formatTime } from '@tax/shared';
import type { Driver, DriverStatus, Ride, RideStatus } from '@tax/shared';
import { Button, Input, StatusPill, cn } from '@tax/ui';
import { ApiError } from '../api/client';
import { plazoEnPalabras, usePlazos, usePuede } from '../api/queries';
import {
  CIERRE,
  TRAMO,
  duracion,
  km,
  ubicarMovil,
  useRecorridoDeLaCarrera,
  useRecorridoDelDia,
  useRecorridoDelTurno,
  useTurnosDelDia,
  type Hueco,
  type PuntoDelRecorrido,
  type ServicioDelTurno,
  type TipoConLinea,
  type TipoDeTramo,
  type TurnoDelDia,
  type Ubicacion,
} from '../api/recorridos';
import { MapaDeRecorrido, type MarcaDelMapa, type RatoDelRecorrido } from './MapaDeRecorrido';
import { variableDelTaxi } from '../map/taxis';

/*
 * Rastreo en el panel (02/12/2026): el recorrido de una carrera, los turnos
 * de un conductor con su recorrido, y «ubicar un móvil».
 *
 * El recorrido es el dato más sensible: nunca se pide solo. Hay que tocar
 * «Ver el recorrido», y ahí mismo dice que la consulta queda registrada.
 */

const Punto = ({ color, hueco }: { color: string; hueco?: boolean }) => (
  <span
    className={cn('inline-block size-2.5 shrink-0 rounded-full', hueco && 'border border-dashed border-ink-muted')}
    style={{ background: color }}
  />
);

/** El plazo de las ubicaciones, como lo tiene puesto el servidor: «10 años», «180 días». */
function usePlazoDeUbicaciones(): string {
  const dias = usePlazos().data?.posicionesDias;
  return dias ? plazoEnPalabras(dias) : 'un tiempo limitado';
}

function SinPermiso() {
  return (
    <p className="flex items-start gap-2 rounded-md border border-line bg-surface-sunk px-3 py-2.5 text-base text-ink-secondary">
      <Lock className="mt-0.5 size-4 shrink-0" />
      Su usuario no tiene el permiso «Ver recorridos». Lo da la administración, en Sistema · Roles.
    </p>
  );
}

function AvisoDeConsulta({ onVer, cargando, que }: { onVer: () => void; cargando: boolean; que: string }) {
  return (
    <div className="rounded-md border border-line bg-surface-sunk px-3 py-3">
      <p className="text-base text-ink-secondary">
        El recorrido muestra por dónde anduvo el conductor. Cada consulta queda en la auditoría, con su nombre y la hora.
      </p>
      <Button className="mt-2.5" variant="primary" onClick={onVer} loading={cargando}>
        Ver el recorrido {que}
      </Button>
    </div>
  );
}

function Huecos({ huecos }: { huecos: Hueco[] }) {
  if (huecos.length === 0) return null;
  return (
    <div className="rounded-md border border-dashed border-line-strong px-3 py-2.5">
      <p className="flex items-center gap-2 text-base font-medium text-ink">
        <SignalZero className="size-4" />
        {huecos.length === 1 ? 'Un rato sin señal' : `${huecos.length} ratos sin señal`}
      </p>
      <ul className="mt-1 space-y-0.5 text-caption text-ink-secondary">
        {huecos.map((h) => (
          <li key={h.desde} className="tnum">
            {formatTime(h.desde)} – {formatTime(h.hasta)} · {duracion(h.minutos)}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-micro text-ink-muted">
        En esos ratos el celular no mandó ubicación: no se sabe por dónde anduvo, y no se cuentan kilómetros. En el mapa van con raya punteada.
      </p>
    </div>
  );
}

const errorDe = (error: unknown) =>
  error instanceof ApiError && error.status === 403 ? 'sin-permiso' : 'No se pudo cargar el recorrido. Intente de nuevo.';

/* ------------------------------------------------- mapa con reproducción */

/*
 * Mapa protagonista (02/12/2026). El dueño no entendía el rastreo: el mapa
 * era pequeño y quedaba debajo de cifras y barras. Ahora el mapa va grande,
 * los datos en una columna al lado (arriba, si el espacio es angosto) y
 * debajo un control para ver el taxi andar por donde pasó.
 *
 * En estos mapas el color de la línea no es el del estado: el camino va en
 * tinta para que se lea de un vistazo, y el azul petróleo queda para lo que
 * se quiere destacar (el viaje con el pasajero, o el servicio elegido).
 */
const COLORES_DE_CARRERA = { en_camino: '--ink', en_lugar: '--estado-en-lugar', en_curso: '--estado-en-curso' } as const;
const COLORES_DE_TURNO = { libre: '--ink', parada: '--ink', en_camino: '--ink', en_lugar: '--ink', en_curso: '--ink', ocupado: '--ink', pausa: '--estado-pausa' } as const;

/** Lo que tarda la reproducción completa, sea un servicio o un turno. */
const DURACION_MS = 24_000;

/** El alto del mapa: nunca menos de 420 px, y lo que deje libre la pantalla. */
const ALTO_DEL_MAPA = 'h-[clamp(420px,calc(100dvh-22rem),820px)]';
/** A toda la pantalla solo le quitan sitio la cabecera y el control. */
const ALTO_A_PANTALLA_COMPLETA = 'h-[max(420px,calc(100dvh-12.5rem))]';

const DOS_COLUMNAS = 'grid gap-4 @[680px]:grid-cols-[230px_minmax(0,1fr)]';

type TramoDelMapa = { tipo: TipoDeTramo; desde: string; hasta: string };

const Raya = ({ color, punteada }: { color?: string; punteada?: boolean }) => (
  <span
    className={cn('inline-block h-0 w-5 shrink-0 rounded-full', punteada ? 'w-6 border-t-[3px] border-dotted border-[var(--estado-pausa)]' : 'border-t-4')}
    style={punteada ? undefined : { borderColor: color }}
  />
);

const Letra = ({ letra, color, menor }: { letra: string; color: string; menor?: boolean }) => (
  <span
    className={cn('inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-on-accent', menor ? 'size-4 text-[0.625rem]' : 'size-5 text-micro')}
    style={{ background: `var(${color})` }}
  >
    {letra}
  </span>
);

function Dato({ titulo, children, className }: { titulo: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('min-w-0', className)}>
      <h3 className="text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">{titulo}</h3>
      <div className="mt-0.5 text-base text-ink">{children}</div>
    </div>
  );
}

/**
 * Por dónde va la reproducción y si está andando. Vive aparte del mapa para
 * que quien lo contiene pueda guardarla: «Ampliar» monta el mapa en otro
 * sitio de la página, y antes la reproducción volvía a empezar (03/12/2026).
 */
function useReproduccion() {
  const [posicion, setPosicion] = useState(0);
  const [andando, setAndando] = useState(false);
  const donde = useRef(0);
  const mover = useCallback((valor: number) => {
    donde.current = valor;
    setPosicion(valor);
  }, []);
  return { posicion, andando, setAndando, donde, mover };
}
type Reproduccion = ReturnType<typeof useReproduccion>;

/**
 * El mapa grande con su control de reproducción: botón, barra y la hora del
 * punto en que va el taxi. La barra recorre los puntos, no el reloj: así un
 * rato quieto o sin señal no deja la reproducción parada.
 */
function MapaConReproduccion({
  puntos,
  tramos,
  marcas,
  colores,
  resaltado = null,
  leyenda,
  lineaDeTiempo,
  queEs,
  alto = ALTO_DEL_MAPA,
  reproduccion,
}: {
  puntos: PuntoDelRecorrido[];
  tramos: TramoDelMapa[];
  marcas: MarcaDelMapa[];
  colores: Partial<Record<TipoConLinea, string>>;
  /** El rato que se destaca; al cambiar, el taxi salta a donde empieza. */
  resaltado?: RatoDelRecorrido | null;
  leyenda: ReactNode;
  /** Los tramos del turno, si debajo va la barra de colores. */
  lineaDeTiempo?: TramoDelMapa[];
  /** De qué es esa barra: «El turno», «El día». */
  queEs?: string;
  alto?: string;
  /** La reproducción, si quien contiene el mapa la quiere conservar. */
  reproduccion?: Reproduccion;
}) {
  const ultimo = puntos.length - 1;
  const propia = useReproduccion();
  const { posicion, andando, setAndando, donde, mover } = reproduccion ?? propia;

  // Avanza con el reloj y no por cuadros: si la pestaña queda atrás, no se atrasa.
  useEffect(() => {
    if (!andando) return;
    let antes = performance.now();
    const reloj = window.setInterval(() => {
      const ahora = performance.now();
      const siguiente = donde.current + ((ahora - antes) / DURACION_MS) * ultimo;
      antes = ahora;
      if (siguiente >= ultimo) {
        mover(ultimo);
        setAndando(false);
      } else {
        mover(siguiente);
      }
    }, 33);
    return () => window.clearInterval(reloj);
  }, [andando, ultimo, mover]);

  const desdeResaltado = resaltado?.desde;
  useEffect(() => {
    if (desdeResaltado === undefined) return;
    const i = puntos.findIndex((p) => p[2] >= desdeResaltado);
    if (i < 0) return;
    setAndando(false);
    mover(i);
  }, [desdeResaltado, puntos, mover]);

  const cortes = useMemo(
    () => tramos.map((t) => ({ tipo: t.tipo, desde: Date.parse(t.desde) / 1000, hasta: Date.parse(t.hasta) / 1000 })),
    [tramos],
  );

  // Dónde y a qué hora va el taxi. En un rato sin señal no se inventa camino:
  // se queda en lo último que se supo hasta que reaparece.
  const actual = useMemo(() => {
    const i = Math.max(0, Math.min(Math.floor(posicion), ultimo - 1));
    const a = puntos[i]!;
    const b = puntos[i + 1] ?? a;
    const parte = Math.min(1, Math.max(0, posicion - i));
    const tipoEn = (seg: number) => cortes.find((c) => seg >= c.desde && seg < c.hasta)?.tipo;
    // Sin señal o entre un turno y otro: no se sabe (o no importa) por dónde anduvo.
    const entre = tipoEn((a[2] + b[2]) / 2);
    const sinSenal = entre === 'hueco' || entre === 'fuera';
    const seg = a[2] + (b[2] - a[2]) * parte;
    return {
      lat: sinSenal && parte < 1 ? a[0] : a[0] + (b[0] - a[0]) * parte,
      lng: sinSenal && parte < 1 ? a[1] : a[1] + (b[1] - a[1]) * parte,
      seg,
      tipo: sinSenal ? entre : tipoEn(seg),
    };
  }, [posicion, puntos, cortes, ultimo]);

  const visto = posicion > 0 || andando;
  const taxi = useMemo(() => (visto ? { lat: actual.lat, lng: actual.lng } : null), [visto, actual.lat, actual.lng]);

  return (
    <div className="min-w-0 space-y-2">
      <MapaDeRecorrido puntos={puntos} tramos={tramos} marcas={marcas} colores={colores} gruesa resaltado={resaltado} taxi={taxi} className={alto} />

      <div className="flex items-center gap-3 rounded-md border border-line bg-surface-sunk px-2.5 py-2">
        <Button
          size="sm"
          variant="primary"
          icon={andando ? <Pause className="size-4" /> : <Play className="size-4" />}
          onClick={() => {
            if (!andando && donde.current >= ultimo) mover(0);
            setAndando(!andando);
          }}
        >
          {andando ? 'Pausar' : 'Reproducir'}
        </Button>
        <input
          type="range"
          min={0}
          max={ultimo}
          step="any"
          value={posicion}
          onChange={(e) => {
            setAndando(false);
            mover(Number(e.target.value));
          }}
          aria-label="Mover el taxi por el recorrido"
          className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[var(--ink)]"
        />
        <p className="w-[5.5rem] shrink-0 text-right leading-tight">
          <span className="tnum block text-base font-semibold text-ink">{formatTime(new Date(actual.seg * 1000))}</span>
          <span className="block truncate text-micro text-ink-muted">{actual.tipo ? TRAMO[actual.tipo].nombre : ' '}</span>
        </p>
      </div>

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-ink-secondary">{leyenda}</p>

      {lineaDeTiempo ? <LineaDeTiempo tramos={lineaDeTiempo} queEs={queEs} ahora={visto ? actual.seg : undefined} /> : null}
    </div>
  );
}

/* ------------------------------------------------- recorrido de una carrera */

const MARCA: Record<string, { nombre: string; color: string }> = {
  acepto: { nombre: 'Aceptó', color: '--ink' },
  llego: { nombre: 'Llegó', color: '--estado-en-lugar' },
  recogio: { nombre: 'Recogió', color: '--estado-en-lugar' },
  termino: { nombre: 'Terminó', color: '--estado-en-curso' },
  cancelada: { nombre: 'Cancelada', color: '--ink' },
};

/** En el mapa el hueco manda sobre el tramo en el que cayó. */
const porPrioridad = (a: { tipo: TipoDeTramo }, b: { tipo: TipoDeTramo }) => Number(b.tipo === 'hueco') - Number(a.tipo === 'hueco');

/**
 * Lo mismo, a toda la pantalla. El detalle de una carrera se abre en un
 * panel lateral angosto: ahí el mapa va debajo de los datos, y con «Ampliar»
 * se ve con la columna al lado. Escape cierra esto y no el panel de atrás.
 */
function APantallaCompleta({ abierta, onCerrar, titulo, children }: { abierta: boolean; onCerrar: () => void; titulo: string; children: ReactNode }) {
  useEffect(() => {
    if (!abierta) return;
    const tecla = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onCerrar();
    };
    document.addEventListener('keydown', tecla, true);
    return () => document.removeEventListener('keydown', tecla, true);
  }, [abierta, onCerrar]);

  if (!abierta) return <>{children}</>;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={titulo} className="fixed inset-0 z-[60] overflow-y-auto bg-surface p-5">
      {children}
    </div>,
    document.body,
  );
}

export function RecorridoDeCarrera({ ride, driver }: { ride: Ride; driver?: Driver }) {
  const plazo = usePlazoDeUbicaciones();
  const puede = usePuede()('recorridos.ver');
  const [pedido, setPedido] = useState(false);
  const [grande, setGrande] = useState(false);
  const cerrar = useCallback(() => setGrande(false), []);
  const reproduccion = useReproduccion();
  const consulta = useRecorridoDeLaCarrera(ride.id, pedido && puede);
  const r = consulta.data;

  // «R» va donde recogió; si no alcanzó a recoger, donde llegó.
  const tipoR = useMemo(() => {
    if (!r) return null;
    const con = (tipo: string) => r.marcas.some((m) => m.tipo === tipo && m.punto);
    return con('recogio') ? 'recogio' : con('llego') ? 'llego' : null;
  }, [r]);
  const letraDe = useCallback(
    (tipo: string) => (tipo === 'acepto' ? 'T' : tipo === tipoR ? 'R' : tipo === 'termino' ? 'D' : tipo === 'cancelada' ? 'C' : ''),
    [tipoR],
  );

  const marcas = useMemo<MarcaDelMapa[]>(() => {
    if (!r) return [];
    const lista: MarcaDelMapa[] = r.marcas
      .filter((m) => m.punto && letraDe(m.tipo))
      .map((m) => ({ lat: m.punto!.lat, lng: m.punto!.lng, letra: letraDe(m.tipo), color: MARCA[m.tipo]!.color, rotulo: formatTime(m.at) }));
    // Sin hora de llegada ni de recogida, queda el punto que pidió el cliente.
    if (!tipoR && r.recogida) lista.push({ lat: r.recogida.lat, lng: r.recogida.lng, letra: 'R', color: '--estado-en-lugar' });
    return lista;
  }, [r, tipoR, letraDe]);

  const tramos = useMemo<TramoDelMapa[]>(
    () => (r ? [...r.tramos, ...r.huecos.map((h) => ({ tipo: 'hueco' as const, ...h }))].sort(porPrioridad) : []),
    [r],
  );

  if (!puede) return <SinPermiso />;
  if (!r) {
    return (
      <div className="space-y-2">
        <AvisoDeConsulta que="de esta carrera" cargando={consulta.isFetching} onVer={() => (pedido ? void consulta.refetch() : setPedido(true))} />
        {consulta.isError ? <p className="text-base text-danger">{errorDe(consulta.error) === 'sin-permiso' ? 'Su usuario no tiene permiso para ver recorridos.' : errorDe(consulta.error)}</p> : null}
      </div>
    );
  }
  if (r.sinConductor) {
    return <p className="text-base text-ink-muted">Esta carrera no la tomó ningún conductor: no tiene recorrido.</p>;
  }

  // De que aceptó a que terminó; la velocidad solo cuenta el tiempo andando.
  const ms = (t: { desde: string; hasta: string }) => Date.parse(t.hasta) - Date.parse(t.desde);
  const minutos = Math.round(r.tramos.reduce((suma, t) => suma + ms(t), 0) / 60_000);
  const andando = r.tramos.filter((t) => t.tipo !== 'en_lugar').reduce((suma, t) => suma + ms(t), 0);
  const velocidad = andando >= 60_000 && r.kmTotal > 0 ? Math.round(r.kmTotal / (andando / 3_600_000)) : null;

  const nombre = ride.driverName ?? driver?.name;
  const codigo = ride.driverCode ?? driver?.code;
  const placa = ride.vehiclePlate ?? driver?.vehicle.plate;

  return (
    <APantallaCompleta abierta={grande} onCerrar={cerrar} titulo={`Recorrido de ${r.code}`}>
      <div className="@container space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h2 className="font-mono text-base font-semibold text-ink">{r.code}</h2>
          <StatusPill tone={RIDE_STATUS_TONE[r.status as RideStatus] ?? 'neutral'}>{RIDE_STATUS_LABEL[r.status as RideStatus] ?? r.status}</StatusPill>
          <p className="tnum text-base text-ink-secondary">
            <span className="font-semibold text-ink">{km(r.kmTotal)}</span> · {duracion(minutos)}
            {velocidad !== null ? ` · ${velocidad} km/h en promedio (aprox.)` : ''}
          </p>
          {r.puntos.length > 1 ? (
            <Button
              size="sm"
              className="ml-auto"
              icon={grande ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
              onClick={() => setGrande(!grande)}
            >
              {grande ? 'Cerrar' : 'Ampliar'}
            </Button>
          ) : null}
        </div>

        <div className={DOS_COLUMNAS}>
          {/* En angosto los datos van apretados arriba, para que el mapa no quede lejos. */}
          <div className="grid grid-cols-3 content-start gap-x-4 gap-y-2.5 @[680px]:grid-cols-1 @[680px]:gap-y-3">
            <Dato titulo="Servicio" className="col-span-3 @[680px]:col-span-1">
              <p><span className="text-ink-muted">Recogida:</span> {ride.pickup.text}</p>
              <p><span className="text-ink-muted">Destino:</span> {ride.dropoff?.text ?? 'no lo dijo'}</p>
            </Dato>
            <Dato titulo="Cliente">
              <p className="truncate">{ride.customerName}</p>
              <p className="font-mono text-caption text-ink-secondary">{ride.customerPhone}</p>
            </Dato>
            <Dato titulo="Conductor">
              <p>{nombre ?? '—'}{codigo ? <span className="text-ink-secondary"> · código {codigo}</span> : null}</p>
            </Dato>
            <Dato titulo="Vehículo">
              <p>
                {ride.vehicleMovil ? `Móvil ${ride.vehicleMovil}` : null}
                {ride.vehicleMovil && placa ? ' · ' : null}
                {placa ? <span className="font-mono">{placa}</span> : null}
                {!ride.vehicleMovil && !placa ? '—' : null}
              </p>
            </Dato>
            <Dato titulo="Horas" className="col-span-3 @[680px]:col-span-1">
              <ol className="mt-0.5 flex flex-wrap gap-x-5 gap-y-1 @[680px]:block @[680px]:space-y-1">
                {r.marcas.map((m) => (
                  <li key={m.tipo}>
                    <p className="flex items-center gap-2">
                      {letraDe(m.tipo) ? <Letra letra={letraDe(m.tipo)} color={MARCA[m.tipo]!.color} /> : <span className="hidden size-5 shrink-0 @[680px]:block" />}
                      <span className="tnum shrink-0 font-semibold @[680px]:w-[4.25rem]">{formatTime(m.at)}</span>
                      <span className="text-ink-secondary">{MARCA[m.tipo]!.nombre}</span>
                    </p>
                    {m.tipo === 'acepto' && m.kmALaRecogida != null ? <p className="text-micro text-ink-muted @[680px]:pl-7">estaba a {km(m.kmALaRecogida)} de la recogida</p> : null}
                    {!m.punto ? <p className="text-micro text-ink-muted @[680px]:pl-7">sin ubicación a esa hora</p> : null}
                  </li>
                ))}
              </ol>
            </Dato>
            <Dato titulo="Tramos" className="col-span-3 @[680px]:col-span-1">
              <ul className="mt-0.5 flex flex-wrap gap-x-5 gap-y-0.5 text-caption @[680px]:block @[680px]:space-y-0.5">
                {r.tramos.map((t) => (
                  <li key={t.tipo} className="flex items-center gap-2">
                    <Raya color={`var(${COLORES_DE_CARRERA[t.tipo]})`} />
                    <span className="min-w-0 text-ink-secondary @[680px]:flex-1">{TRAMO[t.tipo].nombre}</span>
                    <span className="tnum shrink-0 text-ink">
                      {duracion(t.minutos)}
                      {t.km !== null ? ` · ${km(t.km)}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </Dato>
          </div>

          <div className="min-w-0 space-y-2">
            {r.puntos.length > 1 ? (
              <MapaConReproduccion
                puntos={r.puntos}
                tramos={tramos}
                marcas={marcas}
                colores={COLORES_DE_CARRERA}
                alto={grande ? ALTO_A_PANTALLA_COMPLETA : undefined}
                reproduccion={reproduccion}
                leyenda={
                  <>
                    <span className="flex items-center gap-1.5"><Raya color="var(--ink)" /> Camino a recoger</span>
                    <span className="flex items-center gap-1.5"><Raya color="var(--estado-en-lugar)" /> En el lugar</span>
                    <span className="flex items-center gap-1.5"><Raya color="var(--estado-en-curso)" /> Con pasajero</span>
                    {r.huecos.length > 0 ? <span className="flex items-center gap-1.5"><Raya punteada /> Sin señal</span> : null}
                    <span>T: dónde aceptó · R: recogida · {r.status === 'CANCELLED' ? 'C: dónde se canceló' : 'D: dónde terminó'}</span>
                  </>
                }
              />
            ) : (
              <p className="flex items-start gap-2 rounded-md border border-line bg-surface-sunk px-3 py-2.5 text-base text-ink-secondary">
                <MapPinOff className="mt-0.5 size-4 shrink-0" />
                No hay ubicaciones guardadas de esta carrera{r.lecturas.total === 0 ? ` (se conservan ${plazo})` : ''}. Quedan las horas.
              </p>
            )}
            {r.abierta ? <p className="text-micro text-ink-muted">La carrera sigue abierta: esto es lo recorrido hasta el momento de la consulta.</p> : null}
            <Huecos huecos={r.huecos} />
            <p className="text-micro text-ink-muted">
              {r.lecturas.descartadas > 0 ? `${r.lecturas.descartadas} de ${r.lecturas.total} ubicaciones se dejaron por fuera por imprecisas. ` : ''}
              Los kilómetros y la velocidad son aproximados: salen de las ubicaciones del celular.
            </p>
          </div>
        </div>
      </div>
    </APantallaCompleta>
  );
}

/* ------------------------------------------- turnos y servicios (conductor) */

/** En el selector de turnos, la opción que los junta todos en un solo mapa. */
const TODO_EL_DIA = 'todo-el-dia';

export function TurnosYServicios({ driverId }: { driverId: string }) {
  const plazo = usePlazoDeUbicaciones();
  const hoy = diaLocal(new Date());
  const ayer = diaLocal(new Date(Date.now() - 86_400_000));
  const [fecha, setFecha] = useState(hoy);
  const [elegido, setElegido] = useState<string | null>(null);
  const turnos = useTurnosDelDia(driverId, fecha);
  const lista = turnos.data?.turnos ?? [];
  const todoElDia = elegido === TODO_EL_DIA && lista.length > 1;
  const turno = lista.find((t) => t.id === elegido) ?? lista.at(-1) ?? null;

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-caption text-ink-secondary">
          Día
          <Input
            type="date"
            value={fecha}
            max={hoy}
            onChange={(e) => {
              if (e.target.value) {
                setFecha(e.target.value);
                setElegido(null);
              }
            }}
            className="mt-1 block w-44"
          />
        </label>
        {/* Hoy y Ayer a un clic (04/12/2026): son los días que más se consultan. */}
        <Button variant={fecha === hoy ? 'primary' : 'secondary'} onClick={() => { setFecha(hoy); setElegido(null); }}>
          Hoy
        </Button>
        <Button variant={fecha === ayer ? 'primary' : 'secondary'} onClick={() => { setFecha(ayer); setElegido(null); }}>
          Ayer
        </Button>
        <p className="pb-2 text-caption text-ink-muted">Las ubicaciones se conservan {plazo}; los turnos y servicios, siempre.</p>
      </div>

      {turnos.isLoading ? (
        <p className="text-base text-ink-muted">Cargando los turnos…</p>
      ) : turnos.isError ? (
        <p className="text-base text-danger">No se pudieron cargar los turnos.</p>
      ) : lista.length === 0 ? (
        <p className="rounded-lg border border-line bg-surface px-4 py-6 text-center text-base text-ink-muted">Ese día no abrió turno.</p>
      ) : (
        <>
          {lista.length > 1 ? (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setElegido(TODO_EL_DIA)}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-base font-semibold',
                  todoElDia ? 'border-ink bg-ink text-on-ink' : 'border-line-strong bg-surface text-ink hover:border-ink',
                )}
              >
                Todo el día · {lista.length} turnos
              </button>
              {lista.map((t, i) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setElegido(t.id)}
                  className={cn(
                    'tnum rounded-md border px-3 py-1.5 text-base',
                    !todoElDia && t.id === turno?.id ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink-secondary hover:border-line-strong',
                  )}
                >
                  Turno {i + 1} · {formatTime(t.startedAt)} – {t.endedAt ? formatTime(t.endedAt) : 'abierto'}
                </button>
              ))}
            </div>
          ) : null}
          {todoElDia ? (
            <Turno key={`dia-${fecha}`} turnos={lista} fecha={fecha} dia={driverId} />
          ) : turno ? (
            <Turno key={turno.id} turnos={[turno]} fecha={fecha} />
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * Un turno con su recorrido o, con `dia` (el conductor), todos los turnos de
 * ese día juntos en un solo mapa (02/12/2026): mismas cifras, sumadas, y el
 * rato entre un turno y otro marcado «fuera de turno».
 */
function Turno({ turnos, fecha, dia }: { turnos: TurnoDelDia[]; fecha: string; dia?: string }) {
  const plazo = usePlazoDeUbicaciones();
  const puede = usePuede()('recorridos.ver');
  const [pedido, setPedido] = useState(false);
  const [servicio, setServicio] = useState<string | null>(null);
  const turno = turnos[0]!;
  const ultimoTurno = turnos.at(-1)!;
  const servicios = useMemo(() => turnos.flatMap((t) => t.servicios), [turnos]);
  const delTurno = useRecorridoDelTurno(pedido && puede && !dia ? turno.id : null);
  const delDia = useRecorridoDelDia(dia ?? '', fecha, Boolean(pedido && puede && dia));
  const consulta = dia ? delDia : delTurno;
  const r = dia ? delDia.data : delTurno.data;
  const abierto = dia ? Boolean(delDia.data?.abierto) : Boolean(delTurno.data?.turno.abierto);
  const otroDia = (iso: string) => diaLocal(new Date(iso)) !== fecha;
  const hora = (iso: string) => (otroDia(iso) ? formatDateTime(iso) : formatTime(iso));
  const conMapa = Boolean(r && r.puntos.length > 1);

  const marcas = useMemo<MarcaDelMapa[]>(
    () => (r ? r.paradas.map((p) => ({ lat: p.lat, lng: p.lng, letra: 'P', color: '--estado-disponible', menor: true })) : []),
    [r],
  );

  // El rato de cada servicio: de su primer tramo al último.
  const ratos = useMemo(() => {
    const porServicio = new Map<string, RatoDelRecorrido>();
    for (const t of r?.tramos ?? []) {
      if (!t.rideId) continue;
      const desde = Date.parse(t.desde) / 1000;
      const hasta = Date.parse(t.hasta) / 1000;
      const antes = porServicio.get(t.rideId);
      porServicio.set(t.rideId, antes ? { desde: Math.min(antes.desde, desde), hasta: Math.max(antes.hasta, hasta) } : { desde, hasta });
    }
    return porServicio;
  }, [r]);
  const resaltado = (servicio && ratos.get(servicio)) || null;

  return (
    <section className="@container space-y-3 rounded-lg border border-line bg-surface p-4 shadow-sm">
      <div>
        <h2 className="tnum text-base font-semibold text-ink">
          {dia ? `Todo el día · ${turnos.length} turnos · ` : 'Turno '}
          {hora(turno.startedAt)} – {ultimoTurno.endedAt ? hora(ultimoTurno.endedAt) : 'sigue abierto'}
          {r ? ` · ${km(r.resumen.km.total)}` : ''} · {servicios.length === 1 ? '1 servicio' : `${servicios.length} servicios`}
        </h2>
        <p className="mt-0.5 text-caption text-ink-secondary">
          {dia ? (
            'Todos los turnos de ese día en un solo mapa. El tiempo entre un turno y otro no cuenta en las cifras.'
          ) : (
            <>
              {turno.movil ? `Móvil ${turno.movil} · ` : ''}
              <span className="font-mono">{turno.placa}</span>
              {turno.endedAt ? ` · ${turno.cierre ? (CIERRE[turno.cierre] ?? turno.cierre) : 'no quedó registrado cómo se cerró'}` : ''}
            </>
          )}
        </p>
      </div>

      {r ? (
        <dl className="flex flex-wrap gap-x-5 gap-y-1 rounded-md bg-surface-sunk px-3 py-2 text-caption">
          <Cifra etiqueta={dia ? 'En turno' : 'Duración'} valor={duracion(r.resumen.minutos.total)} nota={abierto ? 'hasta ahora' : undefined} />
          <Cifra etiqueta="Recorrió" valor={km(r.resumen.km.total)} nota={`${km(r.resumen.km.conPasajero)} con pasajero`} />
          <Cifra etiqueta="En servicio" valor={duracion(r.resumen.minutos.enServicio)} nota={`${r.resumen.servicios.terminados} terminados${r.resumen.servicios.cancelados ? `, ${r.resumen.servicios.cancelados} cancelados` : ''}`} />
          <Cifra etiqueta="Libre" valor={duracion(r.resumen.minutos.libre)} />
          {r.resumen.minutos.ocupado > 0 ? <Cifra etiqueta="Ocupado" valor={duracion(r.resumen.minutos.ocupado)} nota="por su cuenta" /> : null}
          <Cifra etiqueta="Pausa" valor={r.resumen.pausasGuardadas ? duracion(r.resumen.minutos.pausa) : 'sin registro'} />
        </dl>
      ) : null}

      <div className={DOS_COLUMNAS}>
        <div className="min-w-0 space-y-4">
          <div>
            <h3 className="text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">{dia ? 'Servicios del día' : 'Servicios del turno'} · {servicios.length}</h3>
            {servicios.length === 0 ? (
              <p className="mt-1 text-base text-ink-muted">{dia ? 'No tomó ningún servicio ese día.' : 'No tomó ningún servicio en este turno.'}</p>
            ) : (
              <>
                {conMapa ? <p className="mt-0.5 text-micro text-ink-muted">Toque uno para resaltarlo en el mapa.</p> : null}
                <ul className="mt-1.5 space-y-1.5 @[680px]:max-h-[26rem] @[680px]:overflow-y-auto">
                  {servicios.map((s) => (
                    <Servicio
                      key={s.id}
                      s={s}
                      elegido={s.id === servicio}
                      onElegir={conMapa && ratos.has(s.id) ? () => setServicio(s.id === servicio ? null : s.id) : undefined}
                    />
                  ))}
                </ul>
              </>
            )}
          </div>

          {r && r.paradas.length > 0 ? (
            <div>
              <h3 className="text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">Libre y quieto más de 10 min</h3>
              <ul className="mt-1 space-y-1 text-caption text-ink-secondary">
                {r.paradas.map((p) => (
                  <li key={p.desde} className="tnum flex items-center gap-2">
                    <Letra letra="P" color="--estado-disponible" menor />
                    {formatTime(p.desde)} – {formatTime(p.hasta)} · {duracion(p.minutos)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {r ? <Huecos huecos={r.huecos} /> : null}
        </div>

        <div className="min-w-0 space-y-2">
          {!puede ? (
            <SinPermiso />
          ) : !r ? (
            <>
              <AvisoDeConsulta que={dia ? 'de todo el día' : 'de este turno'} cargando={consulta.isFetching} onVer={() => (pedido ? void consulta.refetch() : setPedido(true))} />
              {consulta.isError ? <p className="text-base text-danger">No se pudo cargar el recorrido. Intente de nuevo.</p> : null}
            </>
          ) : (
            <>
              {conMapa ? (
                <MapaConReproduccion
                  puntos={r.puntos}
                  tramos={r.tramos}
                  marcas={marcas}
                  colores={COLORES_DE_TURNO}
                  resaltado={resaltado}
                  lineaDeTiempo={r.tramos}
                  queEs={dia ? 'El día' : 'El turno'}
                  leyenda={
                    <>
                      <span className="flex items-center gap-1.5"><Raya color="var(--ink)" /> Por donde anduvo</span>
                      <span className="flex items-center gap-1.5"><Raya color="var(--estado-en-curso)" /> El servicio elegido</span>
                      {r.resumen.pausasGuardadas ? <span className="flex items-center gap-1.5"><Raya color="var(--estado-pausa)" /> En pausa</span> : null}
                      {r.huecos.length > 0 ? <span className="flex items-center gap-1.5"><Raya punteada /> Sin señal</span> : null}
                      {r.paradas.length > 0 ? <span className="flex items-center gap-1.5"><Letra letra="P" color="--estado-disponible" menor /> Quieto más de 10 min</span> : null}
                    </>
                  }
                />
              ) : (
                <p className="flex items-start gap-2 rounded-md border border-line bg-surface-sunk px-3 py-2.5 text-base text-ink-secondary">
                  <MapPinOff className="mt-0.5 size-4 shrink-0" />
                  No hay ubicaciones guardadas de {dia ? 'ese día' : 'este turno'}{r.resumen.lecturas.total === 0 ? ` (se conservan ${plazo})` : ''}.
                </p>
              )}
              <p className="text-micro text-ink-muted">
                {r.resumen.pausasGuardadas ? '' : 'Algunas pausas no quedaron registradas (son de antes de que se guardaran): ese tiempo sale como libre. '}
                {r.resumen.lecturas.descartadas > 0 ? `${r.resumen.lecturas.descartadas} de ${r.resumen.lecturas.total} ubicaciones se dejaron por fuera por imprecisas. ` : ''}
                Los kilómetros son aproximados: salen de las ubicaciones del celular.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function Cifra({ etiqueta, valor, nota }: { etiqueta: string; valor: string; nota?: string }) {
  return (
    <div>
      <dt className="inline text-ink-muted">{etiqueta} </dt>
      <dd className="tnum inline font-semibold text-ink">{valor}</dd>
      {nota ? <span className="tnum text-ink-muted"> ({nota})</span> : null}
    </div>
  );
}

/**
 * Un servicio en la columna del turno. Con el recorrido a la vista es un
 * botón: resalta su tramo en el mapa, y otro toque lo suelta.
 */
function Servicio({ s, elegido, onElegir }: { s: ServicioDelTurno; elegido: boolean; onElegir?: () => void }) {
  const estado = RIDE_STATUS_LABEL[s.status as RideStatus] ?? s.status;
  const minutosDe = (a: string | null, b: string | null) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 60_000) : null);
  const viaje = minutosDe(s.startedAt, s.finishedAt);
  const contenido = (
    <>
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className="tnum text-base font-semibold text-ink">{s.assignedAt ? formatTime(s.assignedAt) : '—'}</span>
        <span className="break-all font-mono text-caption text-ink-secondary">{s.code}</span>
      </span>
      <span className={cn('block text-caption', s.status === 'CANCELLED' ? 'text-ink-muted' : 'text-ink-secondary')}>
        {estado}
        {viaje !== null ? ` · ${duracion(viaje)} con pasajero` : ''}
      </span>
      <span className="block truncate text-micro text-ink-muted">
        {s.pickupText}
        {s.dropoffText ? ` → ${s.dropoffText}` : ''}
      </span>
    </>
  );
  return (
    <li
      className={cn(
        'flex items-start gap-1 rounded-md border',
        elegido ? 'border-[var(--estado-en-curso)] bg-[var(--estado-en-curso-tint)]' : 'border-line',
      )}
    >
      {onElegir ? (
        <button type="button" aria-pressed={elegido} onClick={onElegir} className={cn('min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-left', !elegido && 'hover:bg-surface-sunk')}>
          {contenido}
        </button>
      ) : (
        <div className="min-w-0 flex-1 px-2.5 py-1.5">{contenido}</div>
      )}
      <Link
        to={`/carreras/${s.id}`}
        aria-label={`Abrir la carrera ${s.code}`}
        title="Abrir la carrera"
        className="m-1 shrink-0 rounded p-1 text-ink-muted hover:bg-surface-sunk hover:text-ink"
      >
        <ArrowUpRight className="size-4" />
      </Link>
    </li>
  );
}

/**
 * La barra de colores del turno, fina, bajo el control de reproducción: aquí
 * sí va cada rato con el color de su estado. La raya de tinta marca la hora
 * en que va el taxi.
 */
function LineaDeTiempo({ tramos, ahora, queEs = 'El turno' }: { tramos: TramoDelMapa[]; ahora?: number; queEs?: string }) {
  if (tramos.length === 0) return null;
  const inicio = Date.parse(tramos[0]!.desde);
  const total = Math.max(1, Date.parse(tramos.at(-1)!.hasta) - inicio);
  const presentes = [...new Set(tramos.map((t) => t.tipo))];
  const avance = ahora === undefined ? null : Math.min(100, Math.max(0, ((ahora * 1000 - inicio) / total) * 100));
  return (
    <div className="border-t border-line pt-2">
      <p className="mb-1 text-micro text-ink-muted">{queEs} por horas, con el color de cada estado:</p>
      <div className="relative">
        <div className="flex h-2.5 w-full overflow-hidden rounded border border-line">
          {tramos.map((t) => {
            const ancho = ((Date.parse(t.hasta) - Date.parse(t.desde)) / total) * 100;
            return (
              <span
                key={t.desde}
                title={`${TRAMO[t.tipo].nombre}: ${formatTime(t.desde)} – ${formatTime(t.hasta)}`}
                style={{
                  width: `${ancho}%`,
                  background:
                    t.tipo === 'hueco'
                      ? 'repeating-linear-gradient(135deg, transparent 0 3px, var(--line-strong) 3px 4px)'
                      : TRAMO[t.tipo].color,
                }}
              />
            );
          })}
        </div>
        {avance !== null ? <span className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded bg-ink" style={{ left: `${avance}%` }} /> : null}
      </div>
      <ul className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-micro text-ink-secondary">
        <li className="tnum text-ink-muted">{formatTime(tramos[0]!.desde)} – {formatTime(tramos.at(-1)!.hasta)}</li>
        {(Object.keys(TRAMO) as TipoDeTramo[])
          .filter((tipo) => presentes.includes(tipo))
          .map((tipo) => (
            <li key={tipo} className="flex items-center gap-1.5">
              <Punto color={TRAMO[tipo].color} hueco={tipo === 'hueco'} />
              {TRAMO[tipo].nombre}
            </li>
          ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------ ubicar móvil */

/** Solo para quien tiene el permiso `moviles.ubicar` (03/12/2026). */
export function UbicarMovil({ className }: { className?: string }) {
  const puede = usePuede()('moviles.ubicar');
  return puede ? <BuscadorDeMovil className={className} /> : null;
}

function BuscadorDeMovil({ className }: { className?: string }) {
  const [texto, setTexto] = useState('');
  const [buscando, setBuscando] = useState(false);
  const [resultado, setResultado] = useState<Ubicacion | 'error' | null>(null);

  const buscar = (evento: FormEvent) => {
    evento.preventDefault();
    const q = texto.trim();
    if (!q || buscando) return;
    setBuscando(true);
    ubicarMovil(q)
      .then(setResultado)
      .catch(() => setResultado('error'))
      .finally(() => setBuscando(false));
  };

  return (
    <div className={cn('w-72 max-w-[calc(100%-4rem)]', className)}>
      <form onSubmit={buscar} className="flex items-center gap-1.5 rounded-md border border-line bg-surface p-1.5 shadow-md">
        <Search className="ml-1 size-4 shrink-0 text-ink-muted" />
        <input
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          placeholder="Ubicar móvil: número o placa"
          aria-label="Ubicar un móvil por número o placa"
          maxLength={20}
          className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-muted"
        />
        <Button size="sm" variant="primary" type="submit" loading={buscando} disabled={!texto.trim()}>
          Ubicar
        </Button>
      </form>

      {resultado ? (
        <div className="mt-1.5 rounded-md border border-line bg-surface p-3 shadow-md">
          <button type="button" onClick={() => setResultado(null)} aria-label="Cerrar" className="float-right -mr-1 -mt-1 rounded p-1 text-ink-muted hover:text-ink">
            <X className="size-4" />
          </button>
          {resultado === 'error' ? (
            <p className="text-base text-danger">No se pudo buscar. Intente de nuevo.</p>
          ) : !resultado.hallado ? (
            <p className="text-base text-ink-secondary">No hay un móvil con ese número o placa que haya abierto turno.</p>
          ) : (
            <Hallado key={resultado.driverId} u={resultado} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function Hallado({ u }: { u: Extract<Ubicacion, { hallado: true }> }) {
  // La ficha es de Flota: sin ese permiso no se ofrece (03/12/2026).
  const verFicha = usePuede()('flota.ver');
  /*
   * El mismo color que en el mapa de Operación (03/12/2026): verde libre,
   * azul en camino, morado en el lugar, petróleo en curso, gris en pausa.
   * Antes salía azul siempre que estuviera en vivo, también estando libre.
   * Si no es en vivo, gris: no se sabe en qué está ahora.
   */
  const color = u.enVivo && u.enTurno
    ? variableDelTaxi(u.estado as DriverStatus, u.carrera?.status as RideStatus | undefined)
    : '--estado-pausa';
  const marcas = useMemo<MarcaDelMapa[]>(
    () => (u.ubicacion ? [{ lat: u.ubicacion.lat, lng: u.ubicacion.lng, letra: u.movil ?? '', color }] : []),
    [u, color],
  );
  const vieja = u.ubicacion ? Date.now() - Date.parse(u.ubicacion.at) > 90_000 : false;
  return (
    <div className="space-y-2">
      <div>
        <p className="flex items-center gap-2 text-base font-semibold text-ink">
          <span
            aria-hidden
            className={cn('size-3 shrink-0 rounded-full', !(u.enVivo && u.enTurno) && 'border-2 bg-transparent')}
            style={u.enVivo && u.enTurno ? { background: `var(${color})` } : { borderColor: `var(${color})` }}
          />
          <span>
            {u.movil ? `Móvil ${u.movil} · ` : ''}
            <span className="font-mono">{u.placa}</span>
          </span>
        </p>
        <p className="text-caption text-ink-secondary">
          {u.conductor} · {u.enTurno ? (DRIVER_STATUS_LABEL[u.estado as DriverStatus] ?? u.estado) : 'Fuera de turno'}
        </p>
      </div>

      {u.carrera ? (
        <p className="text-caption text-ink-secondary">
          En la carrera <span className="font-mono">{u.carrera.code}</span> ({RIDE_STATUS_LABEL[u.carrera.status as RideStatus] ?? u.carrera.status}): {u.carrera.pickupText}
          {u.carrera.dropoffText ? ` → ${u.carrera.dropoffText}` : ''}
        </p>
      ) : null}

      {!u.ubicacion ? (
        <p className="text-base text-ink-muted">{u.enTurno ? 'Está en turno pero todavía no ha mandado ubicación.' : 'No hay ubicaciones guardadas de este móvil.'}</p>
      ) : (
        <>
          {u.enVivo && !vieja ? (
            <p className="text-caption font-medium text-[var(--estado-disponible-ink)]">En vivo · {formatRelative(u.ubicacion.at)}</p>
          ) : u.enVivo ? (
            <p className="rounded border border-line bg-surface-sunk px-2 py-1 text-caption text-ink">
              Está en turno, pero su última ubicación es de {formatRelative(u.ubicacion.at)} ({formatTime(u.ubicacion.at)}): puede haberse movido.
            </p>
          ) : (
            <p className="rounded border border-line bg-surface-sunk px-2 py-1 text-caption text-ink">
              No es en vivo. Última ubicación conocida: {formatDateTime(u.ubicacion.at)}, cuando estaba en turno. La consulta quedó en la auditoría.
            </p>
          )}
          <MapaDeRecorrido puntos={[]} tramos={[]} marcas={marcas} className="h-44" />
        </>
      )}

      {verFicha ? (
        <Link to={`/conductores/${u.driverId}`} className="inline-block text-caption font-medium text-brand-ink hover:underline">
          Ver su ficha y sus turnos
        </Link>
      ) : null}
    </div>
  );
}
