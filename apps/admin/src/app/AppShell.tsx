import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import {
  CirclePlus,
  Ban,
  BarChart3,
  BellRing,
  CalendarClock,
  CarFront,
  CircleDot,
  Headset,
  LayoutGrid,
  LogOut,
  type LucideIcon,
  Map,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Route as RouteIcon,
  ServerCog,
  Smartphone,
  Users,
  TriangleAlert,
  WifiOff,
  X,
  MessageSquare,
} from 'lucide-react';
import { WAHA_STATUS_LABEL, WAHA_STATUS_TONE, formatTime, type Permiso, type StatusTone } from '@tax/shared';
import { Banner, Button, LiveDot, StatusPill, cn, spring, transition, useToast } from '@tax/ui';
import { actions, leerLive, useLive, type AlertaRecibida } from '../live/store';
import { ApiError, api } from '../api/client';
import { Emergencias } from '../components/Emergencias';
import { usePuede, useSesion } from '../api/queries';
import { useAlLlegarMensaje, useConversaciones } from '../api/mensajes';
import { useAgenda } from '../api/documentos';
import { CambiarClave } from '../components/CambiarClave';
import { EVENTO_DE_FOCO } from '../pages/NuevaCarrera';
import { GeocodificadorCaido, IndicadorDeDirecciones } from '../components/Geocodificador';
import { SeVaSolo } from '../components/SeVaSolo';
import logo from '../assets/logo-sogataxi.png';

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  /**
   * Se enseña si el rol tiene alguno de estos. Sin lista, todos lo ven: solo
   * Operación y Carreras, la base de cualquier cuenta (03/12/2026).
   */
  permisos?: Permiso[];
}

const NAV: NavItem[] = [
  { to: '/', label: 'Operación', icon: LayoutGrid, end: true },
  { to: '/carreras', label: 'Carreras', icon: RouteIcon },
  { to: '/nueva', label: 'Nueva carrera', icon: CirclePlus, permisos: ['carreras.crear'] },
  // Flota se partió en dos (05/12/2026): cada uno con su lista y su ficha.
  { to: '/conductores', label: 'Conductores', icon: Users, permisos: ['flota.ver'] },
  { to: '/vehiculos', label: 'Vehículos', icon: CarFront, permisos: ['flota.ver'] },
  { to: '/mensajes', label: 'Mensajes', icon: MessageSquare, permisos: ['mensajes.conductores'] },
  { to: '/zonas', label: 'Despacho y zonas', icon: Map, permisos: ['zonas.ver'] },
  { to: '/documentos', label: 'Documentos', icon: BellRing, permisos: ['documentos.ver'] },
  { to: '/reportes', label: 'Reportes', icon: BarChart3, permisos: ['reportes.ver'] },
  { to: '/operadoras', label: 'Operadoras', icon: Headset, permisos: ['operadoras.ver'] },
  {
    to: '/sistema',
    label: 'Sistema',
    icon: ServerCog,
    // Las mismas que abren alguna pestaña de Sistema (03/12/2026): faltaban
    // Conexiones (`sistema.tecnico`) y Datos personales (`clientes.datos`).
    permisos: ['usuarios.gestionar', 'roles.gestionar', 'sistema.tecnico', 'auditoria.ver', 'clientes.datos'],
  },
];

const TITLES: Record<string, string> = {
  '/': 'Operación',
  '/carreras': 'Carreras',
  '/nueva': 'Nueva carrera',
  '/conductores': 'Conductores',
  '/vehiculos': 'Vehículos',
  '/zonas': 'Despacho y zonas',
  '/documentos': 'Documentos',
  '/reportes': 'Reportes',
  '/operadoras': 'Operadoras',
  '/mensajes': 'Mensajes',
  '/sistema': 'Sistema',
};

/** Menos de 768 px de ancho: celular, o tableta de pie. */
function usePantallaEstrecha(): boolean {
  const consulta = '(max-width: 767px)';
  const [estrecha, setEstrecha] = useState(() => typeof window !== 'undefined' && window.matchMedia(consulta).matches);
  useEffect(() => {
    const mq = window.matchMedia(consulta);
    const alCambiar = () => setEstrecha(mq.matches);
    alCambiar();
    mq.addEventListener('change', alCambiar);
    return () => mq.removeEventListener('change', alCambiar);
  }, []);
  return estrecha;
}

export function AppShell({ children, userName }: { children: ReactNode; userName: string }) {
  const [collapsed, setCollapsed] = useState(false);
  const location = useLocation();
  /*
   * En «Nueva carrera» el menú se recoge a íconos (29/11/2026): ahí el ancho
   * es del formulario y del mapa. Al salir vuelve a como estaba; si la
   * operadora lo abre a mano estando ahí, se respeta.
   */
  const enNueva = location.pathname === '/nueva';
  /*
   * En celular o tableta de pie pasa lo mismo en todas las páginas
   * (11/12/2026): el menú abierto se comía la pantalla. Arranca en íconos y,
   * si se abre, se vuelve a recoger al cambiar de página.
   */
  const estrecha = usePantallaEstrecha();
  const recogerSolo = enNueva || estrecha;
  const [abiertoEnNueva, setAbiertoEnNueva] = useState(false);
  useEffect(() => {
    if (!enNueva || estrecha) setAbiertoEnNueva(false);
  }, [enNueva, estrecha, location.pathname]);
  const recogido = recogerSolo ? !abiertoEnNueva : collapsed;
  const connected = useLive((s) => s.connected);
  const unassigned = useLive((s) => s.rides.filter((r) => r.status === 'UNASSIGNED').length);
  const pending = useLive((s) => s.rides.filter((r) => r.status === 'PENDING' || r.status === 'NOTIFIED').length);

  /*
   * Los avisos rojos se pueden quitar (26/11/2026): tapaban la pantalla
   * mientras la operadora atendía otra cosa. Desde el 03/12/2026 además se
   * quitan solos a los 4 segundos (`SeVaSolo`). Quitarlos no los apaga para
   * siempre: vuelven si la situación empeora o se repite.
   *  - «Sin conexión»: vuelve en la siguiente caída.
   *  - «Sin asignar»: vuelve cuando hay más carreras sin asignar que las que
   *    había al quitarlo.
   */
  const [sinConexionOculto, setSinConexionOculto] = useState(false);
  useEffect(() => {
    if (connected) setSinConexionOculto(false);
  }, [connected]);
  // Con unos segundos de espera (15/12/2026): al abrir el panel salía siempre,
  // mientras conectaba por primera vez.
  const [caida, setCaida] = useState(false);
  useEffect(() => {
    if (connected) {
      setCaida(false);
      return;
    }
    const espera = window.setTimeout(() => setCaida(true), 4000);
    return () => window.clearTimeout(espera);
  }, [connected]);
  const [sinAsignarVistas, setSinAsignarVistas] = useState(0);
  useEffect(() => {
    // Si bajan, el listón baja con ellas: la próxima que quede sin asignar avisa.
    if (unassigned < sinAsignarVistas) setSinAsignarVistas(unassigned);
  }, [unassigned, sinAsignarVistas]);

  const title = TITLES[`/${location.pathname.split('/')[1] ?? ''}`] ?? TITLES[location.pathname] ?? 'Operación';

  return (
    <div className="flex h-dvh overflow-hidden bg-canvas">
      <Sidebar
        collapsed={recogido}
        onToggle={() => (recogerSolo ? setAbiertoEnNueva((a) => !a) : setCollapsed((c) => !c))}
        pending={pending}
        sinTaxi={unassigned}
        userName={userName}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* La emergencia va encima de todo, en cualquier página (pantalla 8). */}
        <Emergencias />
        <TopBar title={title} />

        <AnimatePresence>
          {caida && !sinConexionOculto ? (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={transition.base}
              className="overflow-hidden px-5"
            >
              <SeVaSolo alCerrar={() => setSinConexionOculto(true)}>
                <Banner
                  tone="critical"
                  icon={<WifiOff className="size-4" />}
                  className="mt-3"
                  action={<QuitarAviso onClick={() => setSinConexionOculto(true)} />}
                >
                  {/* No hay cola de acciones (03/12/2026): decir que se reintentan era falso. */}
                  Sin conexión con el servidor. Lo que haga ahora no se guarda; espere a que vuelva la conexión.
                </Banner>
              </SeVaSolo>
            </motion.div>
          ) : null}
        </AnimatePresence>

        {/*
         * Flota sobre la pantalla (03/12/2026): antes empujaba todo hacia
         * abajo justo cuando la operadora iba a tocar algo. El número rojo de
         * «Carreras» en el menú se queda mientras haya alguna sin taxi.
         */}
        <AnimatePresence>
          {unassigned > sinAsignarVistas ? (
            <motion.div
              key="sin-taxi"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={transition.base}
              className="absolute right-5 top-[4.25rem] z-40 w-[min(22rem,calc(100%-2.5rem))]"
            >
              {/* `key`: si suben mientras se ve, vuelve a contar los 4 segundos. */}
              <SeVaSolo key={unassigned} alCerrar={() => setSinAsignarVistas(unassigned)}>
                <div
                  role="alert"
                  className="rounded-lg border-2 border-[var(--danger-fill)] bg-surface-raised p-3 shadow-lg"
                >
                  <div className="flex items-start gap-2">
                    <CircleDot className="mt-0.5 size-4 shrink-0 text-danger" />
                    <div className="min-w-0 flex-1">
                      <p className="text-base font-semibold text-danger">
                        {unassigned} {unassigned === 1 ? 'carrera sin taxi' : 'carreras sin taxi'}
                      </p>
                      <p className="text-caption text-ink-secondary">Nadie la aceptó.</p>
                      <NavLink
                        to="/carreras"
                        onClick={() => setSinAsignarVistas(unassigned)}
                        className="mt-1 inline-block text-caption font-medium text-ink underline underline-offset-2"
                      >
                        Ver carreras
                      </NavLink>
                    </div>
                    <QuitarAviso onClick={() => setSinAsignarVistas(unassigned)} />
                  </div>
                </div>
              </SeVaSolo>
            </motion.div>
          ) : null}
        </AnimatePresence>

        <ErrorDeCarga />
        <LineasCaidas />
        <GeocodificadorCaido />
        <AvisosSueltos />

        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- avisos --- */

/** La X de un aviso: lo quita de la pantalla hasta que la situación cambie. */
function QuitarAviso({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Quitar este aviso"
      title="Quitar este aviso"
      className="grid size-8 shrink-0 place-items-center rounded-md transition-colors duration-150 hover:bg-black/15 focus-visible:outline-2 focus-visible:outline-current"
    >
      <X className="size-4" />
    </button>
  );
}

/**
 * La carga del estado en vivo falló (03/12/2026). `state.error` se llenaba y
 * nadie lo mostraba: con la carga caída, el tablero decía «Nada pendiente» y
 * parecía que no había carreras. No se quita solo: mientras no carguen los
 * datos, la oficina tiene que saberlo.
 */
function ErrorDeCarga() {
  const error = useLive((s) => s.error);
  const [reintentando, setReintentando] = useState(false);
  if (!error) return null;
  return (
    <div className="px-5 pt-3">
      <Banner
        tone="critical"
        icon={<TriangleAlert className="size-4" />}
        action={
          <Button
            size="sm"
            loading={reintentando}
            onClick={() => {
              setReintentando(true);
              void actions.reintentar().finally(() => setReintentando(false));
            }}
          >
            Reintentar
          </Button>
        }
      >
        <span className="font-medium">No se pudieron cargar los datos del panel.</span> Lo que ve puede estar
        incompleto o viejo ({error}).
      </Banner>
    </div>
  );
}

/**
 * Una o más líneas de WhatsApp que no atienden. La caída suena una vez
 * (`sonarAlarma`) y el letrero se quita solo a los 4 segundos (03/12/2026);
 * vuelve si cae otra línea. El estado de cada una sigue en Sistema.
 */
function LineasCaidas() {
  const sesiones = useLive((s) => s.wahaSessions);
  const caidas = sesiones.filter((sesion) => !sesion.connected);
  const huella = caidas.map((sesion) => sesion.id).sort().join('|');
  const [quitado, setQuitado] = useState('');
  // Todas arriba: si la misma vuelve a caer, el letrero vuelve a salir (24/12/2026).
  useEffect(() => {
    if (huella === '') setQuitado('');
  }, [huella]);
  // El estado de las líneas está en Sistema › Conexiones, que pide
  // `sistema.tecnico`: sin él, el enlace llevaba a una pestaña que no ve
  // (03/12/2026).
  const verLineas = usePuede()('sistema.tecnico');
  if (caidas.length === 0 || quitado === huella) return null;

  const [primera] = caidas;
  return (
    <SeVaSolo key={huella} className="px-5 pt-3" alCerrar={() => setQuitado(huella)}>
      <Banner
        tone="critical"
        icon={<Smartphone className="size-4" />}
        action={
          <span className="flex items-center gap-1">
            {verLineas ? (
              <NavLink to="/sistema?pestana=conexiones" className="text-caption font-medium underline underline-offset-2">
                Ver líneas
              </NavLink>
            ) : null}
            <QuitarAviso onClick={() => setQuitado(huella)} />
          </span>
        }
      >
        <span className="font-medium">
          {caidas.length === 1
            ? `La línea ${primera!.label} no está atendiendo`
            : `${caidas.length} líneas de WhatsApp no están atendiendo`}
        </span>{' '}
        ({[...new Set(caidas.map((sesion) => WAHA_STATUS_LABEL[sesion.status]))].join(', ')}). Los
        clientes que escriban a {caidas.length === 1 ? 'ese número' : 'esos números'} no reciben
        respuesta.
      </Banner>
    </SeVaSolo>
  );
}

const TONO_AVISO: Record<AlertaRecibida['kind'], StatusTone> = {
  no_driver: 'critical',
  line_down: 'critical',
  line_up: 'positive',
  outbox_stuck: 'warning',
  driver_no_gps: 'warning',
  // El cliente se quedó sin taxi: alguien tiene que llamarlo o pedirle otro.
  driver_cancelled: 'critical',
  reserva_sin_taxi: 'critical',
  reserva_tarde: 'critical',
  app_cliente_llena: 'critical',
  cliente_suspendido: 'warning',
  // Ya se está buscando otro: es para saberlo, no una urgencia.
  movil_no_tomo: 'warning',
};

/**
 * Los avisos del servidor que no tienen ya su propio letrero. La caída de una
 * línea y la carrera sin conductor no salen aquí: suenan, y su estado ya lo
 * pintan «LineasCaidas» y el letrero de carreras sin asignar. Repetirlos
 * apilaría dos letreros rojos para lo mismo.
 */
function AvisosSueltos() {
  const alerts = useLive((s) => s.alerts);
  const visibles = alerts.filter((a) => a.kind !== 'line_down' && a.kind !== 'no_driver');
  const irA = useNavigate();

  if (visibles.length === 0) return null;
  return (
    <div className="space-y-2 px-5 pt-3">
      <AnimatePresence initial={false}>
        {visibles.map((alerta) => (
          <SeVaSolo key={alerta.id} alCerrar={() => actions.dismissAlert(alerta.id)}>
            <Banner
              tone={TONO_AVISO[alerta.kind]}
              icon={
                alerta.kind === 'line_up' ? (
                  <Smartphone className="size-4" />
                ) : alerta.kind === 'driver_cancelled' ? (
                  <Ban className="size-4" />
                ) : alerta.kind === 'reserva_sin_taxi' || alerta.kind === 'reserva_tarde' ? (
                  <CalendarClock className="size-4" />
                ) : (
                  <CircleDot className="size-4" />
                )
              }
              action={
                <span className="flex items-center gap-1">
                  {(alerta.kind === 'reserva_sin_taxi' || alerta.kind === 'reserva_tarde' || alerta.kind === 'movil_no_tomo' || alerta.kind === 'cliente_suspendido') &&
                  alerta.rideId ? (
                    <button
                      type="button"
                      onClick={() => {
                        actions.dismissAlert(alerta.id);
                        irA(`/carreras/${alerta.rideId}`);
                      }}
                      className="text-caption font-medium underline underline-offset-2"
                    >
                      {alerta.kind === 'movil_no_tomo' || alerta.kind === 'cliente_suspendido' ? 'Ver la carrera' : 'Ver la reserva'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    aria-label="Cerrar aviso"
                    onClick={() => actions.dismissAlert(alerta.id)}
                    className="rounded p-0.5 opacity-70 hover:opacity-100"
                  >
                    <X className="size-3.5" />
                  </button>
                </span>
              }
            >
              {alerta.message} <time className="tnum text-caption opacity-80">{formatTime(new Date(alerta.at))}</time>
            </Banner>
          </SeVaSolo>
        ))}
      </AnimatePresence>
    </div>
  );
}

/* ----------------------------------------------------------- barra lateral --- */

function Sidebar({
  collapsed,
  onToggle,
  pending,
  sinTaxi,
  userName,
}: {
  collapsed: boolean;
  onToggle: () => void;
  pending: number;
  /** Carreras sin taxi: número rojo en «Carreras» mientras haya alguna. */
  sinTaxi: number;
  userName: string;
}) {
  const puede = usePuede();
  const rol = useSesion().data?.user.roleName;
  // El número del menú: solo lo vencido, que es lo que no puede esperar.
  // El número rojo cuenta solo lo ya vencido, que es lo que pide acción; lo que
  // está por vencer se ve al entrar. Si la oficina apagó su aviso, no sale.
  const agenda = useAgenda(puede('documentos.ver')).data;
  const avisosUrgentes = agenda?.reglas.avisarALaOficina === false ? 0 : (agenda?.resumen.vencidos ?? 0);
  // Mensajes de conductores sin leer (02/12/2026), y un aviso en pantalla
  // cuando llega uno: un «estoy varado» no puede depender de que alguien
  // tenga abierta la sección.
  const verMensajes = puede('mensajes.conductores');
  const mensajesSinLeer = (useConversaciones(verMensajes).data?.conversaciones ?? []).reduce(
    (n, c) => n + c.sinLeer,
    0,
  );
  const avisos = useToast();
  const irA = useNavigate();
  useAlLlegarMensaje((driverId) => {
    if (!verMensajes || window.location.pathname === '/mensajes') return;
    // Se lee al llegar el mensaje: suscrita, la barra se volvía a dibujar con cada movimiento de los taxis.
    const d = leerLive().drivers.find((x) => x.id === driverId);
    avisos.push({
      tone: 'info',
      title: d ? `Mensaje de ${d.name}` : 'Mensaje de un conductor',
      action: { label: 'Abrir', onClick: () => irA(`/mensajes?c=${driverId}`) },
    });
  });
  const initials = userName
    .split(' ')
    .slice(0, 2)
    .map((part) => part[0] ?? '')
    .join('')
    .toUpperCase();

  return (
    <motion.aside
      animate={{ width: collapsed ? 60 : 228 }}
      transition={spring.gentle}
      className="flex shrink-0 flex-col border-r border-transparent bg-ink"
    >
      <div
        className={cn(
          'franja-marca flex h-14 items-center gap-2.5 px-3',
          collapsed && 'justify-center px-0',
        )}
      >
        <Logo />
        <AnimatePresence initial={false}>
          {!collapsed ? (
            <motion.div
              initial={{ opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -4 }}
              transition={transition.fast}
              className="min-w-0"
            >
              <p className="truncate text-base font-semibold tracking-[-0.01em] text-on-ink">SOGATAXI</p>
              <p className="truncate text-micro text-on-ink-muted">Panel de oficina</p>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      {/* En pantallas bajas se desplaza: las últimas secciones quedaban sin poder tocarse (15/12/2026). */}
      <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
        {NAV.filter((item) => !item.permisos || item.permisos.some(puede)).map((item) => (
          <SidebarLink
            key={item.to}
            item={item}
            collapsed={collapsed}
            alerta={item.to === '/carreras' && sinTaxi > 0 ? sinTaxi : undefined}
            badge={
              item.to === '/carreras' && pending > 0
                ? pending
                : item.to === '/documentos' && avisosUrgentes > 0
                  ? avisosUrgentes
                  : item.to === '/mensajes' && mensajesSinLeer > 0
                    ? mensajesSinLeer
                    : undefined
            }
          />
        ))}
      </nav>

      <div
        className={cn(
          'border-t border-on-ink-muted/25 p-2',
          collapsed && 'flex flex-col items-center',
        )}
      >
        <button
          onClick={onToggle}
          aria-label={collapsed ? 'Expandir menú' : 'Contraer menú'}
          title={collapsed ? 'Expandir menú' : 'Contraer menú'}
          className={cn(
            'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-caption text-on-ink-muted',
            'transition-colors duration-150 ease-[var(--ease-standard)] hover:bg-on-ink/10 hover:text-on-ink',
            collapsed && 'w-8 justify-center px-0',
          )}
        >
          {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
          {!collapsed ? <span>Contraer</span> : null}
        </button>

        <div className={cn('mt-1 flex items-center gap-2 rounded-md px-2 py-1.5', collapsed && 'px-0')}>
          <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand text-micro font-semibold text-on-brand">
            {initials}
          </div>
          {!collapsed ? (
            <div className="min-w-0 flex-1">
              <p className="truncate text-caption font-medium text-on-ink" title={rol}>
                {userName}
                {rol ? <span className="font-normal text-on-ink-muted"> · {rol}</span> : null}
              </p>
              <div className="flex items-center gap-2">
                <CambiarClave />
              </div>
            </div>
          ) : null}
        </div>

        {/* Cerrar sesión aparte, a todo el ancho y en rojo: es la salida y se
            tiene que encontrar sin buscarla. Contraída, solo el icono. */}
        <button
          type="button"
          onClick={() => {
            void api
              .post('/v1/auth/logout')
              .then(() => window.location.reload())
              .catch((causa: unknown) => {
                // Sin internet la sesión sigue abierta en el servidor: hay que decirlo (15/12/2026).
                if (causa instanceof ApiError && causa.status === 401) window.location.reload();
                else
                  avisos.push({
                    tone: 'critical',
                    title: 'No se pudo cerrar la sesión',
                    description: 'Revise la conexión y vuelva a intentarlo: la sesión sigue abierta.',
                  });
              });
          }}
          aria-label="Cerrar sesión"
          title={collapsed ? 'Cerrar sesión' : undefined}
          className={cn(
            'mt-2 flex h-9 w-full items-center justify-center gap-2 rounded-md border border-on-ink-muted/60 text-caption font-semibold text-on-ink',
            'transition-colors duration-150 ease-[var(--ease-standard)] hover:bg-on-ink/10',
            collapsed && 'w-8 px-0',
          )}
        >
          <LogOut className="size-4 shrink-0" />
          {!collapsed ? <span>Cerrar sesión</span> : null}
        </button>
      </div>
    </motion.aside>
  );
}

function SidebarLink({
  item,
  collapsed,
  badge,
  alerta,
}: {
  item: NavItem;
  collapsed: boolean;
  badge?: number;
  /** En rojo: algo que hay que atender (carreras sin taxi). */
  alerta?: number;
}) {
  const Icon = item.icon;

  return (
    <NavLink to={item.to} end={item.end} title={collapsed ? item.label : undefined}>
      {({ isActive }) => (
        <span
          className={cn(
            'relative flex h-9 items-center gap-2.5 rounded-md px-2.5 text-base',
            'transition-colors duration-150 ease-[var(--ease-standard)]',
            isActive
              ? 'font-bold text-on-brand'
              : 'font-medium text-on-ink hover:bg-on-ink/10',
            collapsed && 'justify-center px-0',
          )}
        >
          {/* Un solo fondo que viaja entre secciones: el cambio se lee como
              movimiento, no como dos parpadeos. */}
          {isActive ? (
            <motion.span
              layoutId="nav-active"
              transition={spring.indicator}
              className="absolute inset-0 rounded-md bg-brand"
            />
          ) : null}
          <Icon
            className={cn('relative size-4 shrink-0', isActive ? 'text-on-brand' : 'text-on-ink-muted')}
          />
          {!collapsed ? <span className="relative truncate">{item.label}</span> : null}
          {!collapsed && badge ? (
            <span
              className={cn(
                'relative ml-auto tnum rounded-full px-1.5 text-micro font-semibold',
                isActive ? 'bg-ink text-brand' : 'bg-on-ink/15 text-on-ink',
              )}
            >
              {badge}
            </span>
          ) : null}
          {alerta ? (
            <span
              title={`${alerta} sin taxi`}
              className={cn(
                'relative tnum rounded-full bg-[var(--danger-fill)] px-1.5 text-micro font-semibold text-on-accent',
                badge ? 'ml-1' : 'ml-auto',
                collapsed && 'absolute -right-0.5 -top-0.5 ml-0 min-w-4 px-1 text-center',
              )}
            >
              {alerta}
            </span>
          ) : null}
        </span>
      )}
    </NavLink>
  );
}

/**
 * El logo oficial a 38 px sobre un círculo blanco. El archivo mide 256 px
 * (es el mismo del acceso), así que sigue nítido en pantallas de densidad 3.
 */
function Logo() {
  return (
    <img
      src={logo}
      alt="Logo SOGATAXI S.A."
      width={38}
      height={38}
      className="size-[38px] shrink-0 rounded-full bg-surface"
    />
  );
}

/* ------------------------------------------------------------ barra superior --- */

function TopBar({ title }: { title: string }) {
  const [now, setNow] = useState(() => new Date());
  const connected = useLive((s) => s.connected);
  const wahaSessions = useLive((s) => s.wahaSessions);

  /*
   * «Nueva carrera» es una sección propia (29/11/2026): es lo que más usa la
   * oficina —cada llamada es una carrera—. Con F2 se llega desde cualquier
   * parte sin soltar el teclado, que es como se atiende el teléfono; estando
   * ya ahí, F2 devuelve el cursor al celular para la siguiente llamada.
   */
  const puede = usePuede();
  const puedeCrear = puede('carreras.crear');
  const navigate = useNavigate();
  const location = useLocation();
  const enNueva = location.pathname === '/nueva';
  const irANueva = () => {
    if (enNueva) window.dispatchEvent(new Event(EVENTO_DE_FOCO));
    else navigate('/nueva');
  };
  useEffect(() => {
    if (!puedeCrear) return;
    const alPulsar = (e: KeyboardEvent) => {
      if (e.key !== 'F2' || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault();
      irANueva();
    };
    window.addEventListener('keydown', alPulsar);
    return () => window.removeEventListener('keydown', alPulsar);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [puedeCrear, enNueva]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-transparent bg-brand px-3 sm:gap-4 sm:px-5">
      <div className="flex min-w-0 items-baseline gap-3">
        <h1 className="truncate text-title font-semibold text-on-brand">{title}</h1>
        <span className="hidden text-caption text-on-brand-muted sm:inline">
          Sogamoso · <time className="tnum">{formatTime(now)}</time>
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {puedeCrear && !enNueva ? (
          <>
            <button
              type="button"
              onClick={irANueva}
              title="Registrar la carrera de un cliente que llamó (F2)"
              className="flex items-center gap-1.5 rounded-md bg-on-brand px-3 py-1.5 text-base font-semibold text-brand shadow-sm transition-transform duration-150 hover:scale-[1.03] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-on-brand"
            >
              <Plus className="size-4" />
              <span className="hidden sm:inline">Nueva carrera</span>
              <span className="sm:hidden">Nueva</span>
              <kbd className="ml-1 hidden rounded border border-current px-1 text-micro font-medium opacity-70 sm:inline">F2</kbd>
            </button>
          </>
        ) : null}
        <div className="hidden items-center gap-1.5 lg:flex">
          {wahaSessions.map((session) => (
            <StatusPill
              key={session.id}
              tone={WAHA_STATUS_TONE[session.status]}
              live={session.status === 'working'}
              inverse
            >
              {session.label} · {WAHA_STATUS_LABEL[session.status]}
            </StatusPill>
          ))}
          <IndicadorDeDirecciones />
        </div>

        {/* Sobre el amarillo: borde y texto en tinta, y el punto en el verde
            de la franja. Si se cae, píldora blanca con rojo. */}
        {connected ? (
          <span className="flex items-center gap-1.5 rounded-md border border-on-brand px-2 py-1 text-micro font-semibold text-on-brand">
            <LiveDot live className="[--tone-solid:var(--ink)]" />
            En vivo
          </span>
        ) : (
          <span className="tone-critical flex items-center gap-1.5 rounded-md border border-transparent bg-surface px-2 py-1 text-micro text-[var(--tone-ink)]">
            <LiveDot tone="critical" />
            Reconectando
          </span>
        )}
      </div>
    </header>
  );
}
