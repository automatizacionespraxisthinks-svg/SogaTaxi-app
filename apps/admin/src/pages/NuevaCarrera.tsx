import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  Loader2,
  MapPin,
  Plus,
  Radar,
  UserCheck,
} from 'lucide-react';
import type { Place, Point, Ride, RideStatus, Servicio, VehicleType } from '@tax/shared';
import {
  MAX_CARRERAS_ACTIVAS,
  MEDIOS_DE_PAGO,
  MEDIO_DE_PAGO_LABEL,
  RESERVA_ANTICIPACION_MAXIMA,
  RESERVA_ANTICIPACION_MIN,
  RESERVA_ANTICIPACION_MINIMA,
  RESERVA_MAX_DIAS,
  RIDE_STATUS_LABEL,
  RIDE_STATUS_TONE,
  SERVICIOS,
  VEHICLE_TYPES,
  VEHICLE_TYPE_LABEL,
  buscarLugar,
  claveDeLugar,
  conductorPuede,
  crearCarreraOficinaSchema,
  diaLocal,
  esPuntoSinNombre,
  estimateEtaMinutes,
  formatRelative,
  haversineKm,
  lanzamientoDeReserva,
  normalizarParaBuscar,
  resumenDeExigencias,
  telefonoColombiano,
  tieneNomenclatura,
  ETAPA_DE_BUSQUEDA_LABEL,
} from '@tax/shared';
import { Button, Input, Select, StatusPill, Textarea, cn, useToast } from '@tax/ui';
import { AvisoAlSalir } from '../components/AvisoAlSalir';
import { ApiError, api } from '../api/client';
import { toRideDetail, type ApiRideDetail } from '../api/mappers';
import { usePlaces, usePuede } from '../api/queries';
import { cuandoEs, elDiaALas, instanteDe } from '../api/reservas';
import { ListaRapida, useListaRapida, type OpcionRapida } from '../components/ListaRapida';
import { MapaDeCarrera } from '../components/MapaDeCarrera';
import { BotonRelanzar } from '../components/BotonRelanzar';
import { NotaDelCliente, type NotaGuardada } from '../components/NotaDelCliente';
import { leerCoordenadas } from '../components/SelectorDePunto';
import { leerLive, useLive } from '../live/store';
import { sinSeparar } from '../api/texto';
import { movilDe, rotulo } from '../map/taxis';

/**
 * Nueva carrera, como sección propia (29/11/2026).
 *
 * Es la pantalla que más usa la oficina: cada llamada es una carrera. Hasta
 * aquí era una ventana sobre el panel que, al crear, se quedaba mostrando el
 * seguimiento y había que cerrarla para atender la siguiente llamada. Ahora:
 *
 *  - Tres pasos con letra grande, en el orden en que se le pregunta al
 *    cliente: celular, dirección, pago. En una llamada normal solo se
 *    escriben el celular y la dirección.
 *  - Al dar Enter la carrera se crea, el formulario queda limpio para la
 *    siguiente llamada y la carrera baja a «Pendientes suyas», donde se ve
 *    qué taxi la toma. Ahí solo queda lo que pide atención.
 *  - Si el celular ya tiene una carrera en curso, se muestra esa carrera en
 *    vez del formulario: es la llamada de «¿dónde está mi taxi?».
 *  - El mapa responde una sola pregunta: qué taxi libre está más cerca y en
 *    cuánto llega.
 *  - Abajo, la frase para confirmarle al cliente, junto al botón.
 *
 * Todo con el teclado: Tab pasa de campo, Enter crea, Esc limpia, F2 vuelve
 * al celular, Alt+1…4 elige el medio de pago. En el nombre y en la dirección,
 * ↓ ↑ y Enter escogen entre los últimos de ese celular (01/01/2027).
 */

/** En los botones no cabe «Cables de inicio». */
const SERVICIO_CORTO: Record<Servicio, string> = { mascotas: 'Mascota', licorera: 'Licorera', cables: 'Cables' };

const GRANDE = 'h-12 px-3 text-xl font-semibold';
const MEDIANO = 'h-11 px-3 text-lg';

/** El evento con que la barra de arriba (F2) devuelve el cursor al celular. */
export const EVENTO_DE_FOCO = 'nueva-carrera:foco';

interface Recogida {
  texto: string;
  referencia: string | null;
  punto: Point | null;
  veces: number;
}

interface CarreraActiva {
  id: string;
  code: string;
  status: RideStatus;
  recogida: string;
  driverId: string | null;
  etaMinutes: number | null;
  creada: string;
}

interface ClienteConocido {
  nombre: string | null;
  /** Las reservas que tiene esperando su hora. */
  reservas?: { id: string; code: string; recogida: string; para: string }[];
  nota?: NotaGuardada | null;
  /** A nombre de quiénes ha pedido ese celular. Ausente si la API todavía no se ha actualizado. */
  nombres?: { nombre: string; ultima: string | null }[];
  recogidas: Recogida[];
  carreras?: number;
  canceladas?: number;
  activas?: CarreraActiva[];
}

/** Lo que se ofrece bajo la dirección: una recogida anterior o un lugar del catálogo. */
type Sugerencia =
  | { clase: 'reciente'; clave: string; texto: string; detalle: string; recogida: Recogida }
  | { clase: 'lugar'; clave: string; texto: string; detalle: string; lugar: Place };

interface Pendiente {
  id: string;
  code: string;
  /** Cuándo se creó, para contar los segundos de búsqueda. */
  at: number;
}

/** «45» es el móvil «045» (15/12/2026): la operadora no escribe el cero. */
const mismoMovil = (movil: string | null | undefined, escrito: string): boolean =>
  Boolean(movil) && (movil === escrito || (/^\d+$/.test(movil!) && /^\d+$/.test(escrito) && Number(movil) === Number(escrito)));

/** Los últimos lugares que se ofrecen de una vez; los de más atrás salen al escribir. */
const LUGARES_A_LA_VISTA = 4;

/** «hoy», «ayer», «hace 3 días», «hace 2 semanas»: cuándo se pidió a ese nombre. */
function haceCuanto(iso: string | null): string {
  if (!iso) return '';
  const dias = Math.round((Date.parse(diaLocal(new Date())) - Date.parse(diaLocal(new Date(iso)))) / 86_400_000);
  if (dias <= 0) return 'hoy';
  if (dias === 1) return 'ayer';
  if (dias < 7) return `hace ${dias} días`;
  if (dias < 30) return dias < 14 ? 'hace 1 semana' : `hace ${Math.floor(dias / 7)} semanas`;
  if (dias < 365) return dias < 60 ? 'hace 1 mes' : `hace ${Math.floor(dias / 30)} meses`;
  return 'hace más de un año';
}

const LLAVE_DE_PENDIENTES = 'nueva-carrera:pendientes';

/** Las de esta sesión del navegador: sobreviven a cambiar de pestaña del panel. */
function leerPendientes(): Pendiente[] {
  try {
    const guardadas = JSON.parse(sessionStorage.getItem(LLAVE_DE_PENDIENTES) ?? '[]') as Pendiente[];
    // Lo de hace más de dos horas ya no es de esta tanda de llamadas.
    return Array.isArray(guardadas) ? guardadas.filter((p) => p?.id && Date.now() - p.at < 2 * 3_600_000) : [];
  } catch {
    return [];
  }
}

/** Un paso del formulario: su número (o el visto), la pregunta y los campos. */
function Paso({
  numero,
  listo,
  actual,
  children,
}: {
  numero: number;
  listo: boolean;
  actual: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        'grid grid-cols-[2rem_minmax(0,1fr)] gap-3 border-b border-line px-4 py-3 last:border-b-0',
        'transition-colors duration-150',
        actual && 'bg-accent-soft/40',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-8 items-center justify-center rounded-full text-base font-bold',
          listo
            ? 'bg-ink text-on-ink'
            : actual
              ? 'border-2 border-ink bg-brand text-on-brand'
              : 'border-2 border-line-strong bg-surface text-ink-muted',
        )}
      >
        {listo ? <Check className="size-4" strokeWidth={3} /> : numero}
      </span>
      <div className="min-w-0 space-y-2.5">{children}</div>
    </section>
  );
}

function Pregunta({ children, lado }: { children: ReactNode; lado?: ReactNode }) {
  return (
    <p className="mb-1 flex items-center justify-between gap-3 text-base font-semibold text-ink-secondary">
      <span className="shrink-0 whitespace-nowrap">{children}</span>
      {lado ? <span className="min-w-0 truncate font-medium text-ink">{lado}</span> : null}
    </p>
  );
}

/**
 * El ejemplo de un campo, debajo y en pequeño, solo mientras está vacío
 * (30/11/2026). Antes iba dentro del campo, en letra grande, y las operadoras
 * creían que ya estaba lleno.
 */
function Ejemplo({ children, visible }: { children: ReactNode; visible: boolean }) {
  return visible ? <p className="mt-0.5 text-caption text-ink-muted">Ejemplo: {children}</p> : null;
}

/** Varias opciones a la vista, una elegida: se cambia con un clic o con las flechas. */
function Opciones<T extends string>({
  nombre,
  valor,
  onCambiar,
  opciones,
  deADos = false,
}: {
  nombre: string;
  valor: T;
  onCambiar: (valor: T) => void;
  opciones: { valor: T; texto: string; icono?: ReactNode }[];
  /** En el celular, de a dos por fila: cuatro en una sola se cortaban. */
  deADos?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={nombre} className={cn('gap-2', deADos ? 'grid grid-cols-2 sm:flex' : 'flex')}>
      {opciones.map((o) => {
        const elegida = o.valor === valor;
        return (
          <label
            key={o.valor}
            className={cn(
              'flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md border-2 px-2 text-base font-semibold transition-colors duration-150',
              'has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-accent-soft',
              elegida
                ? 'border-ink bg-ink text-on-ink'
                : 'border-line bg-surface text-ink-secondary hover:border-line-strong',
            )}
          >
            <input
              type="radio"
              name={nombre}
              className="sr-only"
              checked={elegida}
              onChange={() => onCambiar(o.valor)}
            />
            {o.icono}
            <span className="truncate">{o.texto}</span>
          </label>
        );
      })}
    </div>
  );
}

function distancia(km: number): string {
  return km < 1 ? `${Math.round(km * 100) * 10} m` : `${km.toFixed(1).replace('.', ',')} km`;
}

/** Lo que tarda un taxi en llegar, por línea recta y el factor del casco urbano. */
function minutos(km: number): string {
  const m = estimateEtaMinutes(km, 1.3);
  return m === 1 ? '1 min' : `${m} min`;
}

export function NuevaCarrera() {
  const toast = useToast();
  const navigate = useNavigate();
  /*
   * La página NO lee la flota entera (14/12/2026): cada tanda de posiciones
   * de los taxis (hasta 2,5 por segundo) volvía a dibujar todo el
   * formulario, y la tecla que caía en ese momento se veía tarde. La flota
   * la leen solo el mapa (`MapaConElMasCercano`) y las piezas que muestran
   * un taxi.
   */
  const { data: lugares = [] } = usePlaces();
  const puedeDespachar = usePuede()('carreras.despachar');

  const [telefono, setTelefono] = useState('');
  const [nombre, setNombre] = useState('');
  const [direccion, setDireccion] = useState('');
  const [referencia, setReferencia] = useState('');
  /** El punto que alguien puso a propósito: en el mapa, pegado o de una recogida anterior. */
  const [punto, setPunto] = useState<Point | undefined>();
  /**
   * La dirección que se llenó sola al marcar el punto en el mapa
   * (30/11/2026); `null` si la escribió la operadora. Mientras el campo siga
   * igual a este texto, mover el punto la actualiza y quitarlo la borra.
   */
  const [direccionDelMapa, setDireccionDelMapa] = useState<string | null>(null);
  /** El punto lo puso la operadora con un clic en el mapa. */
  const [puntoDelMapa, setPuntoDelMapa] = useState(false);
  /** El municipio del punto, si cae fuera de donde se recoge (Sogamoso, Nobsa, Nazareth, Firavitoba, Tibasosa, Corrales y Monguí). */
  const [puntoFuera, setPuntoFuera] = useState<string | null>(null);
  /** Para descartar la respuesta de un punto que ya se movió. */
  const consultaDelPunto = useRef(0);
  /** La operadora corrigió la dirección que llenó el mapa: ya es suya. */
  const [direccionCorregida, setDireccionCorregida] = useState(false);
  const [destino, setDestino] = useState('');
  const [pasajeros, setPasajeros] = useState('1');
  const [tipo, setTipo] = useState<VehicleType>('sedan');
  const [cantidad, setCantidad] = useState('1');
  const [pago, setPago] = useState<(typeof MEDIOS_DE_PAGO)[number]>('efectivo');
  /** `normal` es una carrera corriente; lo demás, un servicio que no presta cualquiera. */
  const [servicio, setServicio] = useState<Servicio | 'normal'>('normal');
  const [notas, setNotas] = useState('');
  /** El móvil al que la operadora quiere mandarla directo; vacío, al más cercano. */
  const [movilPedido, setMovilPedido] = useState('');
  const [masOpciones, setMasOpciones] = useState(false);
  /** El cliente ya tiene una carrera y la operadora decidió pedirle otra. */
  const [otroTaxi, setOtroTaxi] = useState(false);
  /** Reserva (02/12/2026): para ya, o para un día y una hora. */
  const [cuando, setCuando] = useState<'ahora' | 'reservar'>('ahora');
  const [diaReserva, setDiaReserva] = useState(() => diaLocal(new Date()));
  const [horaReserva, setHoraReserva] = useState('');
  const [anticipacion, setAnticipacion] = useState(String(RESERVA_ANTICIPACION_MIN));
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  /** Las que esta operadora acaba de crear y todavía piden atención. */
  const [pendientes, setPendientes] = useState<Pendiente[]>(leerPendientes);

  useEffect(() => {
    try {
      sessionStorage.setItem(LLAVE_DE_PENDIENTES, JSON.stringify(pendientes));
    } catch {
      // Sin almacenamiento, la lista dura lo que dure la página.
    }
  }, [pendientes]);
  const quitarPendiente = (id: string) => setPendientes((lista) => lista.filter((p) => p.id !== id));

  const campoTelefono = useRef<HTMLInputElement>(null);
  const campoNombre = useRef<HTMLInputElement>(null);
  const campoDireccion = useRef<HTMLInputElement>(null);
  const campoReferencia = useRef<HTMLInputElement>(null);

  /*
   * Los avisos salen encima de la barra de abajo (24/12/2026): «Carrera
   * creada» tapaba «Crear carrera» cuatro segundos, justo cuando entra la
   * llamada siguiente.
   */
  const pie = useRef<HTMLElement>(null);
  useEffect(() => {
    const barra = pie.current;
    if (!barra) return;
    const raiz = document.documentElement;
    const medir = () => raiz.style.setProperty('--avisos-abajo', `${barra.offsetHeight}px`);
    medir();
    const ojo = new ResizeObserver(medir);
    ojo.observe(barra);
    return () => {
      ojo.disconnect();
      raiz.style.removeProperty('--avisos-abajo');
    };
  }, []);

  const nombreTocado = useRef(false);
  /** El nombre que se rellenó solo, para quitarlo si el teléfono cambia. */
  const nombrePuesto = useRef<string | null>(null);
  /** Escribiendo un nombre, la lista se filtra; recién llegada al campo, salen los cinco. */
  const [escribiendoNombre, setEscribiendoNombre] = useState(false);
  /** La referencia que se llenó sola y de qué lugar es: se cambia con la dirección; la que escribió la operadora, no. */
  const referenciaPuesta = useRef<{ lugar: string; texto: string } | null>(null);

  /*
   * La misma clave mientras el pedido no cambie ni salga bien (03/12/2026):
   * un reintento tras perder la respuesta devuelve la carrera ya creada, no
   * otra. Solo unos minutos y hasta limpiar el formulario: el mismo pedido
   * horas después es otra carrera y no puede recibir la vieja.
   */
  const claveDeAlta = useRef<{ clave: string; pedido: string; desde: number } | null>(null);

  const reiniciar = () => {
    claveDeAlta.current = null;
    setTelefono('');
    setNombre('');
    setDireccion('');
    setReferencia('');
    setPunto(undefined);
    olvidarElMapa();
    setDestino('');
    setPasajeros('1');
    setTipo('sedan');
    setCantidad('1');
    setPago('efectivo');
    setServicio('normal');
    setNotas('');
    setMovilPedido('');
    setMasOpciones(false);
    setOtroTaxi(false);
    setCuando('ahora');
    setDiaReserva(diaLocal(new Date()));
    setHoraReserva('');
    setAnticipacion(String(RESERVA_ANTICIPACION_MIN));
    setError(null);
    nombreTocado.current = false;
    nombrePuesto.current = null;
    referenciaPuesta.current = null;
    setEscribiendoNombre(false);
    // Las listas del cliente anterior no quedan abiertas.
    listaDeNombres.cerrar();
    listaDeLugares.cerrar();
    window.setTimeout(() => campoTelefono.current?.focus(), 30);
  };

  // F2 desde la barra de arriba: el cursor vuelve al celular.
  useEffect(() => {
    const enfocar = () => {
      campoTelefono.current?.focus();
      campoTelefono.current?.select();
    };
    window.addEventListener(EVENTO_DE_FOCO, enfocar);
    return () => window.removeEventListener(EVENTO_DE_FOCO, enfocar);
  }, []);

  /* ------------------------------------------------- el cliente que llama */

  const telefonoNormalizado = telefono.trim() ? telefonoColombiano(telefono) : '';
  const telefonoCompleto = /^\+57\d{10}$/.test(telefonoNormalizado);
  const [cliente, setCliente] = useState<ClienteConocido | null>(null);
  /** Sube cada vez que hay que volver a preguntar por el cliente (tras crear o relanzar). */
  const [consulta, setConsulta] = useState(0);
  /**
   * La nota de la oficina sobre este cliente (02/12/2026): lo que hay
   * escrito, lo último guardado y de qué celular es lo escrito.
   */
  const [nota, setNota] = useState('');
  const [notaGuardada, setNotaGuardada] = useState<NotaGuardada | null>(null);
  const [guardandoNota, setGuardandoNota] = useState(false);
  const notaDe = useRef('');
  const avisoDeCliente = useRef(0);
  /** De qué celular ya se sabe qué nota tiene: sin eso, escribir una borraría la anterior sin verla (24/12/2026). */
  const clienteLeido = useRef('');

  useEffect(() => {
    setCliente(null);
    setOtroTaxi(false);
    const puesto = nombrePuesto.current;
    if (puesto !== null) {
      nombrePuesto.current = null;
      setNombre((actual) => (actual === puesto ? '' : actual));
    }
    // Otro celular es otro cliente: lo escrito para el anterior no se arrastra.
    if (notaDe.current !== telefonoNormalizado) {
      notaDe.current = telefonoNormalizado;
      setNota('');
      setNotaGuardada(null);
    }
    if (!telefonoCompleto) return;
    let vivo = true;
    const espera = window.setTimeout(() => {
      api
        .post<{ cliente: ClienteConocido | null }>('/v1/admin/rides/cliente', { telefono: telefonoNormalizado })
        .then((r) => {
          if (!vivo) return;
          clienteLeido.current = telefonoNormalizado;
          if (!r.cliente) return;
          setCliente(r.cliente);
          const guardada = r.cliente.nota ?? null;
          setNotaGuardada(guardada);
          // Si la operadora ya iba escribiendo, no se le pisa.
          setNota((escrita) => (escrita.trim() ? escrita : (guardada?.texto ?? '')));
          // El nombre se pone solo si la operadora no escribió otro.
          if (r.cliente.nombre && !nombreTocado.current) {
            nombrePuesto.current = r.cliente.nombre;
            setNombre(r.cliente.nombre);
            // Si el cursor ya estaba ahí, queda seleccionado: lo que escriba lo reemplaza.
            if (document.activeElement === campoNombre.current) window.setTimeout(() => campoNombre.current?.select(), 0);
          }
        })
        .catch(() => {
          // Antes callaba y la pantalla quedaba como «cliente nuevo» (14/12/2026).
          // Una vez por minuto: corrigiendo dígitos sin internet no se apilan.
          if (vivo && Date.now() - avisoDeCliente.current > 60_000) {
            avisoDeCliente.current = Date.now();
            toast.push({
              tone: 'warning',
              title: 'No se pudo consultar al cliente',
              description: 'Puede crear la carrera igual. Revise la conexión.',
            });
          }
        });
    }, 250);
    return () => {
      vivo = false;
      window.clearTimeout(espera);
    };
  }, [telefonoCompleto, telefonoNormalizado, consulta]);

  /*
   * Sus carreras en curso, con el estado en vivo (15/12/2026): quedaban como
   * estaban al marcar el celular, y se le decía «buscando taxi» a un cliente
   * que ya lo tenía, o «ya tiene una carrera» cuando ya había terminado.
   */
  const alMarcar = cliente?.activas ?? [];
  const huellaDeActivas = useLive((s) =>
    alMarcar
      .map((a) => {
        const r = s.rides.find((x) => x.id === a.id);
        return r ? `${r.status}|${r.driverId ?? ''}|${r.etaMinutes ?? ''}` : '';
      })
      .join(';'),
  );
  const activas = useMemo(
    () =>
      alMarcar.flatMap((a, i) => {
        const [status, driverId, eta] = (huellaDeActivas.split(';')[i] ?? '').split('|');
        if (!status) return [a];
        if (status === 'COMPLETED' || status === 'CANCELLED') return [];
        return [{ ...a, status: status as RideStatus, driverId: driverId || null, etaMinutes: eta ? Number(eta) : null }];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cliente, huellaDeActivas],
  );
  /** Con una carrera en curso se muestra esa carrera, no el formulario. */
  const mostrandoActiva = activas.length > 0 && !otroTaxi;

  /* -------------------------------------------------------- la dirección */

  // Lo mismo que hará la API con la dirección: si nombra un lugar del
  // catálogo, el taxi va a ese punto. Se avisa antes de enviar.
  const lugar = useMemo(
    () => (direccion.trim().length >= 3 ? buscarLugar(direccion, lugares) : null),
    [direccion, lugares],
  );
  const conNomenclatura = tieneNomenclatura(direccion);
  const hayLugar = Boolean(lugar);

  /** Lo que respondió Google para la dirección que hay escrita ahora. */
  const [google, setGoogle] = useState<{ texto: string; punto: Point | null; direccion: string | null } | null>(null);
  const [buscandoEnGoogle, setBuscandoEnGoogle] = useState(false);
  /*
   * Lo ya preguntado, por texto (14/12/2026): borrar una letra y volver a
   * escribirla, o volver a una dirección de hace un momento, no repite la
   * consulta (cada una tarda y le cuesta a la empresa).
   */
  const yaUbicadas = useRef(new Map<string, { punto: Point | null; direccion: string | null; en: number }>());
  useEffect(() => {
    const texto = direccion.trim();
    // Terminada en «#», «-» o «No.» todavía la están escribiendo.
    // Sin nomenclatura se pregunta por los sitios comprobados («Altos del Zohar»), si no es un lugar del catálogo.
    if (punto || (conNomenclatura ? texto.length < 8 : hayLugar || texto.length < 4) || /(#|-|–|\bn[o°º]\.?)$/i.test(texto)) {
      setBuscandoEnGoogle(false);
      return;
    }
    if (google?.texto === texto) {
      setBuscandoEnGoogle(false);
      return;
    }
    const sabida = yaUbicadas.current.get(texto);
    // Por dos minutos: si la oficina corrige el punto de esa dirección, se ve.
    if (sabida && Date.now() - sabida.en < 2 * 60_000) {
      setGoogle({ texto, punto: sabida.punto, direccion: sabida.direccion });
      setBuscandoEnGoogle(false);
      return;
    }
    let vivo = true;
    // La consulta vieja se corta: si aún no salió, no sale; si ya salió, no se espera.
    const corte = new AbortController();
    setBuscandoEnGoogle(true);
    // Se espera a que deje de escribir: cada consulta nueva le cuesta a la empresa.
    const espera = window.setTimeout(() => {
      api
        .post<{ hallada: { point: Point; direccion: string } | null }>('/v1/admin/rides/ubicar', { text: texto }, undefined, corte.signal)
        .then((r) => {
          const hallada = { punto: r.hallada?.point ?? null, direccion: r.hallada?.direccion ?? null };
          // Solo se recuerda lo hallado: «no hallada» puede ser Google caído un momento.
          if (hallada.punto) {
            if (yaUbicadas.current.size > 200) yaUbicadas.current.clear();
            yaUbicadas.current.set(texto, { ...hallada, en: Date.now() });
          }
          if (vivo) setGoogle({ texto, ...hallada });
        })
        .catch(() => {
          if (vivo) setGoogle({ texto, punto: null, direccion: null });
        })
        .finally(() => {
          if (vivo) setBuscandoEnGoogle(false);
        });
    }, 700);
    return () => {
      vivo = false;
      window.clearTimeout(espera);
      corte.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direccion, punto, conNomenclatura, hayLugar]);

  const deGoogle = google && google.texto === direccion.trim() ? google : null;
  // El mismo orden que usa la API: con nomenclatura manda Google; sin ella, el catálogo y después los sitios comprobados.
  const deducido: { punto: Point; origen: 'catalogo' | 'google' } | null = conNomenclatura
    ? deGoogle?.punto
      ? { punto: deGoogle.punto, origen: 'google' }
      : lugar
        ? { punto: lugar.lugar.point, origen: 'catalogo' }
        : null
    : lugar
      ? { punto: lugar.lugar.point, origen: 'catalogo' }
      : deGoogle?.punto
        ? { punto: deGoogle.punto, origen: 'google' }
        : null;
  const puntoEnElMapa = punto ?? deducido?.punto;
  /*
   * El mapa va aparte y en `memo` (14/12/2026): recibe el punto por sus
   * coordenadas y el clic por referencia, así escribir el nombre o la
   * referencia no lo vuelve a dibujar.
   */
  const latMapa = puntoEnElMapa?.lat;
  const lngMapa = puntoEnElMapa?.lng;
  const puntoMapa = useMemo<Point | undefined>(
    () => (latMapa === undefined || lngMapa === undefined ? undefined : { lat: latMapa, lng: lngMapa }),
    [latMapa, lngMapa],
  );

  /* ---------------------------- los últimos nombres de ese celular */

  const nombres = useMemo(() => {
    const todos = cliente?.nombres ?? [];
    const buscado = escribiendoNombre ? normalizarParaBuscar(nombre) : '';
    const filtrados = buscado ? todos.filter((n) => buscado.split(' ').every((p) => normalizarParaBuscar(n.nombre).includes(p))) : todos;
    // Si el único es el que ya está puesto, no hay nada que escoger.
    const puesto = normalizarParaBuscar(nombre);
    return filtrados.some((n) => normalizarParaBuscar(n.nombre) !== puesto) ? filtrados : [];
  }, [cliente, nombre, escribiendoNombre]);
  const listaDeNombres = useListaRapida({
    cuantas: nombres.length,
    // Marcado el que ya está puesto: un Enter lo deja y pasa a la dirección.
    inicial: escribiendoNombre ? -1 : nombre.trim() ? nombres.findIndex((n) => normalizarParaBuscar(n.nombre) === normalizarParaBuscar(nombre)) : 0,
    alEscoger: (i, conTab) => {
      const escogido = nombres[i]!.nombre;
      setNombre(escogido);
      // Es de este celular: si el celular cambia, se va con él.
      nombrePuesto.current = escogido;
      nombreTocado.current = false;
      setEscribiendoNombre(false);
      if (!conTab) campoDireccion.current?.focus();
    },
  });

  /* Una sola lista: primero lo que ese cliente ya pidió, luego el catálogo. */
  const recogidas = useMemo(() => (cliente?.recogidas ?? []).map((r) => ({ ...r, lugar: claveDeLugar(r.texto) })), [cliente]);
  const sugerencias = useMemo<Sugerencia[]>(() => {
    const buscado = normalizarParaBuscar(direccion);
    const palabras = buscado.split(' ').filter(Boolean);
    const coincide = (texto: string) => {
      const t = normalizarParaBuscar(texto);
      return palabras.every((p) => t.includes(p));
    };
    // «cl 11» también encuentra «Calle 11».
    const comoLugar = claveDeLugar(direccion).split(' ').filter(Boolean);
    const recientes: Sugerencia[] = recogidas
      .filter((r) => palabras.length === 0 || coincide(r.texto) || comoLugar.every((p) => r.lugar.includes(p)))
      .slice(0, LUGARES_A_LA_VISTA)
      .map((r) => ({
        clase: 'reciente',
        clave: r.lugar,
        texto: r.texto,
        detalle: [r.referencia, r.veces === 1 ? '1 vez' : `${r.veces} veces`].filter(Boolean).join(' · '),
        recogida: r,
      }));
    const delCatalogo: Sugerencia[] =
      palabras.length === 0 || buscado.length < 2
        ? []
        : lugares
            .filter((l) => coincide(l.name) || l.aliases.some(coincide))
            .sort((a, b) => b.uses - a.uses)
            .slice(0, 6)
            .map((l) => ({ clase: 'lugar', clave: l.id, texto: l.name, detalle: 'Lugar del catálogo', lugar: l }));
    return [...recientes, ...delCatalogo];
  }, [direccion, recogidas, lugares]);
  const listaDeLugares = useListaRapida({
    cuantas: sugerencias.length,
    // Con el campo vacío el Enter pone el último lugar; con algo escrito, crea la carrera.
    inicial: direccion.trim() ? -1 : 0,
    alEscoger: (i) => elegir(sugerencias[i]!),
  });

  /*
   * La referencia va con su dirección (01/01/2027): al escoger o escribir una
   * que ese celular ya usó se llena la suya, y al cambiar de dirección se va.
   * Lo que escribió la operadora no se toca.
   */
  useEffect(() => {
    const puesta = referenciaPuesta.current;
    if (referencia.trim() && referencia !== puesta?.texto) return;
    const lugar = claveDeLugar(direccion);
    // La de un punto sin nombre se puso al escogerlo de la lista: se queda mientras siga escogido.
    if (puesta?.lugar === lugar && esPuntoSinNombre(lugar) && recogidas.some((r) => r.lugar === lugar)) return;
    // «Punto marcado en el mapa» no dice cuál: la de otro punto no le sirve.
    const suya = (lugar && !esPuntoSinNombre(lugar) && recogidas.find((r) => r.lugar === lugar)?.referencia) || '';
    referenciaPuesta.current = suya ? { lugar, texto: suya } : null;
    if (suya !== referencia) setReferencia(suya);
    // Solo al cambiar la dirección o el cliente: borrarla a mano la deja borrada.
  }, [direccion, recogidas]);

  /** Lo que se sabe del punto marcado en el mapa deja de valer. */
  function olvidarElMapa() {
    consultaDelPunto.current += 1;
    setDireccionDelMapa(null);
    setDireccionCorregida(false);
    setPuntoDelMapa(false);
    setPuntoFuera(null);
  }

  /**
   * Un clic en el mapa fija el punto. Si la operadora no ha escrito la
   * dirección (o la que hay salió del mapa), se llena con la que dice el
   * mapa para ese punto, «Cerca de Cra. 11 #14-20». Si ya escribió una, se
   * respeta: es lo que dijo el cliente, y el punto solo afina a dónde va.
   */
  const marcarEnElMapa = (p: Point) => {
    setPunto(p);
    setPuntoDelMapa(true);
    setPuntoFuera(null);
    const delMapa = direccionDelMapa !== null && direccion === direccionDelMapa && !direccionCorregida;
    if (direccion.trim() && !delMapa) return;
    const consulta = (consultaDelPunto.current += 1);
    const poner = (texto: string) => {
      if (consulta !== consultaDelPunto.current) return;
      setDireccion(texto);
      setDireccionDelMapa(texto);
    };
    poner('Punto marcado en el mapa');
    api
      .post<{ direccion: string | null; fuera: string | null }>('/v1/admin/rides/direccion-de-punto', { point: p })
      .then((r) => {
        if (consulta !== consultaDelPunto.current) return;
        if (r.fuera) setPuntoFuera(r.fuera);
        if (r.direccion) poner(`Cerca de ${r.direccion}`);
      })
      .catch(() => {
        // El punto sí quedó marcado: solo falta el texto, que la operadora puede escribir.
        if (consulta === consultaDelPunto.current)
          toast.push({ tone: 'warning', title: 'No se pudo leer la dirección de ese punto', description: 'El punto quedó marcado; escriba la dirección.' });
      });
  };

  const marcarRef = useRef(marcarEnElMapa);
  marcarRef.current = marcarEnElMapa;
  const alMarcarEnElMapa = useCallback((p: Point) => marcarRef.current(p), []);

  /** Quitar el punto: la dirección que salió del mapa se va con él; la escrita se queda. */
  const quitarPunto = () => {
    if (direccionDelMapa !== null && direccion === direccionDelMapa && !direccionCorregida) setDireccion('');
    setPunto(undefined);
    olvidarElMapa();
  };

  const elegir = (s: Sugerencia) => {
    olvidarElMapa();
    setDireccion(s.texto);
    if (s.clase === 'reciente') {
      // Aquí y no en el efecto: la de un punto sin nombre es la de ESE punto.
      if (!referencia.trim() || referencia === referenciaPuesta.current?.texto) {
        const suya = s.recogida.referencia ?? '';
        referenciaPuesta.current = suya ? { lugar: claveDeLugar(s.texto), texto: suya } : null;
        setReferencia(suya);
      }
      setPunto(s.recogida.punto ?? undefined);
    } else {
      setPunto(undefined);
    }
  };

  const alEscribirDireccion = (valor: string) => {
    // Pegar un enlace de Google Maps o unas coordenadas pone el punto, no texto.
    const pegado = leerCoordenadas(valor);
    if (pegado) {
      // Vale como un clic en el mapa (15/12/2026): se conserva al escribir la
      // dirección. Antes la primera letra lo borraba.
      olvidarElMapa();
      marcarEnElMapa(pegado);
      return;
    }
    setDireccion(valor);
    /*
     * Si cambia la dirección, el punto que venía con la anterior ya no vale
     * (el de una recogida anterior o el de un enlace pegado). Salvo el que
     * la operadora marcó con un clic en el mapa: lo puso a propósito y se
     * conserva mientras corrige el texto. Borrar el campo entero lo quita.
     */
    if (!puntoDelMapa || valor.trim() === '') {
      setPunto(undefined);
      olvidarElMapa();
    } else if (direccionDelMapa !== null) {
      // Ya no es «la del mapa» tal cual: es su corrección.
      setDireccionDelMapa(valor);
      setDireccionCorregida(true);
    }
    listaDeLugares.abrir();
  };

  /* ------------------------------------------------ el taxi más cercano */

  const exigencias = { medioPago: pago, servicio: servicio === 'normal' ? null : servicio };
  const queExige = resumenDeExigencias(exigencias);


  /** El conductor del móvil que se escribió en «Un móvil en particular». */
  // Una reserva va al taxi más cercano a su hora: no se le fija móvil.
  const reservando = cuando === 'reservar';
  const movilBuscado = puedeDespachar && !reservando ? movilPedido.trim() : '';
  /*
   * Solo el id de ese taxi: con él la página no se redibuja cada vez que el
   * taxi se mueve, solo si aparece, sale de turno o es otro. Sus datos se
   * leen al dibujar.
   */
  const idDelMovil = useLive((s) =>
    movilBuscado
      ? (s.drivers.find((d) => d.status !== 'OFF_SHIFT' && (mismoMovil(movilDe(d), movilBuscado) || sinSeparar(d.vehicle.plate) === sinSeparar(movilBuscado)))?.id ?? null)
      : null,
  );
  const conductorDelMovil = idDelMovil ? leerLive().drivers.find((d) => d.id === idDelMovil) : undefined;
  /** Lo llenado en «Más opciones», para verlo con el panel cerrado: «destino · 2 taxis · notas». */
  const resumenDeOpciones = [
    destino.trim() ? 'destino' : '',
    Number(cantidad) > 1 ? `${cantidad} taxis` : '',
    movilBuscado ? `móvil ${movilBuscado}` : '',
    Number(pasajeros) > 1 ? `${pasajeros} pasajeros` : '',
    tipo !== 'sedan' ? VEHICLE_TYPE_LABEL[tipo].toLowerCase() : '',
    notas.trim() ? 'notas' : '',
  ]
    .filter(Boolean)
    .join(' · ');

  /* ------------------------------------------------------------- guardar */

  const pedido = {
    customerPhone: telefono,
    customerName: nombre,
    pickup: {
      text: direccion.trim(),
      reference: referencia.trim() || undefined,
      point: punto,
    },
    dropoff: destino.trim() ? { text: destino.trim() } : undefined,
    vehicleType: tipo,
    passengers: pasajeros,
    cantidad,
    pagoElectronico: pago !== 'efectivo',
    medioPago: pago,
    servicio: servicio === 'normal' ? undefined : servicio,
    notes: notas.trim() || undefined,
    // «Un móvil en particular»: se le ofrece primero solo a él, y la tiene que aceptar (27/12/2026).
    movil: conductorDelMovil?.id,
    ...(otroTaxi && activas.length > 0 ? { otroTaxi: activas.length } : {}),
  };

  /*
   * Con una reserva a medio llenar, la pantalla se repasa cada segundo
   * (14/12/2026): «esa hora ya está muy cerca» depende del reloj, no solo de
   * lo que se escribe, y la página ya no se redibuja con la flota.
   */
  const [, setRelojDeReserva] = useState(0);
  useEffect(() => {
    if (!reservando) return;
    const reloj = window.setInterval(() => setRelojDeReserva((n) => n + 1), 1_000);
    return () => window.clearInterval(reloj);
  }, [reservando]);

  /* Reserva: el instante, cuándo sale a buscar taxi y lo que no se puede. */
  const paraCuando = reservando ? instanteDe(diaReserva, horaReserva) : null;
  const minutosAntes = Number(anticipacion);
  const anticipacionValida =
    Number.isInteger(minutosAntes) && minutosAntes >= RESERVA_ANTICIPACION_MINIMA && minutosAntes <= RESERVA_ANTICIPACION_MAXIMA;
  const saleALas = paraCuando && anticipacionValida ? lanzamientoDeReserva(paraCuando, minutosAntes) : null;
  const faltaEnLaReserva = !reservando
    ? null
    : !paraCuando
      ? 'Reserva: falta el día o la hora de recogida'
      : !anticipacionValida
        ? `Reserva: el taxi se busca entre ${RESERVA_ANTICIPACION_MINIMA} y ${RESERVA_ANTICIPACION_MAXIMA} minutos antes`
        : saleALas!.getTime() < Date.now() + 60_000
          ? new Date(paraCuando).getTime() < Date.now()
            ? 'Reserva: esa hora ya pasó. ¿Es para mañana?'
            : 'Reserva: esa hora ya está muy cerca. Créela para ahora, o baje los minutos de anticipación'
          : new Date(paraCuando).getTime() > Date.now() + RESERVA_MAX_DIAS * 86_400_000
            ? `Reserva: se puede reservar hasta con ${RESERVA_MAX_DIAS} días de anticipación`
            : null;

  const validacion = crearCarreraOficinaSchema.safeParse(
    reservando && paraCuando && anticipacionValida
      ? { ...pedido, reserva: { para: paraCuando, anticipacionMin: minutosAntes } }
      : pedido,
  );

  // Si ya se empezó a llenar y falta algo, se dice qué: con el botón apagado
  // y sin explicación, la operadora no sabía por qué no podía crearla.
  const empezado = Boolean(telefono.trim() || nombre.trim() || direccion.trim());
  const CAMPO: Record<string, string> = {
    customerPhone: 'Celular',
    customerName: 'Nombre',
    pickup: 'Dirección',
    dropoff: 'Destino',
    passengers: 'Pasajeros',
    cantidad: 'Taxis',
    notes: 'Notas',
  };
  const primerFallo = validacion.success ? undefined : validacion.error.issues[0];
  const campoQueFalta = primerFallo ? CAMPO[String(primerFallo.path[0])] : undefined;
  const falta =
    movilBuscado && !conductorDelMovil
      ? `El móvil ${movilBuscado} no está en turno: quítelo o elija otro`
      : empezado && primerFallo
        ? `${campoQueFalta ? `${campoQueFalta}: ` : ''}${primerFallo.message.charAt(0).toLowerCase()}${primerFallo.message.slice(1)}`
        : empezado && faltaEnLaReserva
          ? faltaEnLaReserva
          : null;
  const listo = validacion.success && !faltaEnLaReserva && !(movilBuscado && !conductorDelMovil) && !mostrandoActiva;

  // Al corregir algo, el error de antes ya no dice nada: se quita (15/12/2026).
  const huellaDelPedido = JSON.stringify([pedido, cuando, diaReserva, horaReserva, anticipacion, movilPedido]);
  useEffect(() => setError(null), [huellaDelPedido]);

  /** Guarda la nota del cliente por su celular; `true` si quedó guardada. */
  const guardarNota = async (telefonoDeLaNota: string, texto: string, avisar: boolean): Promise<boolean> => {
    setGuardandoNota(true);
    try {
      const r = await api.put<{ nota: NotaGuardada | null }>('/v1/admin/rides/cliente/nota', {
        telefono: telefonoDeLaNota,
        nota: texto,
      });
      // Solo se refleja si la pantalla sigue en ese mismo cliente.
      if (notaDe.current === telefonoDeLaNota) {
        setNotaGuardada(r.nota);
        setNota(r.nota?.texto ?? '');
      }
      if (avisar) toast.push({ tone: 'positive', title: r.nota ? 'Nota del cliente guardada' : 'Nota del cliente borrada' });
      return true;
    } catch (causa) {
      toast.push({
        tone: 'critical',
        title: 'No se pudo guardar la nota del cliente',
        description: causa instanceof ApiError ? causa.message : 'Revise la conexión y vuelva a intentarlo.',
      });
      return false;
    } finally {
      setGuardandoNota(false);
    }
  };

  /*
   * Un doble Enter no crea dos carreras ni dos reservas (03/12/2026): el
   * segundo llega antes de que `guardando` se pinte, así que se corta con una
   * referencia, como en el acceso.
   */
  const creando = useRef(false);
  /*
   * Cada creación que termina suma una vuelta; al dibujarse, se suelta
   * `creando`. Va con un contador y no con `guardando`: si la petición
   * fallara antes de dibujarse «guardando», ese valor no cambiaría y
   * `creando` quedaría trabado.
   */
  const [vueltasDeCrear, setVueltasDeCrear] = useState(0);
  useEffect(() => {
    creando.current = false;
  }, [vueltasDeCrear]);

  const guardar = async () => {
    if (creando.current) return;
    if (!validacion.success || !listo || guardando) {
      if (falta) setError(falta);
      return;
    }
    creando.current = true;
    // Si falla, el cursor vuelve a donde estaba para reintentar con Enter.
    const donde = document.activeElement;
    setGuardando(true);
    setError(null);
    // Se marca al llegar la respuesta: un fallo después no es «no se pudo crear».
    let creadaYa = false;
    try {
      const creada = await api.post<{
        id?: string;
        code?: string;
        rides?: { id: string; code: string }[];
      }>('/v1/admin/rides', validacion.data, (() => {
        const pedido = JSON.stringify(validacion.data);
        const previa = claveDeAlta.current;
        if (!previa || previa.pedido !== pedido || Date.now() - previa.desde > 5 * 60_000) {
          claveDeAlta.current = { clave: crypto.randomUUID(), pedido, desde: Date.now() };
        } else {
          // Los cinco minutos cuentan desde el último intento, no del primero.
          previa.desde = Date.now();
        }
        return claveDeAlta.current!.clave;
      })());
      claveDeAlta.current = null;
      creadaYa = true;
      const lista = creada.rides?.length ? creada.rides : creada.id ? [{ id: creada.id, code: creada.code ?? '' }] : [];
      const movilEscogido = conductorDelMovil;
      const quien = nombre.trim();
      const reservadaPara = reservando ? paraCuando : null;
      const saldra = saleALas;
      // Una nota escrita y sin guardar no se pierde al crear la carrera.
      if (nota.trim() !== (notaGuardada?.texto ?? '')) {
        if (clienteLeido.current === telefonoNormalizado) void guardarNota(telefonoNormalizado, nota, false);
        else toast.push({ tone: 'warning', title: 'La nota no se guardó', description: 'No se pudo leer si el cliente ya tenía una. Escriba el celular otra vez y guárdela.' });
      }
      reiniciar();
      // Una reserva no busca taxi todavía: queda en Carreras → Reservas.
      if (reservadaPara && saldra) {
        setConsulta((n) => n + 1);
        toast.push({
          tone: 'positive',
          title: lista.length > 1 ? `${lista.length} reservas guardadas` : 'Reserva guardada',
          description: `${quien} · ${cuandoEs(reservadaPara)} · sale a buscar taxi sola ${elDiaALas(saldra)}`,
        });
        return;
      }
      setPendientes((antes) => [...lista.map((r) => ({ id: r.id, code: r.code, at: Date.now() })), ...antes].slice(0, 12));
      toast.push({
        tone: 'positive',
        title: lista.length > 1 ? `${lista.length} carreras creadas` : 'Carrera creada',
        description: movilEscogido ? `${quien} · se le está ofreciendo al móvil ${rotulo(movilEscogido)}` : `${quien} · ya está buscando taxi`,
      });
    } catch (causa) {
      if (creadaYa) {
        console.error('La carrera se creó, pero falló lo de después', causa);
        return;
      }
      setError(causa instanceof ApiError ? causa.message : 'No se pudo crear. Revise la conexión y vuelva a intentarlo.');
      window.setTimeout(() => (donde instanceof HTMLElement ? donde.focus() : undefined), 30);
    } finally {
      // `creando` se suelta al dibujar (efecto de abajo), no aquí: un Enter que
      // cayera antes de que se vea el formulario limpio crearía otra carrera.
      setGuardando(false);
      setVueltasDeCrear((n) => n + 1);
    }
  };

  /* ----------------------------------------------- en qué paso va --- */

  const paso1 = telefonoCompleto && nombre.trim().length >= 2;
  const paso2 = direccion.trim().length >= 3;
  const pasoActual = !paso1 ? 1 : !paso2 ? 2 : 3;

  const frase = [
    nombre.trim(),
    reservando && paraCuando ? `reserva para ${cuandoEs(paraCuando).toLowerCase()}` : '',
    direccion.trim(),
    referencia.trim(),
    pago === 'efectivo' ? 'paga en efectivo' : `paga con ${MEDIO_DE_PAGO_LABEL[pago]}`,
    servicio === 'normal' ? '' : SERVICIO_CORTO[servicio].toLowerCase(),
    Number(cantidad) > 1 ? `${cantidad} taxis` : '',
    conductorDelMovil ? `primero al móvil ${rotulo(conductorDelMovil)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      // Mientras se crea no se escribe (24/12/2026): al terminar se limpia todo,
      // y se iba también lo que ya se llevaba del cliente siguiente.
      inert={guardando}
      onKeyDown={(e) => {
        const objetivo = e.target as HTMLElement;
        // Alt+1…4: el medio de pago, sin soltar el teclado.
        if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
          const medio = MEDIOS_DE_PAGO[Number(e.key) - 1];
          if (medio) {
            e.preventDefault();
            setPago(medio);
          }
          return;
        }
        if (e.key === 'Escape' && !e.defaultPrevented && empezado) {
          e.preventDefault();
          // Mientras se crea no se limpia: si falla, lo escrito hace falta para reintentar.
          if (!creando.current) reiniciar();
          else toast.push({ tone: 'info', title: 'Se está creando la carrera', description: 'Espere a que termine para limpiar.' });
          return;
        }
        // Enter crea la carrera desde cualquier campo de una línea; en las
        // notas hace salto de línea. Si otro control ya lo usó —elegir una
        // sugerencia—, no se crea nada.
        if (e.key !== 'Enter' || e.shiftKey || e.defaultPrevented || objetivo.tagName !== 'INPUT') return;
        e.preventDefault();
        void guardar();
      }}
    >
      <AvisoAlSalir hayCambios={empezado && !guardando} />
      <div className="grid grid-cols-[minmax(0,1fr)] auto-rows-max min-h-0 flex-1 gap-4 overflow-y-auto p-4 lg:auto-rows-auto lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,44rem)_minmax(0,1fr)]">
        {/* ------------------------------------------------ los tres pasos */}
        <div className="self-start overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
          <Paso numero={1} listo={paso1} actual={pasoActual === 1}>
            <div>
              <Pregunta
                lado={
                  cliente ? (
                    <span className="inline-flex items-center gap-1.5 align-bottom">
                      <UserCheck className="size-4 shrink-0" />
                      Cliente conocido
                      {cliente.carreras ? ` · ${cliente.carreras} ${cliente.carreras === 1 ? 'carrera' : 'carreras'}` : ''}
                      {cliente.canceladas ? ` · ${cliente.canceladas} ${cliente.canceladas === 1 ? 'cancelada' : 'canceladas'}` : ''}
                    </span>
                  ) : undefined
                }
              >
                Celular y nombre del cliente
              </Pregunta>
              <div className="grid gap-2 sm:grid-cols-[13rem_minmax(0,1fr)]">
                <div>
                <Input
                  ref={campoTelefono}
                  autoFocus
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  aria-label="Celular del cliente"
                  value={telefono}
                  onChange={(e) => setTelefono(e.target.value)}
                  className={cn(GRANDE, 'tnum')}
                />
                <Ejemplo visible={!telefono}>300 123 4567</Ejemplo>
                </div>
                <div>
                <div className="relative">
                  <Input
                    ref={campoNombre}
                    value={nombre}
                    autoComplete="off"
                    role="combobox"
                    aria-label="Nombre del cliente"
                    aria-expanded={listaDeNombres.visible}
                    aria-controls="ultimos-nombres"
                    aria-autocomplete="list"
                    aria-activedescendant={listaDeNombres.visible && listaDeNombres.marcada >= 0 ? `ultimos-nombres-${listaDeNombres.marcada}` : undefined}
                    onChange={(e) => {
                      // Borrarlo entero deja que el siguiente cliente conocido lo rellene.
                      nombreTocado.current = e.target.value.trim() !== '';
                      nombrePuesto.current = null;
                      setNombre(e.target.value);
                      setEscribiendoNombre(e.target.value.trim() !== '');
                      listaDeNombres.abrir();
                    }}
                    onFocus={() => {
                      setEscribiendoNombre(false);
                      listaDeNombres.abrir();
                    }}
                    onBlur={listaDeNombres.cerrar}
                    onKeyDown={(e) => {
                      listaDeNombres.teclas(e);
                      // Sin dirección todavía no hay qué crear: el Enter pasa a ella.
                      if (e.key === 'Enter' && !e.defaultPrevented && !e.shiftKey && nombre.trim() && !direccion.trim() && campoDireccion.current) {
                        e.preventDefault();
                        campoDireccion.current.focus();
                      }
                    }}
                    className={GRANDE}
                  />
                  <ListaRapida
                    id="ultimos-nombres"
                    etiqueta="Últimos nombres de este celular"
                    opciones={nombres.map((n) => ({ clave: n.nombre, icono: 'persona', texto: n.nombre, detalle: haceCuanto(n.ultima) }) satisfies OpcionRapida)}
                    lista={listaDeNombres}
                    ayuda="↑ ↓ moverse · Enter elegir · o escriba otro nombre"
                  />
                </div>
                <Ejemplo visible={!nombre}>Marta Gómez</Ejemplo>
                </div>
              </div>
              {telefono.trim() && !telefonoCompleto ? (
                <p className="mt-1.5 text-base text-ink-muted">Son 10 dígitos y empieza por 3.</p>
              ) : null}
              {telefonoCompleto ? (
                <NotaDelCliente
                  compacta={masOpciones}
                  valor={nota}
                  guardada={notaGuardada}
                  guardando={guardandoNota}
                  onCambiar={setNota}
                  onGuardar={() => void guardarNota(telefonoNormalizado, nota, true)}
                />
              ) : null}
            </div>
          </Paso>

          {mostrandoActiva ? (
            <div className="space-y-3 border-b border-line px-4 py-4 last:border-b-0">
              {activas.map((activa) => (
                <CarreraActivaDelCliente
                  key={activa.id}
                  activa={activa}
                  driverId={activa.driverId ?? null}
                  puedeRelanzar={puedeDespachar}
                  onAbrir={() => navigate(`/carreras/${activa.id}`)}
                  onRelanzada={() => setConsulta((n) => n + 1)}
                />
              ))}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <p className="text-base text-ink-muted">Para cancelarla o cambiarla, ábrala.</p>
                <Button size="lg" onClick={() => setOtroTaxi(true)}>
                  Pedirle otro taxi más
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Paso numero={2} listo={paso2} actual={pasoActual === 2}>
                {/* Dirección y referencia en una fila (04/12/2026): todo cabe sin bajar. */}
                <div className="grid gap-3 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
                <div className="min-w-0">
                  <Pregunta>¿Dónde lo recogemos?</Pregunta>
                  <div className="relative">
                    <Input
                      ref={campoDireccion}
                      value={direccion}
                      autoComplete="off"
                      role="combobox"
                      aria-label="Dirección de recogida"
                      aria-expanded={listaDeLugares.visible}
                      aria-controls="sugerencias-de-direccion"
                      aria-autocomplete="list"
                      aria-activedescendant={listaDeLugares.visible && listaDeLugares.marcada >= 0 ? `sugerencias-de-direccion-${listaDeLugares.marcada}` : undefined}
                      onChange={(e) => alEscribirDireccion(e.target.value)}
                      onFocus={listaDeLugares.abrir}
                      // El clic en una sugerencia no quita el foco (`mousedown` lo evita).
                      onBlur={listaDeLugares.cerrar}
                      onKeyDown={(e) => {
                        listaDeLugares.teclas(e);
                        // Directo a la referencia: en medio está «Quitar» el punto, al que se llega con Mayús+Tab.
                        if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && campoReferencia.current) {
                          e.preventDefault();
                          campoReferencia.current.focus();
                        }
                      }}
                      className={GRANDE}
                    />
                    <ListaRapida
                      id="sugerencias-de-direccion"
                      etiqueta="Lugares de este celular y del catálogo"
                      opciones={sugerencias.map((s) => ({ clave: s.clave, icono: s.clase, texto: s.texto, detalle: s.detalle }) satisfies OpcionRapida)}
                      lista={listaDeLugares}
                      ayuda="↑ ↓ moverse · Enter elegir · o escriba otra dirección"
                    />
                  </div>
                  <Ejemplo visible={!direccion}>Calle 11 # 10-45, o «la terminal»</Ejemplo>
                  {/* Debajo y a todo el ancho (24/12/2026): al lado del rótulo salía cortado. */}
                  <EstadoDeLaDireccion
                    marcado={Boolean(punto)}
                    onQuitar={quitarPunto}
                    lugar={deducido?.origen === 'catalogo' ? lugar?.lugar.name : undefined}
                    google={deducido?.origen === 'google' ? deGoogle?.direccion : undefined}
                    buscando={buscandoEnGoogle}
                    sinUbicar={
                      !punto &&
                      !deducido &&
                      !buscandoEnGoogle &&
                      direccion.trim().length >= 8 &&
                      (!conNomenclatura || Boolean(deGoogle))
                    }
                  />
                  {/* De dónde salió la dirección cuando hay un punto marcado en el mapa. */}
                  {punto && direccionDelMapa !== null && direccion === direccionDelMapa && !direccionCorregida ? (
                    <p className="mt-1 text-caption font-medium text-[var(--t-warning-ink)]">
                      Dirección según el mapa. Corríjala si el cliente le dio otra.
                    </p>
                  ) : punto && puntoDelMapa && direccion.trim() ? (
                    <p className="mt-1 text-caption text-ink-muted">
                      Se respeta lo que escribió. El punto del mapa es a donde va el taxi.
                    </p>
                  ) : null}
                  {puntoFuera ? (
                    <p role="alert" className="mt-1 text-caption font-medium text-[var(--t-critical-ink)]">
                      Ese punto queda en {puntoFuera}, fuera de donde se recoge (Sogamoso, Nobsa, Nazareth, Firavitoba, Tibasosa, Corrales y Monguí): no se puede crear la carrera ahí.
                    </p>
                  ) : null}
                </div>

                <div className="min-w-0">
                  <Pregunta lado={<span className="font-normal text-ink-muted">opcional</span>}>Referencia</Pregunta>
                  <Input
                    ref={campoReferencia}
                    value={referencia}
                    autoComplete="off"
                    aria-label="Referencia"
                    onChange={(e) => setReferencia(e.target.value)}
                    className={GRANDE.replace('font-semibold', 'font-normal')}
                  />
                  <Ejemplo visible={!referencia}>portón verde, frente a la panadería</Ejemplo>
                </div>
                </div>
              </Paso>

              <Paso numero={3} listo={false} actual={pasoActual === 3}>
                {/* «Para cuándo» y «Cómo paga» en una fila (04/12/2026). */}
                <div className="grid grid-cols-[minmax(0,1fr)] gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                <div className="min-w-0">
                  <Pregunta
                    lado={
                      cliente?.reservas?.length ? (
                        <span className="font-normal text-ink-muted">
                          ya tiene {cliente.reservas.length === 1 ? 'una reserva' : `${cliente.reservas.length} reservas`}:{' '}
                          {cliente.reservas.map((r) => cuandoEs(r.para).toLowerCase()).join(', ')}
                        </span>
                      ) : undefined
                    }
                  >
                    ¿Para cuándo?
                  </Pregunta>
                  <Opciones
                    nombre="cuando"
                    valor={cuando}
                    onCambiar={setCuando}
                    opciones={[
                      { valor: 'ahora', texto: 'Ahora' },
                      { valor: 'reservar', texto: 'Reservar' },
                    ]}
                  />
                </div>
                <div className="min-w-0">
                  <Pregunta>¿Cómo paga?</Pregunta>
                  <Opciones
                    nombre="pago"
                    deADos
                    valor={pago}
                    onCambiar={setPago}
                    opciones={MEDIOS_DE_PAGO.map((m) => ({
                      valor: m,
                      // Sin dibujos (04/12/2026): en la misma fila que «¿Para
                      // cuándo?», el ícono cortaba «Efectivo» y «Reservar».
                      texto: MEDIO_DE_PAGO_LABEL[m],
                    }))}
                  />
                </div>
                </div>
                  {reservando ? (
                    <div className="rounded-md border border-line p-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)]">
                        <label className="block min-w-0">
                          <span className="mb-1 block text-caption font-medium text-ink-secondary">Día</span>
                          <Input
                            type="date"
                            value={diaReserva}
                            min={diaLocal(new Date())}
                            max={diaLocal(new Date(Date.now() + RESERVA_MAX_DIAS * 86_400_000))}
                            onChange={(e) => setDiaReserva(e.target.value)}
                            aria-label="Día de la reserva"
                            className={MEDIANO}
                          />
                        </label>
                        <label className="block min-w-0">
                          <span className="mb-1 block text-caption font-medium text-ink-secondary">Hora de recogida</span>
                          <Input
                            type="time"
                            value={horaReserva}
                            onChange={(e) => setHoraReserva(e.target.value)}
                            aria-label="Hora de recogida"
                            className={cn(MEDIANO, 'tnum')}
                          />
                        </label>
                        <label className="block min-w-0">
                          <span className="mb-1 block truncate text-caption font-medium text-ink-secondary">Buscar taxi (min antes)</span>
                          <Input
                            type="number"
                            min={RESERVA_ANTICIPACION_MINIMA}
                            max={RESERVA_ANTICIPACION_MAXIMA}
                            step={5}
                            value={anticipacion}
                            onChange={(e) => setAnticipacion(e.target.value)}
                            aria-label="Minutos antes para buscar el taxi"
                            className={cn(MEDIANO, 'tnum')}
                          />
                        </label>
                      </div>
                      <p className={cn('mt-2 text-base', faltaEnLaReserva && paraCuando ? 'font-medium text-[var(--t-critical-ink)]' : 'text-ink-muted')}>
                        {faltaEnLaReserva && paraCuando
                          ? faltaEnLaReserva.replace(/^Reserva: /, '').replace(/^./, (c) => c.toUpperCase())
                          : saleALas
                            ? `Sale a buscar taxi sola ${elDiaALas(saleALas)}, al taxi más cercano.`
                            : 'Elija el día y la hora en que el cliente necesita el taxi.'}
                      </p>
                    </div>
                  ) : null}
                <div>
                  <Pregunta lado={<span className="font-normal text-ink-muted">solo si lo pide</span>}>¿Algo especial?</Pregunta>
                  <div className="flex gap-2">
                    {SERVICIOS.map((s) => {
                      const elegido = servicio === s;
                      return (
                        <button
                          key={s}
                          type="button"
                          aria-pressed={elegido}
                          // Es de uno solo: tocar el elegido lo quita.
                          onClick={() => setServicio(elegido ? 'normal' : s)}
                          className={cn(
                            'h-11 min-w-0 flex-1 rounded-md border-2 px-2 text-base font-semibold transition-colors duration-150',
                            elegido
                              ? 'border-ink bg-ink text-on-ink'
                              : 'border-line bg-surface text-ink-secondary hover:border-line-strong',
                          )}
                        >
                          {SERVICIO_CORTO[s]}
                        </button>
                      );
                    })}
                  </div>
                  {queExige ? (
                    <p className="mt-1.5 text-base text-ink-muted">Solo se ofrece a los conductores con {queExige}.</p>
                  ) : null}
                </div>

                {/*
                  «Más opciones» (04/12/2026): la última fila, a todo el ancho.
                  Cerrada resume lo que tiene y se pone negra si hay algo; abierta
                  se despliega aquí mismo en tres filas.
                */}
                <div className={cn('overflow-hidden rounded-md border-2', masOpciones ? 'border-ink' : resumenDeOpciones ? 'border-ink' : 'border-line')}>
                  <button
                    type="button"
                    onClick={() => setMasOpciones((v) => !v)}
                    aria-expanded={masOpciones}
                    className={cn(
                      'flex h-11 w-full items-center justify-between gap-2 px-3 text-left text-base font-semibold',
                      !masOpciones && resumenDeOpciones ? 'bg-ink text-on-ink' : 'text-ink-secondary hover:bg-surface-sunk',
                    )}
                  >
                    <span className="min-w-0 truncate">
                      Más opciones
                      <span className={cn('ml-2 font-normal', !masOpciones && resumenDeOpciones ? 'text-on-ink-muted' : 'text-ink-muted')}>
                        {resumenDeOpciones ? `· ${resumenDeOpciones}` : 'destino, varios taxis, un móvil en particular'}
                      </span>
                    </span>
                    <ChevronDown className={cn('size-5 shrink-0 transition-transform', masOpciones && 'rotate-180')} />
                  </button>
                  {masOpciones ? (
                    <div className="space-y-2.5 border-t border-line p-3">
                      <div className="grid gap-3 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
                        <div className="min-w-0">
                          <Pregunta lado={<span className="font-normal text-ink-muted">si no se sabe, se toma al finalizar</span>}>
                            Destino
                          </Pregunta>
                          <Input autoFocus value={destino} onChange={(e) => setDestino(e.target.value)} aria-label="Destino" className={MEDIANO} />
                        </div>
                        {/* Escoger el móvil es despachar: pide «Relanzar y asignar». */}
                        {puedeDespachar && !reservando ? (
                          <div className="min-w-0">
                            <Pregunta
                              lado={
                                movilBuscado ? (
                                  conductorDelMovil ? (
                                    <span className="truncate">{conductorDelMovil.name}</span>
                                  ) : (
                                    <span className="truncate text-[var(--t-critical-ink)]">no está en turno</span>
                                  )
                                ) : undefined
                              }
                            >
                              {/* Rótulo corto: en dos líneas no cabía la pantalla (04/12/2026). */}
                              Móvil
                            </Pregunta>
                            <Input
                              value={movilPedido}
                              inputMode="numeric"
                              autoComplete="off"
                              placeholder="045 o placa"
                              onChange={(e) => setMovilPedido(e.target.value)}
                              aria-label="Móvil o placa"
                              className={cn(MEDIANO, 'tnum')}
                            />
                          </div>
                        ) : null}
                      </div>
                      <div className="grid gap-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(0,1fr)]">
                        <div className="min-w-0">
                          <Pregunta>¿Cuántos taxis?</Pregunta>
                          <Opciones
                            nombre="taxis"
                            valor={cantidad}
                            onCambiar={setCantidad}
                            opciones={Array.from({ length: MAX_CARRERAS_ACTIVAS }, (_, i) => ({
                              valor: String(i + 1),
                              texto: String(i + 1),
                            }))}
                          />
                        </div>
                        <div className="min-w-0">
                          <Pregunta>Pasajeros</Pregunta>
                          <div className="flex h-11 items-stretch gap-1">
                            <button
                              type="button"
                              aria-label="Un pasajero menos"
                              onClick={() => setPasajeros((p) => String(Math.max(1, (Number(p) || 1) - 1)))}
                              className="w-10 shrink-0 rounded-md border-2 border-line bg-surface text-lg font-bold text-ink hover:border-line-strong"
                            >
                              −
                            </button>
                            <Input
                              type="number"
                              min={1}
                              max={8}
                              value={pasajeros}
                              aria-label="Pasajeros"
                              onChange={(e) => setPasajeros(e.target.value)}
                              className="tnum h-11 min-w-0 px-1 text-center text-lg"
                            />
                            <button
                              type="button"
                              aria-label="Un pasajero más"
                              onClick={() => setPasajeros((p) => String(Math.min(8, (Number(p) || 0) + 1)))}
                              className="w-10 shrink-0 rounded-md border-2 border-line bg-surface text-lg font-bold text-ink hover:border-line-strong"
                            >
                              +
                            </button>
                          </div>
                        </div>
                        <div className="min-w-0">
                          <Pregunta>Vehículo</Pregunta>
                          <Select value={tipo} onChange={(e) => setTipo(e.target.value as VehicleType)} className={MEDIANO}>
                            {VEHICLE_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {VEHICLE_TYPE_LABEL[t]}
                              </option>
                            ))}
                          </Select>
                        </div>
                      </div>
                      <div>
                        <Pregunta lado={<span className="font-normal text-ink-muted">las lee en la aplicación</span>}>Notas para el conductor</Pregunta>
                        <Textarea
                          rows={notas.includes('\n') || notas.length > 70 ? 2 : 1}
                          maxLength={280}
                          value={notas}
                          onChange={(e) => setNotas(e.target.value)}
                          // `!`: el Textarea trae `min-h-20 resize-y` y lo dejaba en 80 px.
                          className="!min-h-11 !resize-none py-2 text-lg"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              </Paso>
            </>
          )}
        </div>

        {/* ------------------------------------------- el mapa y lo pendiente */}
        <div className="flex min-h-[28rem] flex-col gap-3">
          <MapaConElMasCercano
            punto={puntoMapa}
            provisional={!punto}
            onMarcar={alMarcarEnElMapa}
            pago={pago}
            servicio={servicio}
            tipo={tipo}
            reservando={reservando}
            // «Un móvil en particular»: la carrera se le ofrece primero a ese taxi.
            directoA={idDelMovil}
            // Con una carrera en curso, el que se resalta es el taxi que ya va.
            taxiQueYaVa={mostrandoActiva ? (activas.find((a) => a.driverId)?.driverId ?? null) : undefined}
          />

          {pendientes.length > 0 ? (
            <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
              <p className="bg-ink px-4 py-2 text-base font-semibold text-on-ink">Pendientes suyas</p>
              <ul>
                {pendientes.map((p) => (
                  <FilaPendiente key={p.id} pendiente={p} puedeRelanzar={puedeDespachar} onQuitar={() => quitarPendiente(p.id)} />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>

      {/* --------------------------------------- la frase y el botón */}
      <footer ref={pie} className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-2 bg-ink px-5 py-3 text-on-ink">
        <div className="min-w-0 grow basis-full md:basis-0">
          {mostrandoActiva ? (
            <p className="text-lg">
              Este cliente ya tiene {activas.length === 1 ? 'una carrera' : `${activas.length} carreras`} en curso: arriba está
              el taxi que va.
            </p>
          ) : error || falta ? (
            <p className="flex items-center gap-2 text-lg font-semibold">
              <AlertTriangle className="size-5 shrink-0 text-brand" />
              <span className="min-w-0">{error ?? falta}</span>
            </p>
          ) : empezado ? (
            <>
              <p className="text-caption text-on-ink-muted">Para confirmarle al cliente</p>
              <p className="line-clamp-2 text-lg font-semibold leading-snug" title={frase}>{frase}</p>
            </>
          ) : (
            <p className="text-base text-on-ink-muted">
              Escriba el celular y la dirección.{' '}
              <kbd className="rounded border border-current px-1.5 font-mono text-caption">Tab</kbd> pasa de campo ·{' '}
              <kbd className="rounded border border-current px-1.5 font-mono text-caption">Enter</kbd> crea ·{' '}
              <kbd className="rounded border border-current px-1.5 font-mono text-caption">Esc</kbd> limpia
            </p>
          )}
        </div>
        {empezado ? (
          <button
            type="button"
            onClick={reiniciar}
            disabled={guardando}
            className="rounded-md border border-on-ink-muted px-4 py-3 text-lg font-medium text-on-ink hover:bg-on-ink/10"
          >
            Limpiar <kbd className="ml-1 font-mono text-caption opacity-70">Esc</kbd>
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => void guardar()}
          disabled={!listo || guardando}
          className={cn(
            'flex grow items-center justify-center gap-2 rounded-md px-6 py-3 text-xl font-bold transition-transform duration-150 md:grow-0',
            listo && !guardando ? 'bg-brand text-on-brand hover:scale-[1.02]' : 'cursor-not-allowed bg-on-ink/15 text-on-ink-muted',
          )}
        >
          {guardando ? (
            <Loader2 className="size-5 animate-spin" />
          ) : reservando ? (
            <CalendarClock className="size-5" />
          ) : (
            <Plus className="size-5" strokeWidth={3} />
          )}
          {reservando ? 'Guardar reserva' : 'Crear carrera'}
          {Number(cantidad) > 1 ? ` · ${cantidad} taxis` : ''}
          <kbd className="ml-1 rounded border border-current px-1.5 font-mono text-base font-medium opacity-70">Enter</kbd>
        </button>
      </footer>
    </div>
  );
}

/** Qué pasó con la dirección: de dónde salió el punto, o que no se pudo ubicar. */
function EstadoDeLaDireccion({
  marcado,
  onQuitar,
  lugar,
  google,
  buscando,
  sinUbicar,
}: {
  marcado: boolean;
  onQuitar: () => void;
  lugar?: string;
  google?: string | null;
  buscando: boolean;
  sinUbicar: boolean;
}) {
  const base = 'mt-1 flex min-w-0 items-center gap-1.5 text-caption font-medium';
  if (marcado) {
    return (
      <p className={base}>
        <MapPin className="size-4 shrink-0" />
        Punto fijado
        <button type="button" onClick={onQuitar} className="font-semibold underline underline-offset-2">
          quitar
        </button>
      </p>
    );
  }
  if (buscando) {
    return (
      <p className={cn(base, 'font-normal text-ink-muted')}>
        <Loader2 className="size-4 shrink-0 animate-spin" />
        Buscando…
      </p>
    );
  }
  if (lugar) {
    return (
      <p className={base}>
        <CheckCircle2 className="size-4 shrink-0" />
        <span className="min-w-0">Es «{lugar}» del catálogo</span>
      </p>
    );
  }
  if (google) {
    return (
      <p className={base}>
        <CheckCircle2 className="size-4 shrink-0" />
        Ubicada en el mapa
      </p>
    );
  }
  if (sinUbicar) {
    return (
      <p className={cn(base, 'text-[var(--t-warning-ink)]')} title="Puede marcar el punto con un clic en el mapa, o crearla así: el conductor lee la dirección.">
        <AlertTriangle className="size-4 shrink-0" />
        Sin ubicar: marque el punto o créela así
      </p>
    );
  }
  return null;
}

/* --------------------------------------------- la carrera que ya tiene --- */

/**
 * La carrera en curso de quien llama, en grande: es la llamada de «¿dónde
 * está mi taxi?». Con el móvil, la placa y cuánto falta, la operadora
 * responde sin salir de la pantalla.
 */
function CarreraActivaDelCliente({
  activa,
  driverId,
  puedeRelanzar,
  onAbrir,
  onRelanzada,
}: {
  activa: CarreraActiva;
  driverId: string | null;
  puedeRelanzar: boolean;
  onAbrir: () => void;
  onRelanzada: () => void;
}) {
  const driver = useLive((s) => (driverId ? s.drivers.find((d) => d.id === driverId) : undefined));
  // «Pedida hace X min» avanza sola: ya no se redibuja con la flota.
  const [, setMinuto] = useState(0);
  useEffect(() => {
    const reloj = window.setInterval(() => setMinuto((n) => n + 1), 30_000);
    return () => window.clearInterval(reloj);
  }, []);
  const sinTaxi = activa.status === 'UNASSIGNED';
  const movil = driver ? movilDe(driver) : null;
  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border-2',
        sinTaxi ? 'tone-critical border-[var(--tone-line)]' : 'border-ink',
      )}
    >
      <div className={cn('flex items-center justify-between gap-3 px-4 py-2', sinTaxi ? 'bg-[var(--tone-bg)]' : 'bg-ink text-on-ink')}>
        <p className="text-base font-semibold">Ya tiene una carrera</p>
        <p className="flex items-center gap-2 text-base">
          <StatusPill tone={RIDE_STATUS_TONE[activa.status]} inverse={!sinTaxi}>
            {RIDE_STATUS_LABEL[activa.status]}
          </StatusPill>
          <span className="font-mono text-caption opacity-80">{activa.code}</span>
        </p>
      </div>
      <div className="space-y-3 px-4 py-3">
        <div>
          <p className="truncate text-xl font-semibold text-ink">{activa.recogida}</p>
          <p className="text-base text-ink-muted">Pedida {formatRelative(activa.creada)}</p>
        </div>
        {driver ? (
          <div className="flex flex-wrap items-end gap-x-8 gap-y-2">
            {movil ? (
              <div>
                <p className="text-base text-ink-muted">Móvil</p>
                <p className="tnum text-[2.75rem] font-bold leading-none text-ink">{movil}</p>
              </div>
            ) : null}
            <div>
              <p className="text-base text-ink-muted">Placa</p>
              <p className="tnum text-[2.75rem] font-bold leading-none tracking-wide text-ink">{driver.vehicle.plate}</p>
            </div>
            {activa.status === 'ASSIGNED' && activa.etaMinutes ? (
              <div>
                <p className="text-base text-ink-muted">Llega en</p>
                <p className="tnum text-[1.75rem] font-bold leading-none text-ink">
                  {activa.etaMinutes === 1 ? '1 min' : `unos ${activa.etaMinutes} min`}
                </p>
              </div>
            ) : null}
            <p className="basis-full text-lg text-ink-secondary">{driver.name}</p>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-lg text-ink-secondary">
            {sinTaxi ? <AlertTriangle className="size-5 shrink-0" /> : <Radar className="size-5 shrink-0 animate-pulse" />}
            {sinTaxi ? 'Nadie la ha tomado todavía.' : 'Buscando taxi…'}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="lg" variant="primary" onClick={onAbrir}>
            Abrir la carrera
          </Button>
          {sinTaxi && puedeRelanzar ? (
            <BotonRelanzar rideId={activa.id} code={activa.code} size="lg" variant="secondary" onRelanzada={onRelanzada} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------- pendientes suyas --- */

/** Cuánto se queda a la vista una carrera que ya tiene taxi. */
const RECIEN_ASIGNADA_MS = 120_000;

/**
 * Una carrera recién creada por esta operadora, mientras pide atención: la
 * que sigue buscando, la que se quedó sin taxi y la recién asignada —con el
 * móvil y la placa, por si el cliente sigue en la línea—. Lo demás se quita
 * solo: para eso están Operación y Carreras.
 *
 * Lee del estado en vivo en cuanto la carrera aparece en él y el socket
 * está conectado (03/12/2026). Antes cada fila —hasta 12— le preguntaba a la
 * API cada 2,5 s aunque el listado ya la tuviera, y seguía preguntando por
 * las que daban 404. Ahora solo pregunta mientras la carrera no está en el
 * listado o el panel está sin conexión, y deja de hacerlo con un 404 o
 * cuando la carrera se cerró.
 */
function FilaPendiente({
  pendiente,
  puedeRelanzar,
  onQuitar,
}: {
  pendiente: Pendiente;
  puedeRelanzar: boolean;
  onQuitar: () => void;
}) {
  const enVivo = useLive((s) => s.rides.find((r) => r.id === pendiente.id) ?? null);
  const conectado = useLive((s) => s.connected);
  const [leida, setLeida] = useState<Ride | null>(null);
  // Sin socket, lo leído por la API es lo más reciente: lo del estado en vivo
  // pudo quedarse viejo al caer la conexión (03/12/2026).
  const ride = conectado ? (enVivo ?? leida) : (leida ?? enVivo);
  const [ahora, setAhora] = useState(() => Date.now());
  /** Cuándo se vio por primera vez con taxi: desde ahí corre el plazo para quitarla. */
  const asignadaEn = useRef<number | null>(null);
  const quitar = useRef(onQuitar);
  quitar.current = onQuitar;

  const estado = ride?.status;
  const buscando = !estado || estado === 'PENDING' || estado === 'NOTIFIED';
  const sinTaxi = estado === 'UNASSIGNED';
  const conTaxi = estado === 'ASSIGNED' || estado === 'DRIVER_ARRIVED';

  const preguntar = !(enVivo && conectado);
  useEffect(() => {
    if (!preguntar) return;
    let vivo = true;
    let cada: number | undefined;
    const parar = () => {
      if (cada !== undefined) window.clearInterval(cada);
      cada = undefined;
    };
    const leer = () =>
      api
        .get<ApiRideDetail>(`/v1/admin/rides/${pendiente.id}`)
        .then((fila) => {
          if (!vivo) return;
          const leidaAhora = toRideDetail(fila);
          setLeida(leidaAhora);
          // Cerrada ya no cambia: no hay nada más que preguntar.
          if (leidaAhora.status === 'COMPLETED' || leidaAhora.status === 'CANCELLED') parar();
        })
        .catch((error: unknown) => {
          // No existe (o ya no): se deja de preguntar y la fila se quita.
          if (vivo && error instanceof ApiError && error.status === 404) {
            parar();
            quitar.current();
          }
        });
    void leer();
    cada = window.setInterval(() => void leer(), buscando ? 2500 : 5000);
    return () => {
      vivo = false;
      parar();
    };
  }, [pendiente.id, buscando, preguntar]);

  useEffect(() => {
    const reloj = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => window.clearInterval(reloj);
  }, []);

  // Lo que ya no pide atención se va solo.
  useEffect(() => {
    if (!estado) return;
    if (conTaxi) {
      asignadaEn.current ??= Date.now();
      if (ahora - asignadaEn.current > RECIEN_ASIGNADA_MS) quitar.current();
      return;
    }
    asignadaEn.current = null;
    if (estado === 'IN_PROGRESS' || estado === 'COMPLETED' || estado === 'CANCELLED') quitar.current();
  }, [estado, conTaxi, ahora]);

  const driverId = ride?.driverId ?? null;
  const driver = useLive((s) => (driverId ? s.drivers.find((d) => d.id === driverId) : undefined));
  const segundos = Math.max(0, Math.round((ahora - pendiente.at) / 1000));
  const ronda = ride?.waveLog?.at(-1);
  const direccion = ride?.pickup.text ?? pendiente.code;

  return (
    <li
      className={cn(
        'flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0',
        sinTaxi && 'tone-critical bg-[var(--tone-bg)]',
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-lg font-semibold leading-snug text-ink sm:line-clamp-1">
          {direccion}
          {ride?.customerName ? <span className="font-normal text-ink-muted"> · {ride.customerName}</span> : null}
        </p>
        {conTaxi && driver ? (
          <p className="flex flex-wrap items-center gap-x-2 text-base text-ink-secondary">
            <span className="tnum rounded bg-ink px-1.5 font-semibold text-on-ink">Móvil {rotulo(driver)}</span>
            {/* Sin número de móvil, el rótulo ya es la placa: no se repite. */}
            {rotulo(driver) !== driver.vehicle.plate ? (
              <span className="tnum font-semibold text-ink">{driver.vehicle.plate}</span>
            ) : null}
            <span className="truncate">{driver.name}</span>
            {estado === 'ASSIGNED' && ride?.etaMinutes ? <span>· llega en {ride.etaMinutes} min</span> : null}
            {estado === 'DRIVER_ARRIVED' ? <span>· ya llegó</span> : null}
          </p>
        ) : sinTaxi ? (
          <p className="text-base font-medium text-[var(--tone-ink)]">
            {segundos < 60 ? 'Nadie la tomó' : `Sin taxi hace ${Math.floor(segundos / 60)} min`}: avise al cliente o relance
          </p>
        ) : (
          <p className="flex items-center gap-1.5 text-base text-ink-muted">
            <Radar className="size-4 shrink-0 animate-pulse" />
            Buscando taxi · {segundos} s{ronda?.etapa ? ` · ${ETAPA_DE_BUSQUEDA_LABEL[ronda.etapa].toLowerCase()}` : ''}
          </p>
        )}
      </div>
      {sinTaxi && puedeRelanzar ? (
        <BotonRelanzar rideId={pendiente.id} code={ride?.code ?? pendiente.code} size="lg" />
      ) : estado ? (
        <StatusPill tone={RIDE_STATUS_TONE[estado]} live={buscando}>
          {conTaxi ? 'Recién asignada' : RIDE_STATUS_LABEL[estado]}
        </StatusPill>
      ) : null}
    </li>
  );
}

/** Un taxi en la vista del despacho (`POST /v1/admin/rides/vista-del-despacho`). */
interface TaxiDeLaVista {
  driverId: string;
  code: string;
  por: 'al_lado' | 'turno' | 'cercania';
  puesto: number | null;
  distanciaM: number;
  etaMin: number;
}

/** A quién le llegaría la carrera si se crea ahora: ver `DespachoPorTurnosService.vistaPrevia`. */
interface VistaDelDespacho {
  cola: { nombre: string; tipo: string } | null;
  aproximado: boolean;
  enOrden: TaxiDeLaVista[];
  alLadoATodos: TaxiDeLaVista[];
  alLadoTotal: number;
  masCercano: TaxiDeLaVista | null;
  libresEnCercania: number;
  masLejos: TaxiDeLaVista | null;
  conOtraOferta: number;
  cercaniaMaxKm: number;
  turnoSeg: number;
}

/** Cada cuánto se vuelve a preguntar mientras hay punto: la flota se mueve y las colas cambian. */
const REFRESCO_DE_LA_VISTA_MS = 8_000;

/**
 * El mapa de «Nueva carrera» con el cuadro de a quién le llega la carrera
 * (14/12/2026, dibujo aprobado). El cuadro lo arma el servidor con el mismo
 * orden del despacho: al lado, turnos del barrio o paradero, cercanía. Si
 * esa consulta falla, queda el cálculo de antes (el libre más cercano).
 *
 * Es el único pedazo de la pantalla que lee la flota: los taxis se mueven
 * hasta 2,5 veces por segundo y, cuando lo hacía la página entera, cada
 * movimiento volvía a dibujar el formulario y las teclas se veían tarde.
 */
const MapaConElMasCercano = memo(function MapaConElMasCercano({
  punto,
  provisional,
  onMarcar,
  pago,
  servicio,
  tipo,
  reservando,
  directoA,
  taxiQueYaVa,
}: {
  punto?: Point;
  provisional: boolean;
  onMarcar: (p: Point) => void;
  pago: (typeof MEDIOS_DE_PAGO)[number];
  servicio: Servicio | 'normal';
  tipo: VehicleType;
  reservando: boolean;
  /** El taxi pedido con «Un móvil en particular»; null si no. */
  directoA: string | null;
  /** El taxi de la carrera que el cliente ya tiene; `undefined` si no hay. */
  taxiQueYaVa?: string | null;
}) {
  const drivers = useLive((s) => s.drivers);
  const exigencias = useMemo(() => ({ medioPago: pago, servicio: servicio === 'normal' ? null : servicio }), [pago, servicio]);
  const queExige = resumenDeExigencias(exigencias);

  // El cálculo de antes: solo si la vista del servidor no llega.
  const cercanos = useMemo(() => {
    if (!punto) return [];
    // Solo los que podrían tomarla: con ese medio de pago y ese servicio.
    return drivers
      .filter((d) => d.status === 'AVAILABLE' && d.position && (d.positionAgeSeconds ?? 0) <= 60)
      .filter((d) => conductorPuede(d, exigencias))
      .map((d) => ({ driver: d, km: haversineKm(punto, d.position!) }))
      .sort((a, b) => a.km - b.km);
  }, [drivers, punto, exigencias]);
  const masCercano = cercanos[0];

  // La vista del despacho, de este punto y estas exigencias.
  const [vista, setVista] = useState<{ clave: string; lugar: string; datos: VistaDelDespacho } | null>(null);
  // Si ya llegó una vista de la clave de ahora (para no preguntar con la pestaña oculta).
  const vista0 = useRef(false);
  const lat = punto?.lat;
  const lng = punto?.lng;
  const claveDeLaVista = lat === undefined || lng === undefined ? null : `${lat},${lng},${pago},${servicio},${tipo},${provisional}`;
  useEffect(() => {
    // Sin punto se olvida la última: la del punto siguiente no puede mostrar la de otro cliente.
    if (claveDeLaVista === null || lat === undefined || lng === undefined) {
      setVista(null);
      return;
    }
    let corte: AbortController | null = null;
    let vivo = true;
    vista0.current = false;
    let enVuelo = false;
    const preguntar = () => {
      // Con una consulta lenta en camino no se corta para empezar otra: si
      // no, con el servidor lento nunca llegaría ninguna.
      if (enVuelo) return;
      // Con la pestaña oculta no se pregunta: al volver, el siguiente refresco.
      if (document.hidden && vista0.current) return;
      enVuelo = true;
      const esta = new AbortController();
      corte = esta;
      const senal = esta.signal;
      // Sin respuesta en 15 s se da por perdida: no deja de preguntar para siempre.
      const vencida = window.setTimeout(() => {
        vencido = true;
        esta.abort();
      }, 15_000);
      let vencido = false;
      api
        .post<VistaDelDespacho>(
          '/v1/admin/rides/vista-del-despacho',
          {
            point: { lat, lng },
            // El punto marcado es exacto; el de la dirección escrita lo vuelve a ubicar el servidor al crear.
            nivel: provisional ? null : 'exacta',
            vehicleType: tipo,
            medioPago: pago,
            servicio: servicio === 'normal' ? null : servicio,
          },
          undefined,
          senal,
        )
        .then((datos) => {
          if (vivo) {
            vista0.current = true;
            setVista({ clave: claveDeLaVista, lugar: `${lat},${lng}`, datos });
          }
        })
        // Sin la vista queda el libre más cercano: el cuadro no se queda vacío
        // ni dice algo viejo como si fuera de ahora.
        .catch(() => {
          // La cortada al salir no cuenta como falla; la que no contestó, sí.
          if (vivo && (!senal.aborted || vencido)) setVista(null);
        })
        .finally(() => {
          window.clearTimeout(vencida);
          enVuelo = false;
        });
    };
    // Un respiro: si la operadora sigue marcando, no se pregunta por cada clic.
    const primera = window.setTimeout(preguntar, 250);
    const cada = window.setInterval(preguntar, REFRESCO_DE_LA_VISTA_MS);
    // Al volver a la pestaña, de una vez: lo de hace minutos no se muestra como de ahora.
    const alVolver = () => {
      if (!document.hidden) preguntar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      vivo = false;
      document.removeEventListener('visibilitychange', alVolver);
      window.clearTimeout(primera);
      window.clearInterval(cada);
      corte?.abort();
    };
  }, [claveDeLaVista, lat, lng, pago, servicio, tipo, provisional]);
  // Mientras llega la nueva queda la última, atenuada: sin parpadear al cálculo de antes.
  // Solo del mismo punto: la de otro punto nombraría taxis de otro lado.
  const datos = claveDeLaVista !== null && vista && vista.lugar === `${lat},${lng}` ? vista.datos : null;
  const cargando = datos !== null && vista?.clave !== claveDeLaVista;

  // El que va primero, para resaltarlo en el mapa (mismo orden que el cuadro).
  const primero = datos
    ? (datos.enOrden.find((t) => t.por === 'al_lado') ?? datos.alLadoATodos[0] ?? datos.enOrden[0] ?? datos.masCercano)
    : null;
  const pedido = directoA ? drivers.find((d) => d.id === directoA) : undefined;
  const movilPedidoLibre = !!pedido && pedido.status === 'AVAILABLE' && conductorPuede(pedido, exigencias);
  const movil = (id: string, code: string) => {
    const d = drivers.find((x) => x.id === id);
    return d ? rotulo(d) : code;
  };

  // Lo que mide el cuadro negro, para que el mapa no encuadre debajo de él.
  const cuadro = useRef<HTMLDivElement>(null);
  const [altoDelCuadro, setAltoDelCuadro] = useState(130);
  useEffect(() => {
    const el = cuadro.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const medir = new ResizeObserver(() => setAltoDelCuadro(Math.round(el.offsetHeight)));
    medir.observe(el);
    return () => medir.disconnect();
  }, [punto !== undefined]);

  const resaltado =
    taxiQueYaVa !== undefined
      ? taxiQueYaVa
      : directoA
        ? directoA
        : datos && (!cargando || vista?.lugar === `${lat},${lng}`)
          ? // Mismo punto (cambió el pago o el tipo): el del cuadro, aunque esté actualizando.
            (primero?.driverId ?? datos.masLejos?.driverId ?? null)
          : // Mientras llega la vista del punto nuevo, el cercano de aquí, no el del punto anterior.
            (masCercano?.driver.id ?? null);

  return (
          <div className="creditos-arriba relative min-h-[26rem] flex-1 sm:min-h-80">
            {/* MapLibre le pone `position: relative` a su contenedor: el que
                ocupa todo el hueco es este, y el mapa lo llena. */}
            <div className="absolute inset-0">
              <MapaDeCarrera
                punto={punto}
                provisional={provisional}
                onMarcar={onMarcar}
                drivers={drivers}
                resaltado={resaltado}
                // El que va primero cambia con la flota: el mapa no se reencuadra por eso.
                seguirResaltado={taxiQueYaVa !== undefined}
                // El cuadro negro de abajo, más el aire entre los dos.
                margenAbajo={punto ? altoDelCuadro + 12 : undefined}
                className="size-full"
              />
            </div>
            {/* Sin dirección no tapa el mapa (04/12/2026): la ayuda ya está en la barra de abajo. */}
            {punto ? (
            <div
              ref={cuadro}
              className="pointer-events-none absolute inset-x-3 bottom-3 max-h-[70%] overflow-hidden sm:max-h-[60%] rounded-lg bg-ink px-4 py-3 text-on-ink shadow-lg"
            >
              {reservando ? (
                <p className="mb-1 text-base font-medium text-brand">Reserva: se busca taxi a la hora de salir. Si fuera ahora:</p>
              ) : taxiQueYaVa !== undefined ? (
                <p className="mb-1 text-base font-medium text-brand">El cliente ya tiene una carrera. Si pide otra:</p>
              ) : null}
              {directoA ? (
                <>
                  <p className="text-base text-on-ink-muted">Pidió un móvil en particular</p>
                  <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
                    <span className="tnum rounded-md bg-brand px-2 text-on-brand">Móvil {movil(directoA, '')}</span>
                    <span>se le ofrece primero</span>
                  </p>
                  {movilPedidoLibre ? (
                    <p className="mt-1 text-base text-on-ink-muted">Tiene {datos ? `${datos.turnoSeg} s` : 'unos segundos'} para aceptar. Si no la toma, se busca otro taxi.</p>
                  ) : (
                    <p className="mt-1 flex items-center gap-1.5 text-base font-medium text-brand">
                      <AlertTriangle className="size-4 shrink-0" />
                      No está libre{queExige ? ` o no tiene ${queExige}` : ''}: si no se le puede ofrecer, se busca otro taxi.
                    </p>
                  )}
                  {movilPedidoLibre || !datos ? null : (
                    <div className={`mt-2 border-t border-white/15 pt-2 ${cargando ? 'opacity-60' : ''}`}>
                      <CuadroDelDespacho vista={datos} provisional={provisional} queExige={queExige} movil={movil} />
                    </div>
                  )}
                </>
              ) : datos ? (
                <div className={cargando ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
                  {/* Lo atenuado es lo de antes del último cambio: se dice. */}
                  {cargando ? <p className="text-sm text-on-ink-muted">Actualizando…</p> : null}
                  <CuadroDelDespacho vista={datos} provisional={provisional} queExige={queExige} movil={movil} />
                </div>
              ) : masCercano ? (
                <>
                  <p className="text-base text-on-ink-muted">
                    Taxi libre más cercano{queExige ? ` con ${queExige}` : ''}
                    {cercanos.length > 1 ? ` · hay ${cercanos.length} cerca` : ''}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
                    <span className="tnum rounded-md bg-estado-disponible px-2 text-white">Móvil {rotulo(masCercano.driver)}</span>
                    <span>llega en {minutos(masCercano.km)}</span>
                    <span className="text-lg font-normal text-on-ink-muted">a {distancia(masCercano.km)}</span>
                  </p>
                </>
              ) : (
                <p className="flex items-center gap-2 text-lg font-semibold">
                  <AlertTriangle className="size-5 shrink-0" />
                  No hay taxis libres{queExige ? ` con ${queExige}` : ''} con señal en este momento.
                </p>
              )}
            </div>
            ) : null}
          </div>
  );
});

/**
 * Lo que dice el cuadro negro, del dibujo aprobado: dónde cae el cliente,
 * quién va primero y por qué, quién sigue si no acepta y cuántos hay por
 * cercanía. Turno en amarillo y negro, cercanía en naranja: los mismos
 * colores de las ofertas en la app del conductor.
 */
function CuadroDelDespacho({
  vista,
  provisional,
  queExige,
  movil,
}: {
  vista: VistaDelDespacho;
  provisional: boolean;
  queExige: string | null;
  movil: (id: string, code: string) => string;
}) {
  const lugar = vista.cola ? `${vista.cola.tipo === 'paradero' ? 'Paradero' : 'Barrio'} ${vista.cola.nombre}` : 'Sin barrio con turnos';
  // El punto de la dirección escrita lo vuelve a ubicar el servidor al crear: puede cambiar.
  const como = vista.aproximado ? 'dirección aproximada' : provisional ? 'según la dirección escrita (puede cambiar al crear)' : 'punto marcado';
  const km = vista.cercaniaMaxKm.toLocaleString('es-CO', { maximumFractionDigits: 1 });
  // Los pasos en el orden del despacho: los enturnados que están al lado, uno a
  // uno; los demás de al lado, todos a la vez; luego los turnos, uno a uno.
  type Paso = { uno: TaxiDeLaVista } | { grupo: TaxiDeLaVista[]; total: number };
  const pasos: Paso[] = [
    ...vista.enOrden.filter((t) => t.por === 'al_lado').map((uno) => ({ uno })),
    ...(vista.alLadoATodos.length > 0 ? [{ grupo: vista.alLadoATodos, total: vista.alLadoTotal }] : []),
    ...vista.enOrden.filter((t) => t.por === 'turno').map((uno) => ({ uno })),
  ];
  const [primero, segundo] = pasos;
  const cerca = vista.masCercano;
  const chipTurno = 'tnum rounded-md bg-brand px-2 text-on-brand';
  const chipCercania = 'tnum rounded-md bg-estado-buscando px-2 text-white';
  const porQue = (t: TaxiDeLaVista) =>
    t.por === 'al_lado' ? `está al lado (${t.distanciaM} m)` : t.puesto ? `${t.puesto}.º en turno` : 'en turno';
  const cuantosAlLado = (total: number) => (total === 1 ? 'el que está al lado' : `los ${total} que están al lado, a la vez`);

  return (
    <>
      <p className="text-base text-on-ink-muted">
        {lugar} · {como}
        {queExige ? ` · con ${queExige}` : ''}
      </p>
      {primero ? (
        <>
          {'uno' in primero ? (
            <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
              <span className={chipTurno}>Móvil {movil(primero.uno.driverId, primero.uno.code)}</span>
              <span>
                {porQue(primero.uno)} · llega en {primero.uno.etaMin} min
              </span>
            </p>
          ) : (
            <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
              {/* Al lado sin turno: no es una oferta de turno, va en naranja. */}
              <span className={chipCercania}>Móvil {movil(primero.grupo[0].driverId, primero.grupo[0].code)}</span>
              <span>
                está al lado ({primero.grupo[0].distanciaM} m)
                {primero.total > 1 ? ` y ${primero.total - 1} más` : ''}
              </span>
            </p>
          )}
          <p className="text-base text-on-ink-muted">
            {'uno' in primero ? `Tiene ${vista.turnoSeg} s para aceptar` : primero.total === 1
                ? `Se le ofrece al que está al lado: tiene ${vista.turnoSeg} s para aceptar`
                : `Se les ofrece a los ${primero.total} que están al lado, a la vez: gana el primero que acepte`}
          </p>
          {segundo ? (
            <p className="mt-1 border-t border-white/15 pt-1 text-base">
              {'uno' in primero || primero.total === 1 ? 'Si no acepta:' : 'Si nadie acepta:'}{' '}
              {'uno' in segundo ? (
                <>
                  <span className="font-semibold">Móvil {movil(segundo.uno.driverId, segundo.uno.code)}</span> ({porQue(segundo.uno)})
                </>
              ) : (
                <>{cuantosAlLado(segundo.total)}</>
              )}
            </p>
          ) : null}
        </>
      ) : cerca ? (
        <>
          <p className="text-base text-on-ink-muted">Sin turnos que llamar: el más cercano que acepte</p>
          <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
            <span className={chipCercania}>Móvil {movil(cerca.driverId, cerca.code)}</span>
            <span>llega en {cerca.etaMin} min</span>
            <span className="text-lg font-normal text-on-ink-muted">a {distancia(cerca.distanciaM / 1000)}</span>
          </p>
        </>
      ) : vista.masLejos ? (
        <>
          <p className="flex items-center gap-1.5 text-base text-on-ink-muted">
            <AlertTriangle className="size-4 shrink-0" />
            {vista.conOtraOferta > 0
              ? `Los de cerca atienden otra oferta: se les avisa a los más cercanos que haya`
              : `Nadie libre a menos de ${km} km: se les avisa a los más cercanos que haya`}
          </p>
          <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-[1.5rem] font-bold leading-tight">
            <span className={chipCercania}>Móvil {movil(vista.masLejos.driverId, vista.masLejos.code)}</span>
            <span>llega en {vista.masLejos.etaMin} min</span>
            <span className="text-lg font-normal text-on-ink-muted">a {distancia(vista.masLejos.distanciaM / 1000)}</span>
          </p>
        </>
      ) : (
        <p className="mt-0.5 flex items-center gap-2 text-lg font-semibold">
          <AlertTriangle className="size-5 shrink-0" />
          {vista.conOtraOferta > 0
            ? 'Los libres de cerca están atendiendo otra oferta: se sigue buscando.'
            : `No hay taxis libres${queExige ? ` con ${queExige}` : ''} a menos de ${km} km.`}
        </p>
      )}
      {primero ? (
        <p className="mt-1 text-base">
          Luego por cercanía:{' '}
          <span className="rounded-md bg-estado-buscando px-1.5 text-white">
            {vista.libresEnCercania === 0
              ? `ninguno libre a menos de ${km} km`
              : `${vista.libresEnCercania} ${vista.libresEnCercania === 1 ? 'libre' : 'libres'} a menos de ${km} km`}
          </span>
        </p>
      ) : null}
    </>
  );
}
