import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  AlertTriangle,
  Banknote,
  Check,
  CheckCircle2,
  ChevronDown,
  History,
  Loader2,
  MapPin,
  Plus,
  Radar,
  UserCheck,
} from 'lucide-react';
import type { Driver, Place, Point, Ride, RideStatus, Servicio, VehicleType } from '@tax/shared';
import {
  MAX_CARRERAS_ACTIVAS,
  MEDIOS_DE_PAGO,
  MEDIO_DE_PAGO_LABEL,
  RIDE_STATUS_LABEL,
  RIDE_STATUS_TONE,
  SERVICIOS,
  VEHICLE_TYPES,
  VEHICLE_TYPE_LABEL,
  buscarLugar,
  conductorPuede,
  crearCarreraOficinaSchema,
  estimateEtaMinutes,
  formatRelative,
  haversineKm,
  normalizarParaBuscar,
  resumenDeExigencias,
  telefonoColombiano,
  tieneNomenclatura,
} from '@tax/shared';
import { Button, Input, Select, StatusPill, Textarea, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { toRideDetail, type ApiRideDetail } from '../api/mappers';
import { usePlaces, usePuede } from '../api/queries';
import { MapaDeCarrera } from '../components/MapaDeCarrera';
import { leerCoordenadas } from '../components/SelectorDePunto';
import { actions, useLive } from '../live/store';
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
 * al celular, Alt+1…4 elige el medio de pago.
 */

/** En los botones no cabe «Cables de inicio». */
const SERVICIO_CORTO: Record<Servicio, string> = { mascotas: 'Mascota', licorera: 'Licorera', cables: 'Cables' };

const GRANDE = 'h-14 px-4 text-[1.5rem] font-semibold';
const MEDIANO = 'h-12 px-4 text-xl';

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
        'grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3 border-b border-line px-4 py-4 last:border-b-0',
        'transition-colors duration-150',
        actual && 'bg-accent-soft/40',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-9 items-center justify-center rounded-full text-lg font-bold',
          listo
            ? 'bg-ink text-on-ink'
            : actual
              ? 'border-2 border-ink bg-brand text-on-brand'
              : 'border-2 border-line-strong bg-surface text-ink-muted',
        )}
      >
        {listo ? <Check className="size-5" strokeWidth={3} /> : numero}
      </span>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}

function Pregunta({ children, lado }: { children: ReactNode; lado?: ReactNode }) {
  return (
    <p className="mb-1.5 flex items-center justify-between gap-3 text-base font-semibold text-ink-secondary">
      <span>{children}</span>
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
  return visible ? <p className="mt-1 text-caption text-ink-muted">Ejemplo: {children}</p> : null;
}

/** Varias opciones a la vista, una elegida: se cambia con un clic o con las flechas. */
function Opciones<T extends string>({
  nombre,
  valor,
  onCambiar,
  opciones,
}: {
  nombre: string;
  valor: T;
  onCambiar: (valor: T) => void;
  opciones: { valor: T; texto: string; icono?: ReactNode }[];
}) {
  return (
    <div role="radiogroup" aria-label={nombre} className="flex gap-2">
      {opciones.map((o) => {
        const elegida = o.valor === valor;
        return (
          <label
            key={o.valor}
            className={cn(
              'flex h-12 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md border-2 px-2 text-lg font-semibold transition-colors duration-150',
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
  const drivers = useLive((s) => s.drivers);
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
  /** El municipio del punto, si cae fuera de Sogamoso. */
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
  const nombreTocado = useRef(false);
  /** El nombre que se rellenó solo, para quitarlo si el teléfono cambia. */
  const nombrePuesto = useRef<string | null>(null);

  const reiniciar = () => {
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
    setError(null);
    nombreTocado.current = false;
    nombrePuesto.current = null;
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

  useEffect(() => {
    setCliente(null);
    setOtroTaxi(false);
    const puesto = nombrePuesto.current;
    if (puesto !== null) {
      nombrePuesto.current = null;
      setNombre((actual) => (actual === puesto ? '' : actual));
    }
    if (!telefonoCompleto) return;
    let vivo = true;
    const espera = window.setTimeout(() => {
      api
        .post<{ cliente: ClienteConocido | null }>('/v1/admin/rides/cliente', { telefono: telefonoNormalizado })
        .then((r) => {
          if (!vivo || !r.cliente) return;
          setCliente(r.cliente);
          // El nombre se pone solo si la operadora no escribió otro.
          if (r.cliente.nombre && !nombreTocado.current) {
            nombrePuesto.current = r.cliente.nombre;
            setNombre(r.cliente.nombre);
          }
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      vivo = false;
      window.clearTimeout(espera);
    };
  }, [telefonoCompleto, telefonoNormalizado, consulta]);

  const activas = cliente?.activas ?? [];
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

  /** Lo que respondió Google para la dirección que hay escrita ahora. */
  const [google, setGoogle] = useState<{ texto: string; punto: Point | null; direccion: string | null } | null>(null);
  const [buscandoEnGoogle, setBuscandoEnGoogle] = useState(false);
  useEffect(() => {
    const texto = direccion.trim();
    if (punto || !conNomenclatura || texto.length < 8) {
      setBuscandoEnGoogle(false);
      return;
    }
    if (google?.texto === texto) {
      setBuscandoEnGoogle(false);
      return;
    }
    let vivo = true;
    setBuscandoEnGoogle(true);
    // Se espera a que deje de escribir: cada consulta nueva le cuesta a la empresa.
    const espera = window.setTimeout(() => {
      api
        .post<{ hallada: { point: Point; direccion: string } | null }>('/v1/admin/rides/ubicar', { text: texto })
        .then((r) => {
          if (vivo) setGoogle({ texto, punto: r.hallada?.point ?? null, direccion: r.hallada?.direccion ?? null });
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
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direccion, punto, conNomenclatura]);

  const deGoogle = google && google.texto === direccion.trim() ? google : null;
  // El mismo orden que usa la API: con nomenclatura manda Google; sin ella, el catálogo.
  const deducido: { punto: Point; origen: 'catalogo' | 'google' } | null = conNomenclatura
    ? deGoogle?.punto
      ? { punto: deGoogle.punto, origen: 'google' }
      : lugar
        ? { punto: lugar.lugar.point, origen: 'catalogo' }
        : null
    : lugar
      ? { punto: lugar.lugar.point, origen: 'catalogo' }
      : null;
  const puntoEnElMapa = punto ?? deducido?.punto;

  /* Una sola lista: primero lo que ese cliente ya pidió, luego el catálogo. */
  const [listaAbierta, setListaAbierta] = useState(false);
  const [marcada, setMarcada] = useState(-1);
  const sugerencias = useMemo<Sugerencia[]>(() => {
    const buscado = normalizarParaBuscar(direccion);
    const palabras = buscado.split(' ').filter(Boolean);
    const coincide = (texto: string) => {
      const t = normalizarParaBuscar(texto);
      return palabras.every((p) => t.includes(p));
    };
    const recientes: Sugerencia[] = (cliente?.recogidas ?? [])
      .filter((r) => palabras.length === 0 || coincide(r.texto))
      .map((r, i) => ({
        clase: 'reciente',
        clave: `r${i}`,
        texto: r.texto,
        detalle: [r.referencia, r.veces > 1 ? `la usó ${r.veces} veces` : 'ya la pidió'].filter(Boolean).join(' · '),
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
  }, [direccion, cliente, lugares]);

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
      .catch(() => undefined);
  };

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
      if (s.recogida.referencia && !referencia.trim()) setReferencia(s.recogida.referencia);
      setPunto(s.recogida.punto ?? undefined);
    } else {
      setPunto(undefined);
    }
    setListaAbierta(false);
    setMarcada(-1);
  };

  const alEscribirDireccion = (valor: string) => {
    // Pegar un enlace de Google Maps o unas coordenadas pone el punto, no texto.
    const pegado = leerCoordenadas(valor);
    if (pegado) {
      olvidarElMapa();
      setPunto(pegado);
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
    setListaAbierta(true);
    setMarcada(-1);
  };

  /* ------------------------------------------------ el taxi más cercano */

  const exigencias = { medioPago: pago, servicio: servicio === 'normal' ? null : servicio };
  const queExige = resumenDeExigencias(exigencias);

  const cercanos = useMemo(() => {
    if (!puntoEnElMapa) return [];
    // Solo los que podrían tomarla: con ese medio de pago y ese servicio.
    return drivers
      .filter((d) => d.status === 'AVAILABLE' && d.position && (d.positionAgeSeconds ?? 0) <= 60)
      .filter((d) => conductorPuede(d, exigencias))
      .map((d) => ({ driver: d, km: haversineKm(puntoEnElMapa, d.position!) }))
      .sort((a, b) => a.km - b.km);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drivers, puntoEnElMapa, pago, servicio]);
  const masCercano = cercanos[0];

  /** El conductor del móvil que se escribió en «Un móvil en particular». */
  const movilBuscado = puedeDespachar ? movilPedido.trim() : '';
  const conductorDelMovil = movilBuscado
    ? drivers.find((d) => d.status !== 'OFF_SHIFT' && (movilDe(d) === movilBuscado || d.vehicle.plate === movilBuscado.toUpperCase()))
    : undefined;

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
    ...(otroTaxi && activas.length > 0 ? { otroTaxi: activas.length } : {}),
  };
  const validacion = crearCarreraOficinaSchema.safeParse(pedido);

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
        : null;
  const listo = validacion.success && !(movilBuscado && !conductorDelMovil) && !mostrandoActiva;

  const guardar = async () => {
    if (!validacion.success || !listo || guardando) {
      if (falta) setError(falta);
      return;
    }
    setGuardando(true);
    setError(null);
    try {
      const creada = await api.post<{
        id?: string;
        code?: string;
        rides?: { id: string; code: string }[];
      }>('/v1/admin/rides', validacion.data);
      const lista = creada.rides?.length ? creada.rides : creada.id ? [{ id: creada.id, code: creada.code ?? '' }] : [];
      const destinoDirecto = conductorDelMovil;
      const quien = nombre.trim();
      reiniciar();
      setPendientes((antes) => [...lista.map((r) => ({ id: r.id, code: r.code, at: Date.now() })), ...antes].slice(0, 12));
      toast.push({
        tone: 'positive',
        title: lista.length > 1 ? `${lista.length} carreras creadas` : 'Carrera creada',
        description: `${quien} · ya está buscando taxi`,
      });
      // «Un móvil en particular»: se le asigna a ese taxi apenas nace.
      if (destinoDirecto && lista[0]) {
        try {
          await actions.assign(lista[0].id, destinoDirecto.id);
        } catch (causa) {
          toast.push({
            tone: 'warning',
            title: `No se pudo enviar al móvil ${rotulo(destinoDirecto)}`,
            description: causa instanceof ApiError ? causa.message : 'La carrera sigue buscando el taxi más cercano.',
          });
        }
      }
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo crear. Revise la conexión y vuelva a intentarlo.');
    } finally {
      setGuardando(false);
    }
  };

  /* ----------------------------------------------- en qué paso va --- */

  const paso1 = telefonoCompleto && nombre.trim().length >= 2;
  const paso2 = direccion.trim().length >= 3;
  const pasoActual = !paso1 ? 1 : !paso2 ? 2 : 3;

  const frase = [
    nombre.trim(),
    direccion.trim(),
    referencia.trim(),
    pago === 'efectivo' ? 'paga en efectivo' : `paga con ${MEDIO_DE_PAGO_LABEL[pago]}`,
    servicio === 'normal' ? '' : SERVICIO_CORTO[servicio].toLowerCase(),
    Number(cantidad) > 1 ? `${cantidad} taxis` : '',
    conductorDelMovil ? `va el móvil ${rotulo(conductorDelMovil)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className="flex h-full min-h-0 flex-col"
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
          reiniciar();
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
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-5 lg:grid-cols-[minmax(0,36rem)_minmax(0,1fr)]">
        {/* ------------------------------------------------ los tres pasos */}
        <div className="self-start overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
          <Paso numero={1} listo={paso1} actual={pasoActual === 1}>
            <div>
              <Pregunta
                lado={
                  cliente ? (
                    <span className="inline-flex items-center gap-1.5">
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
                <Input
                  value={nombre}
                  autoComplete="off"
                  aria-label="Nombre del cliente"
                  onChange={(e) => {
                    // Borrarlo entero deja que el siguiente cliente conocido lo rellene.
                    nombreTocado.current = e.target.value.trim() !== '';
                    nombrePuesto.current = null;
                    setNombre(e.target.value);
                  }}
                  className={GRANDE}
                />
                <Ejemplo visible={!nombre}>Marta Gómez</Ejemplo>
                </div>
              </div>
              {telefono.trim() && !telefonoCompleto ? (
                <p className="mt-1.5 text-base text-ink-muted">Son 10 dígitos y empieza por 3.</p>
              ) : null}
            </div>
          </Paso>

          {mostrandoActiva ? (
            <div className="space-y-3 border-b border-line px-4 py-4 last:border-b-0">
              {activas.map((activa) => (
                <CarreraActivaDelCliente
                  key={activa.id}
                  activa={activa}
                  driver={drivers.find((d) => d.id === activa.driverId)}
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
                <div>
                  <Pregunta
                    lado={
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
                    }
                  >
                    ¿Dónde lo recogemos?
                  </Pregunta>
                  <div className="relative">
                    <Input
                      value={direccion}
                      autoComplete="off"
                      role="combobox"
                      aria-label="Dirección de recogida"
                      aria-expanded={listaAbierta && sugerencias.length > 0}
                      aria-controls="sugerencias-de-direccion"
                      aria-autocomplete="list"
                      onChange={(e) => alEscribirDireccion(e.target.value)}
                      onFocus={() => setListaAbierta(true)}
                      // Con retraso: el clic en una sugerencia ocurre después de perder el foco.
                      onBlur={() => window.setTimeout(() => setListaAbierta(false), 150)}
                      onKeyDown={(e) => {
                        const hay = listaAbierta && sugerencias.length > 0;
                        if (e.key === 'ArrowDown' && sugerencias.length > 0) {
                          e.preventDefault();
                          setListaAbierta(true);
                          setMarcada((i) => (i + 1) % sugerencias.length);
                        } else if (e.key === 'ArrowUp' && hay) {
                          e.preventDefault();
                          setMarcada((i) => (i <= 0 ? sugerencias.length - 1 : i - 1));
                        } else if (e.key === 'Enter' && hay && marcada >= 0) {
                          // Este Enter elige; el de crear la carrera es el siguiente.
                          e.preventDefault();
                          elegir(sugerencias[marcada]!);
                        } else if (e.key === 'Escape' && hay) {
                          // Cierra la lista, no limpia el formulario.
                          e.preventDefault();
                          setListaAbierta(false);
                          setMarcada(-1);
                        }
                      }}
                      className={GRANDE}
                    />
                    {listaAbierta && sugerencias.length > 0 ? (
                      <ul
                        id="sugerencias-de-direccion"
                        role="listbox"
                        className="absolute inset-x-0 top-full z-20 mt-1 max-h-80 overflow-auto rounded-md border border-line-strong bg-surface py-1 shadow-lg"
                      >
                        {sugerencias.map((s, i) => (
                          <li
                            key={s.clave}
                            role="option"
                            aria-selected={i === marcada}
                            // `mousedown` y no `click`: se adelanta a la pérdida del foco.
                            onMouseDown={(e) => {
                              e.preventDefault();
                              elegir(s);
                            }}
                            // `mousemove` y no `mouseenter`: con el ratón quieto donde se abre
                            // la lista, el Enter elegía la sugerencia de debajo en vez de lo escrito.
                            onMouseMove={() => {
                              if (marcada !== i) setMarcada(i);
                            }}
                            className={cn(
                              'flex cursor-pointer items-center gap-3 px-4 py-2.5',
                              i === marcada ? 'bg-ink text-on-ink' : 'text-ink hover:bg-surface-sunk',
                            )}
                          >
                            {s.clase === 'reciente' ? (
                              <History className="size-5 shrink-0 opacity-70" />
                            ) : (
                              <MapPin className="size-5 shrink-0 opacity-70" />
                            )}
                            <span className="min-w-0 flex-1 truncate text-lg font-semibold">{s.texto}</span>
                            <span className="shrink-0 truncate text-base opacity-70">{s.detalle}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  <Ejemplo visible={!direccion}>Calle 11 # 10-45, o «la terminal»</Ejemplo>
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
                      Ese punto queda en {puntoFuera}, fuera de Sogamoso: no se puede crear la carrera ahí.
                    </p>
                  ) : null}
                </div>

                <div>
                  <Pregunta lado={<span className="font-normal text-ink-muted">opcional</span>}>Referencia</Pregunta>
                  <Input
                    value={referencia}
                    autoComplete="off"
                    aria-label="Referencia"
                    onChange={(e) => setReferencia(e.target.value)}
                    className={MEDIANO}
                  />
                  <Ejemplo visible={!referencia}>portón verde, frente a la panadería</Ejemplo>
                </div>
              </Paso>

              <Paso numero={3} listo={false} actual={pasoActual === 3}>
                <div>
                  <Pregunta>¿Cómo paga?</Pregunta>
                  <Opciones
                    nombre="pago"
                    valor={pago}
                    onCambiar={setPago}
                    opciones={MEDIOS_DE_PAGO.map((m) => ({
                      valor: m,
                      texto: MEDIO_DE_PAGO_LABEL[m],
                      // Solo el efectivo lleva dibujo: con cuatro botones, el ícono
                      // les quitaba el sitio a «Daviplata».
                      icono: m === 'efectivo' ? <Banknote className="size-5 shrink-0" /> : undefined,
                    }))}
                  />
                </div>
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
                            'h-12 min-w-0 flex-1 rounded-md border-2 px-2 text-lg font-semibold transition-colors duration-150',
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

                <div className="rounded-md border border-line">
                  <button
                    type="button"
                    onClick={() => setMasOpciones((v) => !v)}
                    aria-expanded={masOpciones}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-base font-semibold text-ink-secondary hover:bg-surface-sunk"
                  >
                    <span className="min-w-0 truncate">
                      Más opciones
                      <span className="ml-2 font-normal text-ink-muted">
                        {[
                          destino.trim() ? 'con destino' : '',
                          Number(cantidad) > 1 ? `${cantidad} taxis` : '',
                          movilBuscado ? `móvil ${movilBuscado}` : '',
                          notas.trim() ? 'con notas' : '',
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'destino, varios taxis, un móvil en particular'}
                      </span>
                    </span>
                    <ChevronDown className={cn('size-5 shrink-0 transition-transform', masOpciones && 'rotate-180')} />
                  </button>
                  {masOpciones ? (
                    <div className="space-y-3 border-t border-line p-3">
                      <div>
                        <Pregunta lado={<span className="font-normal text-ink-muted">si no se sabe, se toma al finalizar</span>}>
                          Destino
                        </Pregunta>
                        <Input value={destino} onChange={(e) => setDestino(e.target.value)} aria-label="Destino" className={MEDIANO} />
                        <Ejemplo visible={!destino}>Hospital Regional</Ejemplo>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div>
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
                        {/* Mandarla a un móvil es asignarla: pide «Relanzar y asignar». */}
                        {puedeDespachar ? (
                        <div>
                          <Pregunta
                            lado={
                              movilBuscado ? (
                                conductorDelMovil ? (
                                  <span>{conductorDelMovil.name}</span>
                                ) : (
                                  <span className="text-[var(--t-critical-ink)]">no está en turno</span>
                                )
                              ) : undefined
                            }
                          >
                            Un móvil en particular
                          </Pregunta>
                          <Input
                            value={movilPedido}
                            inputMode="numeric"
                            autoComplete="off"
                            onChange={(e) => setMovilPedido(e.target.value)}
                            aria-label="Móvil o placa"
                            className={cn(MEDIANO, 'tnum')}
                          />
                          <Ejemplo visible={!movilPedido}>045, o la placa UBP472</Ejemplo>
                        </div>
                        ) : null}
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <Pregunta>Pasajeros</Pregunta>
                          <Input type="number" min={1} max={8} value={pasajeros} onChange={(e) => setPasajeros(e.target.value)} className={MEDIANO} />
                        </div>
                        <div>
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
                        <Pregunta>Notas para el conductor</Pregunta>
                        <Textarea rows={2} maxLength={280} value={notas} onChange={(e) => setNotas(e.target.value)} className="text-lg" />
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
          <div className="relative min-h-80 flex-1">
            {/* MapLibre le pone `position: relative` a su contenedor: el que
                ocupa todo el hueco es este, y el mapa lo llena. */}
            <div className="absolute inset-0">
              <MapaDeCarrera
                punto={puntoEnElMapa}
                provisional={!punto}
                onMarcar={marcarEnElMapa}
                drivers={drivers}
                // Con una carrera en curso, el que se resalta es el taxi que ya va.
                resaltado={mostrandoActiva ? (activas.find((a) => a.driverId)?.driverId ?? null) : (masCercano?.driver.id ?? null)}
                className="size-full"
              />
            </div>
            <div className="pointer-events-none absolute inset-x-3 bottom-3 rounded-lg bg-ink px-4 py-3 text-on-ink shadow-lg">
              {!puntoEnElMapa ? (
                <p className="text-base text-on-ink-muted">
                  Al escribir la dirección, el mapa va al sitio y dice qué taxi libre está más cerca. Un clic en el mapa fija
                  el punto exacto.
                </p>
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
          </div>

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
      <footer className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-2 bg-ink px-5 py-3 text-on-ink">
        <div className="min-w-0 flex-1">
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
              <p className="truncate text-xl font-semibold">{frase}</p>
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
            'flex items-center gap-2 rounded-md px-6 py-3 text-xl font-bold transition-transform duration-150',
            listo && !guardando ? 'bg-brand text-on-brand hover:scale-[1.02]' : 'cursor-not-allowed bg-on-ink/15 text-on-ink-muted',
          )}
        >
          {guardando ? <Loader2 className="size-5 animate-spin" /> : <Plus className="size-5" strokeWidth={3} />}
          Crear carrera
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
  const base = 'inline-flex min-w-0 items-center gap-1.5';
  if (marcado) {
    return (
      <span className={base}>
        <MapPin className="size-4 shrink-0" />
        Punto fijado
        <button type="button" onClick={onQuitar} className="font-semibold underline underline-offset-2">
          quitar
        </button>
      </span>
    );
  }
  if (buscando) {
    return (
      <span className={cn(base, 'font-normal text-ink-muted')}>
        <Loader2 className="size-4 shrink-0 animate-spin" />
        Buscando…
      </span>
    );
  }
  if (lugar) {
    return (
      <span className={base}>
        <CheckCircle2 className="size-4 shrink-0" />
        <span className="truncate">Es «{lugar}» del catálogo</span>
      </span>
    );
  }
  if (google) {
    return (
      <span className={base}>
        <CheckCircle2 className="size-4 shrink-0" />
        Ubicada en el mapa
      </span>
    );
  }
  if (sinUbicar) {
    return (
      <span className={cn(base, 'text-[var(--t-warning-ink)]')} title="Puede marcar el punto con un clic en el mapa, o crearla así: el conductor lee la dirección.">
        <AlertTriangle className="size-4 shrink-0" />
        Sin ubicar: marque el punto o créela así
      </span>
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
  driver,
  puedeRelanzar,
  onAbrir,
  onRelanzada,
}: {
  activa: CarreraActiva;
  driver?: Driver;
  puedeRelanzar: boolean;
  onAbrir: () => void;
  onRelanzada: () => void;
}) {
  const [relanzando, setRelanzando] = useState(false);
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
            <Button
              size="lg"
              loading={relanzando}
              onClick={() => {
                setRelanzando(true);
                void actions
                  .relaunch(activa.id)
                  .catch(() => undefined)
                  .finally(() => {
                    setRelanzando(false);
                    onRelanzada();
                  });
              }}
            >
              Relanzar
            </Button>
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
 * Pregunta a la API cada pocos segundos en vez de depender del listado en
 * vivo: la carrera acaba de nacer y puede no estar todavía en él.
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
  const [relanzando, setRelanzando] = useState(false);
  const drivers = useLive((s) => s.drivers);
  const [ride, setRide] = useState<Ride | null>(null);
  const [ahora, setAhora] = useState(() => Date.now());
  /** Cuándo se vio por primera vez con taxi: desde ahí corre el plazo para quitarla. */
  const asignadaEn = useRef<number | null>(null);
  const quitar = useRef(onQuitar);
  quitar.current = onQuitar;

  const estado = ride?.status;
  const buscando = !estado || estado === 'PENDING' || estado === 'NOTIFIED';
  const sinTaxi = estado === 'UNASSIGNED';
  const conTaxi = estado === 'ASSIGNED' || estado === 'DRIVER_ARRIVED';

  useEffect(() => {
    let vivo = true;
    const leer = () =>
      api
        .get<ApiRideDetail>(`/v1/admin/rides/${pendiente.id}`)
        .then((fila) => {
          if (vivo) setRide(toRideDetail(fila));
        })
        .catch(() => undefined);
    void leer();
    const cada = window.setInterval(() => void leer(), buscando ? 2500 : 5000);
    const reloj = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => {
      vivo = false;
      window.clearInterval(cada);
      window.clearInterval(reloj);
    };
  }, [pendiente.id, buscando]);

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

  const driver = ride?.driverId ? drivers.find((d) => d.id === ride.driverId) : undefined;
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
        <p className="truncate text-lg font-semibold text-ink">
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
            Buscando taxi · {segundos} s{ronda ? ` · ${ronda.wave === 4 ? 'los más cercanos que hay' : `ronda ${ronda.wave}`}` : ''}
          </p>
        )}
      </div>
      {sinTaxi && puedeRelanzar ? (
        <Button
          size="lg"
          variant="primary"
          loading={relanzando}
          onClick={() => {
            setRelanzando(true);
            void actions
              .relaunch(pendiente.id)
              .catch(() => undefined)
              .finally(() => setRelanzando(false));
          }}
        >
          Relanzar
        </Button>
      ) : estado ? (
        <StatusPill tone={RIDE_STATUS_TONE[estado]} live={buscando}>
          {conTaxi ? 'Recién asignada' : RIDE_STATUS_LABEL[estado]}
        </StatusPill>
      ) : null}
    </li>
  );
}
