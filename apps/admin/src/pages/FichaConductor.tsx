import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Award, BadgeCheck, ListChecks, Pencil, UserRound } from 'lucide-react';
import type { CampoExtra, Capacidad } from '@tax/shared';
import { DRIVER_STATUS_LABEL, DRIVER_STATUS_TONE, formatRelative, formatTime, telefonoColombiano, valorDeCampoExtraValido } from '@tax/shared';
import { Button, EmptyState, Input, StatusPill, Tabs, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { usePuede } from '../api/queries';
import { useRefrescarDocumentos } from '../api/documentos';
import { useCifrasDeHoy } from '../api/informes';
import { useLive } from '../live/store';
import { movilDe } from '../map/taxis';
import { AvisoAlSalir } from '../components/AvisoAlSalir';
import {
  AccesoDelConductor,
  EditorDeVehiculos,
  EliminarConductor,
  EstadoDelConductor,
  PagosYServicios,
  useDispositivos,
} from '../components/ConductorAdmin';
import { camposExtraCambiados, camposExtraValidos, soloCamposEnUso, useCamposExtra } from '../components/CamposExtra';
import { PastillaDePapeles, estadoDeFecha, fechaCorta } from '../components/Papeles';
import {
  BarraDeCambios,
  Caja,
  Casilla,
  Cuadricula,
  Dato,
  EntradaDeFecha,
  Excepcion,
  TituloDeBloque,
  fechaValida,
  type DocumentoDeFicha,
  type ExcepcionVigente,
} from '../components/FichaPiezas';
import { TurnosYServicios } from '../components/Recorrido';

/**
 * La ficha de un conductor, en pantalla completa.
 *
 * 29/11/2026: toda su información en un solo sitio y un solo «Editar».
 * 04/12/2026: era muy larga; ahora va en pestañas con estilo de expediente
 * —Datos, Documentos, Vehículos y servicios, Acceso y estado, Turnos— bajo
 * una cabecera fija con lo de hoy y una franja con lo que falta.
 *
 * Sin «Gestionar conductores» se ve igual pero solo de lectura, y sin la
 * cédula, la dirección ni el contacto de emergencia: esos no salen de la API.
 */

interface DocumentoDeVehiculo {
  clave: string;
  nombre: string;
  venceEl: string | null;
  /** Llega con la API del 04/12/2026; antes no venía. */
  numero?: string | null;
}

/** Lo que se edita de cada vehículo desde la ficha del conductor (04/12/2026). */
interface BorradorDeVehiculo {
  internalNumber: string;
  brand: string;
  modelYear: string;
  capacity: string;
  role: string;
  docs: Record<string, { numero: string; venceEl: string }>;
}

interface Ficha {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  active: boolean;
  licenseCategory: string | null;
  licenseRestriction: string | null;
  personales: {
    cedula: string | null;
    cedulaIlegible: boolean;
    address: string | null;
    birthDate: string | null;
    emergencyName: string | null;
    emergencyPhone: string | null;
  } | null;
  documentos: DocumentoDeFicha[];
  vehiculos: {
    id: string;
    plate: string;
    internalNumber: string | null;
    brand: string | null;
    modelYear: number | null;
    capacity: number;
    active: boolean;
    role: string;
    /** `listado` si lo puso el listado maestro: la próxima carga manda sobre el rol. */
    origen?: string;
    vence: string | null;
    documentos: DocumentoDeVehiculo[];
  }[];
  excepcion: ExcepcionVigente | null;
  reglas: { bloqueo: boolean; diasDeAviso: number[] };
}

interface Borrador {
  code: string;
  name: string;
  phone: string;
  cedula: string;
  address: string;
  birthDate: string;
  emergencyName: string;
  emergencyPhone: string;
  licenseCategory: string;
  licenseRestriction: string;
  extra: Record<string, string>;
  docs: Record<string, { numero: string; venceEl: string }>;
  /** Medios de pago y servicios: van con «Guardar» desde el 04/12/2026. */
  capacidades: Capacidad[];
  /** Por id del vehículo. */
  vehiculos: Record<string, BorradorDeVehiculo>;
}

type Pestana = 'datos' | 'documentos' | 'vehiculos' | 'acceso' | 'turnos';

/** `+573105552190` → `3105552190`, que es como se digita. */
const local = (telefono: string | null | undefined) => (telefono ?? '').replace(/^\+57/, '');
/** `3105552190` → `310 555 2190`. */
const bonito = (digitos: string) =>
  digitos.length === 10 ? `${digitos.slice(0, 3)} ${digitos.slice(3, 6)} ${digitos.slice(6)}` : digitos;
/** `1052384771` → `1 052 384 771`, como se lee una cédula. */
const conPuntos = (cedula: string) => cedula.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

/** Los años cumplidos a una fecha `AAAA-MM-DD`. */
function edad(nacimiento: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nacimiento)) return null;
  const [a, m, d] = nacimiento.split('-').map(Number) as [number, number, number];
  const hoy = new Date();
  let anios = hoy.getFullYear() - a;
  if (hoy.getMonth() + 1 < m || (hoy.getMonth() + 1 === m && hoy.getDate() < d)) anios -= 1;
  return anios >= 0 && anios < 120 ? anios : null;
}

/** «Faltan 1 año y 8 meses», «Faltan 3 meses», «Faltan 12 días»; o el estado si ya venció. */
function cuantoFalta(dias: number): string {
  if (dias < 0) return 'Ya venció';
  if (dias === 0) return 'Vence hoy';
  if (dias < 60) return `Faltan ${dias} ${dias === 1 ? 'día' : 'días'}`;
  const meses = Math.round(dias / 30.4);
  if (meses < 12) return `Faltan ${meses} meses`;
  const anios = Math.floor(meses / 12);
  const resto = meses % 12;
  return `Faltan ${anios} ${anios === 1 ? 'año' : 'años'}${resto ? ` y ${resto} ${resto === 1 ? 'mes' : 'meses'}` : ''}`;
}

/** «en 9 días», «en 5 meses», «hace 3 días». */
function enCuanto(dias: number): string {
  if (dias < 0) return -dias === 1 ? 'venció ayer' : `venció hace ${-dias} días`;
  if (dias === 0) return 'vence hoy';
  if (dias < 60) return `en ${dias} ${dias === 1 ? 'día' : 'días'}`;
  return `en ${Math.round(dias / 30.4)} meses`;
}

function borradorDe(f: Ficha, extra: Record<string, string>, capacidades: readonly Capacidad[]): Borrador {
  return {
    code: f.code,
    name: f.name,
    phone: local(f.phone),
    cedula: f.personales?.cedula ?? '',
    address: f.personales?.address ?? '',
    birthDate: f.personales?.birthDate ?? '',
    emergencyName: f.personales?.emergencyName ?? '',
    emergencyPhone: local(f.personales?.emergencyPhone),
    licenseCategory: f.licenseCategory ?? '',
    licenseRestriction: f.licenseRestriction ?? '',
    extra: { ...extra },
    docs: Object.fromEntries(f.documentos.map((d) => [d.clave, { numero: d.numero ?? '', venceEl: d.venceEl ?? '' }])),
    capacidades: [...capacidades],
    vehiculos: Object.fromEntries(
      f.vehiculos.map((v) => [
        v.id,
        {
          internalNumber: v.internalNumber ?? '',
          brand: v.brand ?? '',
          modelYear: v.modelYear != null ? String(v.modelYear) : '',
          capacity: String(v.capacity),
          role: v.role,
          docs: Object.fromEntries(v.documentos.map((d) => [d.clave, { numero: d.numero ?? '', venceEl: d.venceEl ?? '' }])),
        },
      ]),
    ),
  };
}

/** Los datos de un vehículo que se editan desde aquí, con su nombre para la barra. */
const DATO_DE_VEHICULO: Record<'internalNumber' | 'brand' | 'modelYear' | 'capacity' | 'role', string> = {
  internalNumber: 'Móvil',
  brand: 'Marca',
  modelYear: 'Modelo',
  capacity: 'Puestos',
  role: 'Rol',
};

/** Misma lista de capacidades, sin importar el orden. */
const mismasCapacidades = (a: readonly Capacidad[], b: readonly Capacidad[]) => [...a].sort().join() === [...b].sort().join();

const ETIQUETA: Record<string, string> = {
  code: 'Código',
  name: 'Nombre',
  phone: 'Celular',
  cedula: 'Cédula',
  address: 'Dirección',
  birthDate: 'Nacimiento',
  emergencyName: 'Contacto de emergencia',
  emergencyPhone: 'Celular de emergencia',
  licenseCategory: 'Categoría de la licencia',
  licenseRestriction: 'Restricción',
};

export function FichaConductor() {
  const { driverId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const refrescarTodo = useRefrescarDocumentos();
  const puede = usePuede();
  const gestionar = puede('conductores.gestionar');
  const suspender = puede('conductores.suspender');
  const eliminar = puede('conductores.eliminar');
  const habilitar = puede('documentos.excepcion');
  const [pestana, setPestana] = useState<Pestana>('datos');

  const driver = useLive((s) => s.drivers.find((d) => d.id === driverId));
  const cargando = useLive((s) => s.loading);
  const rides = useLive((s) => s.rides);
  const cifras = useCifrasDeHoy(puede('reportes.ver'));
  const hoy = cifras.data?.conductores.find((c) => c.id === driverId);
  const enCurso = rides.find((r) => r.driverId === driverId && ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(r.status));
  const campos = useCamposExtra().data ?? [];
  const camposDelConductor = campos.filter((c) => c.entidad === 'conductor' && c.activo);
  const dispositivos = useDispositivos(driverId, gestionar);
  // El activo; si no hay, el último que usó: ya entró alguna vez (15/12/2026).
  const celular =
    (dispositivos.data ?? []).find((d) => !d.revokedAt) ??
    [...(dispositivos.data ?? [])].sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))[0];

  const ficha = useQuery({
    queryKey: ['ficha-conductor', driverId],
    queryFn: () => api.get<Ficha>(`/v1/admin/documentos/ficha/conductor/${driverId}`),
    enabled: Boolean(driverId),
    // Se comparte con la otra sección y con otras personas (05/12/2026): al
    // abrirse se lee de nuevo, y mientras está a la vista, cada 30 s.
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
  const f = ficha.data;
  const ventana = Math.max(...(f?.reglas.diasDeAviso ?? [30]));

  const [editando, setEditando] = useState(false);
  const [cambiandoVehiculos, setCambiandoVehiculos] = useState(false);
  /** Lo guardado ahora mismo: la ficha y lo que trae la flota en vivo (se recarga cada 15 s). */
  const guardado = useMemo(() => (f ? borradorDe(f, driver?.extra ?? {}, driver?.capacidades ?? []) : null), [f, driver?.extra, driver?.capacidades]);
  /*
   * Contra qué se compara al editar (05/12/2026): lo guardado al pulsar
   * «Editar», congelado. Si siguiera a la flota en vivo, un cambio que otra
   * persona hiciera mientras tanto aparecería aquí como cambio propio, y al
   * guardar se le pisaría con lo viejo.
   */
  const [congelado, setCongelado] = useState<Borrador | null>(null);
  const original = editando && congelado ? congelado : guardado;
  const [b, setB] = useState<Borrador | null>(null);
  const empezarAEditar = () => {
    setCambiandoVehiculos(false);
    setCongelado(guardado);
    setB(guardado);
    setEditando(true);
  };
  const [error, setError] = useState<string | null>(null);
  // Otra ficha: lo que se estaba editando era de la anterior.
  const [fichaDe, setFichaDe] = useState(driverId);
  if (fichaDe !== driverId) {
    setFichaDe(driverId);
    setEditando(false);
    setCambiandoVehiculos(false);
    setPestana('datos');
    setB(null);
    setError(null);
  }
  // Mientras no se edita, el borrador es lo guardado.
  useEffect(() => {
    if (!editando) setB(original);
  }, [original, editando]);
  const [guardando, setGuardando] = useState(false);

  /* ------------------------------------------------------ qué cambió --- */

  const cambios = useMemo(() => {
    if (!b || !original || !f) return [] as string[];
    const lista: string[] = [];
    for (const clave of Object.keys(ETIQUETA) as (keyof typeof ETIQUETA)[]) {
      if ((b as unknown as Record<string, string>)[clave] !== (original as unknown as Record<string, string>)[clave]) lista.push(ETIQUETA[clave]!);
    }
    for (const d of f.documentos) {
      const ahora = b.docs[d.clave];
      const antes = original.docs[d.clave];
      if (!ahora || !antes) continue;
      if (ahora.venceEl !== antes.venceEl) lista.push(`Vence ${d.nombre}`);
      if (ahora.numero !== antes.numero) lista.push(`Número de ${d.nombre}`);
    }
    if (JSON.stringify(soloCamposEnUso(campos, 'conductor', b.extra)) !== JSON.stringify(soloCamposEnUso(campos, 'conductor', original.extra))) {
      lista.push('Datos de la empresa');
    }
    if (!mismasCapacidades(b.capacidades, original.capacidades)) lista.push('Medios de pago y servicios');
    for (const v of f.vehiculos) {
      const ahora = b.vehiculos[v.id];
      const antes = original.vehiculos[v.id];
      if (!ahora || !antes) continue;
      for (const [campo, nombre] of Object.entries(DATO_DE_VEHICULO) as [keyof typeof DATO_DE_VEHICULO, string][]) {
        if (ahora[campo] !== antes[campo]) lista.push(`${nombre} de ${v.plate}`);
      }
      for (const d of v.documentos) {
        const doc = ahora.docs[d.clave];
        const docAntes = antes.docs[d.clave];
        if (!doc || !docAntes) continue;
        if (doc.venceEl !== docAntes.venceEl) lista.push(`Vence ${d.nombre} de ${v.plate}`);
        if (doc.numero !== docAntes.numero) lista.push(`Número de ${d.nombre} de ${v.plate}`);
      }
    }
    return lista;
  }, [b, original, f, campos]);

  /* ---------------------------------------------------------- errores --- */

  const errores = useMemo(() => {
    if (!b || !original) return {} as Record<string, string>;
    const e: Record<string, string> = {};
    if (b.code !== original.code && !/^\d{1,10}$/.test(b.code.trim())) e.code = 'Solo números, hasta 10 dígitos';
    if (b.name.trim().length < 3) e.name = 'Escriba el nombre completo';
    if (b.phone !== original.phone && !/^\+57\d{10}$/.test(telefonoColombiano(b.phone))) e.phone = 'Son 10 dígitos y empieza por 3';
    if (b.cedula !== original.cedula && !/^\d{6,10}$/.test(b.cedula)) e.cedula = 'Entre 6 y 10 dígitos, sin puntos';
    if (b.emergencyPhone && b.emergencyPhone !== original.emergencyPhone && !/^\+57\d{10}$/.test(telefonoColombiano(b.emergencyPhone))) {
      e.emergencyPhone = 'Son 10 dígitos';
    }
    if (!fechaValida(b.birthDate)) e.birthDate = 'La fecha de nacimiento no es una fecha';
    else if (b.birthDate && b.birthDate > new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' })) e.birthDate = 'La fecha de nacimiento no puede ser futura';
    for (const [clave, v] of Object.entries(b.docs)) {
      if (!fechaValida(v.venceEl)) e[`doc-${clave}`] = 'Una fecha de vencimiento no es una fecha';
    }
    if (!camposExtraValidos(campos, 'conductor', b.extra)) e.extra = 'Revise los datos de la empresa';
    for (const [id, v] of Object.entries(b.vehiculos)) {
      const antes = original.vehiculos[id];
      if (v.modelYear !== antes?.modelYear && v.modelYear && !(/^\d{4}$/.test(v.modelYear) && Number(v.modelYear) >= 1980 && Number(v.modelYear) <= 2035)) {
        e[`veh-${id}-modelYear`] = 'El modelo es un año entre 1980 y 2035';
      }
      if (v.capacity !== antes?.capacity && !(/^\d{1,2}$/.test(v.capacity) && Number(v.capacity) >= 1 && Number(v.capacity) <= 20)) {
        e[`veh-${id}-capacity`] = 'Los puestos van de 1 a 20';
      }
      for (const [clave, d] of Object.entries(v.docs)) {
        if (!fechaValida(d.venceEl)) e[`veh-${id}-doc-${clave}`] = 'Una fecha de vencimiento de un vehículo no es una fecha';
      }
    }
    /*
     * Un carro que otra persona le quitó mientras se editaba ya no se ve
     * (05/12/2026): si lo escrito en él no sirve, se dice cuál es el problema
     * en vez de nombrar una casilla que no está en pantalla.
     */
    const visibles = new Set((f?.vehiculos ?? []).map((v) => v.id));
    for (const clave of Object.keys(e)) {
      const id = /^veh-(.+?)-(modelYear|capacity|doc-)/.exec(clave)?.[1];
      if (id && !visibles.has(id)) {
        e[clave] = 'Mientras usted editaba, otra persona le quitó un vehículo y lo escrito en él no es válido. Pulse «Descartar» y vuelva a editar.';
      }
    }
    return e;
  }, [b, original, campos, f?.vehiculos]);

  /* ------------------------------------------------ lo que falta llenar --- */

  /** Los datos vacíos que conviene tener: cuentan en «Faltan N datos». */
  const faltan = useMemo(() => {
    if (!b) return [] as string[];
    const lista: string[] = [];
    if (!b.phone) lista.push('Celular');
    if (f?.personales) {
      if (!b.cedula) lista.push('Cédula');
      if (!b.birthDate) lista.push('Nacimiento');
      if (!b.address.trim()) lista.push('Dirección');
      if (!b.emergencyName.trim()) lista.push('Contacto de emergencia');
      if (!b.emergencyPhone) lista.push('Celular de emergencia');
    }
    for (const c of camposDelConductor) if (!(b.extra[c.id] ?? '').trim()) lista.push(c.nombre);
    return lista;
  }, [b, f?.personales, camposDelConductor]);

  /** Lo más urgente de los documentos, del conductor y de sus vehículos. */
  const masUrgente = useMemo(() => {
    if (!f) return null;
    const todos = [
      ...f.documentos.map((d) => ({ nombre: d.nombre, de: null as string | null, venceEl: d.venceEl })),
      ...f.vehiculos.filter((v) => v.active).flatMap((v) => v.documentos.map((d) => ({ nombre: d.nombre, de: v.plate, venceEl: d.venceEl }))),
    ]
      .map((d) => ({ ...d, ...estadoDeFecha(d.venceEl, ventana) }))
      .filter((d) => d.estado === 'vencido' || d.estado === 'por-vencer')
      .sort((x, y) => (x.dias ?? 0) - (y.dias ?? 0));
    return todos[0] ?? null;
  }, [f, ventana]);

  /** Cuántos documentos hay en cada estado, para el resumen de la pestaña. */
  const resumen = useMemo(() => {
    const cuenta = { alDia: 0, porVencer: 0, vencidos: 0 };
    if (!f || !b) return cuenta;
    const fechas = [
      ...f.documentos.map((d) => b.docs[d.clave]?.venceEl ?? d.venceEl),
      ...f.vehiculos.filter((v) => v.active).flatMap((v) => v.documentos.map((d) => b.vehiculos[v.id]?.docs[d.clave]?.venceEl ?? d.venceEl)),
    ];
    for (const fecha of fechas) {
      const { estado } = estadoDeFecha(fecha, ventana);
      if (estado === 'vencido') cuenta.vencidos += 1;
      else if (estado === 'por-vencer') cuenta.porVencer += 1;
      else if (estado === 'al-dia') cuenta.alDia += 1;
    }
    return cuenta;
  }, [f, b, ventana]);

  /** Para ir a la primera casilla vacía al pulsar «Llenar lo que falta». */
  const datosRef = useRef<HTMLDivElement>(null);
  const [irAFalta, setIrAFalta] = useState(false);
  useEffect(() => {
    if (!irAFalta || !editando || pestana !== 'datos') return;
    setIrAFalta(false);
    const primera = datosRef.current?.querySelector<HTMLInputElement>('[data-falta] input');
    primera?.focus();
  }, [irAFalta, editando, pestana]);

  /** Enter en un campo de Datos salta a la siguiente casilla vacía. */
  const enterALaSiguiente = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    const campos = Array.from(datosRef.current?.querySelectorAll<HTMLInputElement>('input') ?? []);
    const desde = campos.indexOf(e.target);
    const siguiente = campos.slice(desde + 1).find((c) => !c.value.trim()) ?? campos[desde + 1];
    siguiente?.focus();
  };

  const guardar = async () => {
    if (!b || !original || !f) return;
    if (Object.keys(errores).length > 0) {
      setError(`Revise: ${Object.values(errores)[0]}`);
      return;
    }
    setGuardando(true);
    setError(null);
    /*
     * Lo que ya quedó guardado, paso a paso (05/12/2026). Si algo falla a
     * mitad de camino, lo guardado deja de contar como pendiente y no se
     * vuelve a mandar: solo queda resaltado lo que de verdad falta.
     */
    let hecho: Borrador = original;
    const ponVehiculoHecho = (id: string, cambio: Partial<BorradorDeVehiculo>) => {
      const v = hecho.vehiculos[id];
      if (v) hecho = { ...hecho, vehiculos: { ...hecho.vehiculos, [id]: { ...v, ...cambio } } };
    };
    try {
      const cuerpo: Record<string, unknown> = {};
      if (b.code !== original.code) cuerpo.code = b.code.trim();
      // Con las que tenía al abrir: solo cuenta lo que se marcó o desmarcó aquí.
      if (!mismasCapacidades(b.capacidades, original.capacidades)) {
        cuerpo.capacidades = b.capacidades;
        cuerpo.capacidadesAntes = original.capacidades;
      }
      if (b.name !== original.name) cuerpo.name = b.name.trim();
      if (b.phone !== original.phone) cuerpo.phone = telefonoColombiano(b.phone);
      if (b.cedula !== original.cedula) cuerpo.cedula = b.cedula;
      if (b.address !== original.address) cuerpo.address = b.address.trim() || null;
      if (b.birthDate !== original.birthDate) cuerpo.birthDate = b.birthDate || null;
      if (b.emergencyName !== original.emergencyName) cuerpo.emergencyName = b.emergencyName.trim() || null;
      if (b.emergencyPhone !== original.emergencyPhone) cuerpo.emergencyPhone = b.emergencyPhone ? telefonoColombiano(b.emergencyPhone) : null;
      if (b.licenseCategory !== original.licenseCategory) cuerpo.licenseCategory = b.licenseCategory.trim() || null;
      if (b.licenseRestriction !== original.licenseRestriction) cuerpo.licenseRestriction = b.licenseRestriction.trim() || null;
      const extraCambiado = camposExtraCambiados(campos, 'conductor', b.extra, original.extra);
      if (Object.keys(extraCambiado).length > 0) cuerpo.extra = extraCambiado;
      if (Object.keys(cuerpo).length > 0) await api.patch(`/v1/admin/drivers/${f.id}`, cuerpo);
      // Todo lo del conductor va en ese único envío: ya es lo guardado.
      hecho = { ...b, docs: hecho.docs, vehiculos: hecho.vehiculos };

      // Cada documento que cambió, por la misma puerta, sea fijo o agregado.
      for (const d of f.documentos) {
        const ahora = b.docs[d.clave];
        const antes = original.docs[d.clave];
        // Un documento que apareció mientras se editaba no tiene borrador: no se toca.
        if (!ahora || !antes || (ahora.venceEl === antes.venceEl && ahora.numero === antes.numero)) continue;
        await api.put('/v1/admin/documentos/valor', {
          entidad: 'conductor',
          de: f.id,
          clave: d.clave,
          ...(ahora.venceEl !== antes.venceEl ? { venceEl: ahora.venceEl || null } : {}),
          ...(ahora.numero !== antes.numero ? { numero: ahora.numero.trim() || null } : {}),
        });
        hecho = { ...hecho, docs: { ...hecho.docs, [d.clave]: ahora } };
      }

      /*
       * Sus vehículos (04/12/2026): los datos y los documentos. Se recorre lo
       * que se editó, no la ficha vuelta a leer (05/12/2026): si mientras
       * tanto otra persona le quitó un carro, lo escrito de ese carro igual se
       * guarda en el carro.
       */
      for (const vehicleId of Object.keys(b.vehiculos)) {
        const v = { id: vehicleId };
        const ahora = b.vehiculos[vehicleId];
        const antes = original.vehiculos[vehicleId];
        if (!ahora || !antes) continue;
        const delCarro: Record<string, unknown> = {};
        if (ahora.internalNumber !== antes.internalNumber) delCarro.internalNumber = ahora.internalNumber.trim() || null;
        if (ahora.brand !== antes.brand) delCarro.brand = ahora.brand.trim() || null;
        if (ahora.modelYear !== antes.modelYear) delCarro.modelYear = ahora.modelYear ? Number(ahora.modelYear) : null;
        if (ahora.capacity !== antes.capacity) delCarro.capacity = Number(ahora.capacity);
        if (Object.keys(delCarro).length > 0) {
          await api.patch(`/v1/admin/vehicles/${v.id}`, delCarro);
          ponVehiculoHecho(v.id, { internalNumber: ahora.internalNumber, brand: ahora.brand, modelYear: ahora.modelYear, capacity: ahora.capacity });
        }
        for (const clave of Object.keys(ahora.docs)) {
          const doc = ahora.docs[clave];
          const docAntes = antes.docs[clave];
          if (!doc || !docAntes || (doc.venceEl === docAntes.venceEl && doc.numero === docAntes.numero)) continue;
          await api.put('/v1/admin/documentos/valor', {
            entidad: 'vehiculo',
            de: v.id,
            clave,
            ...(doc.venceEl !== docAntes.venceEl ? { venceEl: doc.venceEl || null } : {}),
            ...(doc.numero !== docAntes.numero ? { numero: doc.numero.trim() || null } : {}),
          });
          const hv = hecho.vehiculos[v.id];
          if (hv) ponVehiculoHecho(v.id, { docs: { ...hv.docs, [clave]: doc } });
        }
      }

      /*
       * Los roles al final, después de los datos de todos los carros
       * (05/12/2026): si mientras se editaba otra persona le quitó uno de los
       * carros, ese rol ya no aplica. No traba el guardado: se avisa y sigue.
       */
      let rolesSinCarro = 0;
      for (const vehicleId of Object.keys(b.vehiculos)) {
        const ahora = b.vehiculos[vehicleId];
        const antes = original.vehiculos[vehicleId];
        if (!ahora || !antes || ahora.role === antes.role) continue;
        try {
          await api.patch(`/v1/admin/drivers/${f.id}/vehicles/${vehicleId}`, { role: ahora.role });
        } catch (causa) {
          if (!(causa instanceof ApiError && causa.status === 404)) throw causa;
          rolesSinCarro += 1;
        }
        ponVehiculoHecho(vehicleId, { role: ahora.role });
      }

      // Vehículos, la ficha de cada vehículo y Documentos leen esto mismo. Si
      // releer falla, lo guardado igual quedó guardado: no se dice lo contrario.
      await Promise.all([ficha.refetch(), refrescarTodo(), qc.invalidateQueries({ queryKey: ['cedula', f.id] })]).catch(() => undefined);
      toast.push({ tone: 'positive', title: 'Cambios guardados', description: `${b.name.trim()} · código ${b.code.trim()}` });
      if (rolesSinCarro > 0) {
        toast.push({
          tone: 'warning',
          title: rolesSinCarro === 1 ? 'Un rol no se cambió' : `${rolesSinCarro} roles no se cambiaron`,
          description: 'Mientras usted editaba, otra persona le quitó ese vehículo a este conductor.',
        });
      }
      setEditando(false);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Revise la conexión.');
      // Parte pudo haberse guardado: deja de contar como pendiente, y se
      // vuelve a leer para que el resto de la pantalla muestre lo que es.
      setCongelado(hecho);
      void Promise.all([ficha.refetch(), refrescarTodo()]).catch(() => undefined);
    } finally {
      setGuardando(false);
    }
  };

  const descartar = () => {
    setB(original);
    setError(null);
    setEditando(false);
  };

  /* ------------------------------------------------------------ vista --- */

  if (!driver || !f || !b) {
    return (
      <div className="p-5">
        <Volver />
        {ficha.isError && !(ficha.error instanceof ApiError && ficha.error.status === 404) ? (
          <EmptyState
            icon={<UserRound className="size-4" />}
            title="No se pudo cargar la ficha"
            description={ficha.error instanceof ApiError ? ficha.error.message : 'Revise la conexión.'}
            action={<Button loading={ficha.isFetching} onClick={() => void ficha.refetch()}>Reintentar</Button>}
          />
        ) : ficha.isError || (!cargando && !driver) ? (
          <EmptyState
            icon={<UserRound className="size-4" />}
            title="No se encontró ese conductor"
            description="Puede que se haya eliminado. Vuelva a Conductores y búsquelo."
            action={<Button onClick={() => navigate('/conductores')}>Ir a Conductores</Button>}
          />
        ) : (
          <p className="mt-4 text-base text-ink-muted">Cargando la ficha…</p>
        )}
      </div>
    );
  }

  const pon = (campo: keyof Borrador) => (valor: string) => setB((actual) => (actual ? { ...actual, [campo]: valor } : actual));
  const cambio = (campo: keyof Borrador) => editando && (b as unknown as Record<string, unknown>)[campo] !== (original as unknown as Record<string, unknown>)[campo];
  /** Un dato de uno de sus vehículos. */
  const ponVehiculo = (id: string, campo: Exclude<keyof BorradorDeVehiculo, 'docs'>) => (valor: string) =>
    setB((actual) => {
      const v = actual?.vehiculos[id];
      return actual && v ? { ...actual, vehiculos: { ...actual.vehiculos, [id]: { ...v, [campo]: valor } } } : actual;
    });
  /** La fecha o el número de un documento de uno de sus vehículos. */
  const ponDocDeVehiculo = (id: string, clave: string, campo: 'numero' | 'venceEl', valor: string) =>
    setB((actual) => {
      const v = actual?.vehiculos[id];
      const doc = v?.docs[clave];
      return actual && v && doc
        ? { ...actual, vehiculos: { ...actual.vehiculos, [id]: { ...v, docs: { ...v.docs, [clave]: { ...doc, [campo]: valor } } } } }
        : actual;
    });
  const cambioDeVehiculo = (id: string, campo: Exclude<keyof BorradorDeVehiculo, 'docs'>) =>
    editando && b.vehiculos[id]?.[campo] !== original?.vehiculos[id]?.[campo];
  const movil = movilDe(driver) ?? f.vehiculos.find((v) => v.internalNumber)?.internalNumber ?? null;
  const placa = driver.vehicle.plate && driver.vehicle.plate !== '—' ? driver.vehicle.plate : (f.vehiculos[0]?.plate ?? null);
  const iniciales = f.name.split(/\s+/).slice(0, 2).map((p) => p.charAt(0)).join('').toUpperCase();
  const papeles = estadoDeFecha(driver.papelesVence, ventana);
  const anios = edad(b.birthDate);
  // Las columnas del cuadro de vehículos: los documentos que se le exigen a un carro.
  const columnas = f.vehiculos[0]?.documentos.map((d) => ({ clave: d.clave, nombre: d.nombre })) ?? [];
  const llenarLoQueFalta = () => {
    setPestana('datos');
    empezarAEditar();
    setIrAFalta(true);
  };

  const marca = (estado: 'vencido' | 'por-vencer' | null) =>
    estado ? (
      <span
        className={cn(
          'ml-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-micro font-bold text-white',
          estado === 'vencido' ? 'bg-danger-fill' : 'bg-[var(--brand-strong)]',
        )}
      >
        !
      </span>
    ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AvisoAlSalir hayCambios={editando && cambios.length > 0} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-6xl px-5 pb-8">
          <div className="pt-4">
            <Volver />
          </div>

          {/* ------------------------------------------------- cabecera --- */}
          <header className="mt-3 flex flex-wrap items-center gap-4 rounded-lg bg-ink px-5 py-4 text-on-ink">
            <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-brand text-lg font-bold text-on-brand">
              {iniciales}
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-[1.375rem] font-semibold leading-tight">{f.name}</h1>
              <p className="mt-1 flex flex-wrap items-center gap-2 text-base text-on-ink-muted">
                {movil ? <span className="tnum rounded bg-brand px-1.5 font-semibold text-on-brand">Móvil {movil}</span> : null}
                {placa ? <span className="tnum rounded-sm border border-on-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink">{placa}</span> : null}
                <span>código {f.code}</span>
                {f.phone ? <span className="tnum">· {bonito(local(f.phone))}</span> : null}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {driver.suspendidoHasta && new Date(driver.suspendidoHasta).getTime() > Date.now() ? (
                <StatusPill tone="critical" inverse>Suspendido</StatusPill>
              ) : driver.active === false ? (
                <StatusPill tone="neutral" inverse>No recibe carreras</StatusPill>
              ) : (
                <StatusPill tone={DRIVER_STATUS_TONE[driver.status]} inverse>{DRIVER_STATUS_LABEL[driver.status]}</StatusPill>
              )}
              {/*
                Donde hay algo que editar con «Editar» (04/12/2026): Datos,
                Documentos y Vehículos y servicios. Es un solo modo: al
                cambiar de pestaña lo escrito se conserva. Acceso y estado
                tiene sus propios botones; Turnos es historia.
              */}
              {gestionar && !editando && (pestana === 'datos' || pestana === 'documentos' || pestana === 'vehiculos') ? (
                <Button
                  variant="primary"
                  icon={<Pencil className="size-4" />}
                  onClick={empezarAEditar}
                >
                  Editar
                </Button>
              ) : null}
              {/* A la vista desde el 06/12/2026: antes solo estaba al final de «Acceso y estado». */}
              {eliminar && !editando ? <EliminarConductor driver={driver} rideCode={enCurso?.code} comoBoton /> : null}
            </div>
          </header>

          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Cifra etiqueta="Carreras hoy" valor={hoy ? String(hoy.asignadas) : cifras.data ? '0' : '—'} nota={hoy ? `${hoy.finalizadas} terminadas` : undefined} />
            <Cifra
              etiqueta="Aceptación hoy"
              valor={hoy?.tasaAceptacion != null ? `${Math.round(hoy.tasaAceptacion * 100)} %` : '—'}
              nota={hoy?.ofertas ? `de ${hoy.ofertas} ofertas` : undefined}
            />
            <Cifra etiqueta="En turno desde" valor={driver.shiftStartedAt ? formatTime(driver.shiftStartedAt) : 'Sin turno'} />
            <Cifra
              etiqueta="App del conductor"
              valor={celular?.lastSeenAt ? formatRelative(celular.lastSeenAt) : dispositivos.data ? (celular ? 'Sin actividad' : 'Nunca ha entrado') : dispositivos.isLoading && gestionar ? '…' : '—'}
              nota={celular?.revokedAt ? 'sesión cerrada: debe volver a entrar' : celular?.lastSeenAt ? 'última vez que se vio el celular' : undefined}
            />
          </div>

          {(gestionar && faltan.length > 0) || masUrgente ? (
            <div
              className={cn(
                'mt-3 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-2.5',
                masUrgente?.estado === 'vencido'
                  ? 'border-[var(--danger-line)] bg-[var(--danger-tint)] text-danger'
                  : 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-brand-ink',
              )}
            >
              <ListChecks className="size-5 shrink-0" />
              <p className="min-w-0 flex-1 text-base">
                {[
                  gestionar && faltan.length > 0 ? `Faltan ${faltan.length} ${faltan.length === 1 ? 'dato' : 'datos'}` : null,
                  masUrgente
                    ? `${masUrgente.nombre}${masUrgente.de ? ` del vehículo ${masUrgente.de}` : ''} ${masUrgente.texto.charAt(0).toLowerCase()}${masUrgente.texto.slice(1)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              {gestionar && faltan.length > 0 && !editando ? (
                <Button variant="primary" size="sm" onClick={llenarLoQueFalta}>
                  Llenar lo que falta
                </Button>
              ) : null}
            </div>
          ) : null}

          {f.reglas.bloqueo && papeles.estado === 'vencido' && !f.excepcion ? (
            <p className="tone-critical mt-3 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-2.5 text-base font-medium text-[var(--tone-ink)]">
              Tiene un documento vencido. Si bloquea, no puede abrir turno hasta que se actualice la fecha o se le habilite por excepción.
            </p>
          ) : null}

          <div className="mt-4">
            <Tabs
              value={pestana}
              onChange={setPestana}
              options={[
                {
                  value: 'datos',
                  label: (
                    <span className="inline-flex items-center">
                      Datos
                      {gestionar && faltan.length > 0 ? (
                        <span className="ml-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--brand-strong)] px-1 text-micro font-bold text-white">
                          {faltan.length}
                        </span>
                      ) : null}
                    </span>
                  ),
                },
                {
                  value: 'documentos',
                  label: (
                    <span className="inline-flex items-center">
                      Documentos
                      {marca(resumen.vencidos > 0 ? 'vencido' : resumen.porVencer > 0 ? 'por-vencer' : null)}
                    </span>
                  ),
                },
                { value: 'vehiculos', label: 'Vehículos y servicios' },
                { value: 'acceso', label: 'Acceso y estado' },
                { value: 'turnos', label: 'Turnos' },
              ]}
            />
          </div>

          {/* Mientras guarda no se escribe: al terminar se cierra la edición y se perdería. */}
          <fieldset disabled={guardando} className="min-w-0">
          {/* ---------------------------------------------------- Datos --- */}
          {pestana === 'datos' ? (
            <div ref={datosRef} onKeyDown={editando ? enterALaSiguiente : undefined} className="mt-5">
              <TituloDeBloque lado={editando ? 'Enter pasa a la siguiente casilla vacía' : undefined}>Identificación</TituloDeBloque>
              <Caja>
                <Cuadricula>
                  <Casilla ancha>
                    <Dato etiqueta="Nombre completo" valor={b.name} editando={editando} onCambiar={pon('name')} cambiado={cambio('name')} error={editando ? errores.name : undefined} maxLength={120} />
                  </Casilla>
                  <Casilla>
                    <Dato
                      etiqueta="Código"
                      valor={b.code}
                      editando={editando}
                      onCambiar={(v) => pon('code')(v.replace(/\D/g, ''))}
                      cambiado={cambio('code')}
                      error={editando ? errores.code : undefined}
                      ayuda={
                        f.personales && !f.personales.cedula && !f.personales.cedulaIlegible
                          ? 'Sin cédula registrada entra a la app con este código: avísele si lo cambia. El anterior queda reservado.'
                          : 'Con este se le conoce en el panel. Si lo cambia, el anterior queda reservado: no se le da a nadie más.'
                      }
                      tipo="tel"
                      mono
                      maxLength={10}
                    />
                  </Casilla>
                  {f.personales ? (
                    <Casilla>
                      <Dato
                        etiqueta="Cédula"
                        valor={b.cedula}
                        mostrar={conPuntos(b.cedula)}
                        editando={editando}
                        onCambiar={(v) => pon('cedula')(v.replace(/\D/g, ''))}
                        cambiado={cambio('cedula')}
                        error={editando ? errores.cedula : undefined}
                        ayuda={f.personales.cedulaIlegible ? 'Está registrada pero no se puede mostrar: escríbala de nuevo.' : undefined}
                        tipo="tel"
                        mono
                        maxLength={10}
                        falta={gestionar}
                      />
                    </Casilla>
                  ) : null}
                  {f.personales ? (
                    <Casilla>
                      <Dato
                        etiqueta="Fecha de nacimiento"
                        valor={b.birthDate}
                        mostrar={`${fechaCorta(b.birthDate)}${anios != null ? ` · ${anios} años` : ''}`}
                        editando={editando}
                        onCambiar={pon('birthDate')}
                        cambiado={cambio('birthDate')}
                        tipo="fecha"
                        pasado
                        error={editando ? errores.birthDate : undefined}
                        falta={gestionar}
                      />
                    </Casilla>
                  ) : null}
                  <Casilla>
                    <Dato
                      etiqueta="Celular"
                      valor={b.phone}
                      mostrar={`+57 ${bonito(b.phone)}`}
                      editando={editando}
                      onCambiar={(v) => pon('phone')(v.replace(/\D/g, ''))}
                      cambiado={cambio('phone')}
                      error={editando ? errores.phone : undefined}
                      tipo="tel"
                      mono
                      maxLength={10}
                      prefijo="+57"
                      falta={gestionar}
                    />
                  </Casilla>
                  {f.personales ? (
                    <Casilla>
                      <Dato etiqueta="Dirección" valor={b.address} editando={editando} onCambiar={pon('address')} cambiado={cambio('address')} maxLength={160} falta={gestionar} />
                    </Casilla>
                  ) : null}
                </Cuadricula>
              </Caja>

              {f.personales ? (
                <>
                  <TituloDeBloque>En caso de emergencia</TituloDeBloque>
                  <Caja>
                    <Cuadricula columnas={2}>
                      <Casilla>
                        <Dato etiqueta="Llamar a" valor={b.emergencyName} editando={editando} onCambiar={pon('emergencyName')} cambiado={cambio('emergencyName')} maxLength={120} falta={gestionar} />
                      </Casilla>
                      <Casilla>
                        <Dato
                          etiqueta="Celular"
                          valor={b.emergencyPhone}
                          mostrar={`+57 ${bonito(b.emergencyPhone)}`}
                          editando={editando}
                          onCambiar={(v) => pon('emergencyPhone')(v.replace(/\D/g, ''))}
                          cambiado={cambio('emergencyPhone')}
                          error={editando ? errores.emergencyPhone : undefined}
                          tipo="tel"
                          mono
                          maxLength={10}
                          prefijo="+57"
                          falta={gestionar}
                        />
                      </Casilla>
                    </Cuadricula>
                  </Caja>
                </>
              ) : (
                <p className="mt-4 text-base text-ink-muted">La cédula, la dirección y el contacto de emergencia solo los ve quien puede gestionar conductores.</p>
              )}

              {camposDelConductor.length > 0 ? (
                <>
                  <TituloDeBloque lado="Se definen en Sistema">Datos de la empresa</TituloDeBloque>
                  <Caja>
                    <Cuadricula columnas={2}>
                      {camposDelConductor.map((c) => (
                        <Casilla key={c.id}>
                          <DatoExtra
                            campo={c}
                            valor={b.extra[c.id] ?? ''}
                            original={original?.extra[c.id] ?? ''}
                            editando={editando}
                            falta={gestionar}
                            onCambiar={(v) => setB((actual) => (actual ? { ...actual, extra: { ...actual.extra, [c.id]: v } } : actual))}
                          />
                        </Casilla>
                      ))}
                    </Cuadricula>
                  </Caja>
                </>
              ) : null}
            </div>
          ) : null}

          {/* ----------------------------------------------- Documentos --- */}
          {pestana === 'documentos' ? (
            <div className="mt-5">
              <div className="grid grid-cols-3 gap-2">
                <Cifra etiqueta="Al día" valor={String(resumen.alDia)} />
                <Cifra etiqueta={`Vencen en ${ventana} días`} valor={String(resumen.porVencer)} tono={resumen.porVencer > 0 ? 'aviso' : undefined} />
                <Cifra etiqueta="Vencidos" valor={String(resumen.vencidos)} tono={resumen.vencidos > 0 ? 'peligro' : undefined} />
              </div>

              <TituloDeBloque
                lado={
                  editando ? undefined : [b.licenseCategory ? `Licencia ${b.licenseCategory}` : null, b.licenseRestriction || null].filter(Boolean).join(' · ') || undefined
                }
              >
                Del conductor
              </TituloDeBloque>
              {f.documentos.length === 0 ? (
                <p className="text-base text-ink-muted">No se le exige ninguno. Se agregan en Documentos, «Qué se exige».</p>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {f.documentos.map((d) => (
                    <TarjetaDeDocumento
                      key={d.clave}
                      documento={d}
                      valor={b.docs[d.clave] ?? { numero: d.numero ?? '', venceEl: d.venceEl ?? '' }}
                      // Uno que se empezó a exigir mientras se editaba no tiene
                      // borrador: se ve, pero se llena después de guardar.
                      editando={editando && Boolean(b.docs[d.clave] && original?.docs[d.clave])}
                      ventana={ventana}
                      onCambiar={(campo, valor) =>
                        setB((actual) => (actual ? { ...actual, docs: { ...actual.docs, [d.clave]: { ...actual.docs[d.clave]!, [campo]: valor } } } : actual))
                      }
                    />
                  ))}
                </div>
              )}
              {editando ? (
                <div className="mt-3">
                  <Caja>
                    <Cuadricula columnas={2}>
                      <Casilla>
                        <Dato etiqueta="Categoría de la licencia" valor={b.licenseCategory} editando onCambiar={(v) => pon('licenseCategory')(v.toUpperCase())} cambiado={cambio('licenseCategory')} placeholder="C1" maxLength={10} />
                      </Casilla>
                      <Casilla>
                        <Dato etiqueta="Restricción" valor={b.licenseRestriction} editando onCambiar={pon('licenseRestriction')} cambiado={cambio('licenseRestriction')} placeholder="Usa lentes" maxLength={120} />
                      </Casilla>
                    </Cuadricula>
                  </Caja>
                </div>
              ) : null}

              <TituloDeBloque lado={editando ? 'Son del vehículo: cambian también para los demás que lo manejan' : 'Fecha y número de cada documento'}>
                De sus vehículos
              </TituloDeBloque>
              {f.vehiculos.length === 0 ? (
                <p className="text-base text-ink-muted">No tiene vehículos asignados.</p>
              ) : (
                <Caja>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[34rem] text-left text-base">
                      <thead className="bg-surface-sunk text-micro font-semibold uppercase tracking-[0.05em] text-ink-muted">
                        <tr>
                          <th className="px-4 py-2 font-semibold">Vehículo</th>
                          {columnas.map((c) => (
                            <th key={c.clave} className="px-4 py-2 font-semibold">
                              {c.nombre}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {f.vehiculos.map((v) => (
                          <tr key={v.id} className={cn('border-t border-line', !v.active && 'text-ink-muted')}>
                            <td className="px-4 py-2.5">
                              <Link to={`/vehiculos/${v.id}`} className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink hover:underline">
                                {v.plate}
                              </Link>
                              <span className="block text-micro text-ink-muted">
                                {v.internalNumber ? `móvil ${v.internalNumber}` : 'sin móvil'}
                                {v.active ? '' : ' · inactivo'}
                              </span>
                            </td>
                            {columnas.map((c) => {
                              const guardado = v.documentos.find((d) => d.clave === c.clave);
                              const escrito = b.vehiculos[v.id]?.docs[c.clave];
                              const antes = original?.vehiculos[v.id]?.docs[c.clave];
                              if (editando && escrito && antes) {
                                return (
                                  <td key={c.clave} className="px-4 py-2.5 align-top">
                                    <EntradaDeFecha
                                      valor={escrito.venceEl}
                                      onCambiar={(valor) => ponDocDeVehiculo(v.id, c.clave, 'venceEl', valor)}
                                      etiqueta={`Vence ${c.nombre} de ${v.plate}`}
                                      className={cn('h-9 w-36 text-caption', escrito.venceEl !== antes.venceEl && 'border-ink ring-[3px] ring-accent-soft')}
                                    />
                                    <Input
                                      value={escrito.numero}
                                      maxLength={40}
                                      placeholder="Número"
                                      aria-label={`Número de ${c.nombre} de ${v.plate}`}
                                      onChange={(e) => ponDocDeVehiculo(v.id, c.clave, 'numero', e.target.value)}
                                      className={cn('tnum mt-1.5 h-9 w-36 font-mono text-caption', escrito.numero !== antes.numero && 'border-ink ring-[3px] ring-accent-soft')}
                                    />
                                  </td>
                                );
                              }
                              const fecha = guardado?.venceEl ?? null;
                              const { estado, dias } = estadoDeFecha(fecha, ventana);
                              return (
                                <td
                                  key={c.clave}
                                  className={cn(
                                    'px-4 py-2.5',
                                    v.active && estado === 'por-vencer' && 'bg-[var(--brand-tint)]',
                                    v.active && estado === 'vencido' && 'bg-[var(--danger-tint)]',
                                  )}
                                >
                                  {fecha ? (
                                    <>
                                      <span className="tnum block font-medium">{fechaCorta(fecha)}</span>
                                      <span
                                        className={cn(
                                          'block text-micro',
                                          estado === 'vencido' ? 'font-medium text-danger' : estado === 'por-vencer' ? 'font-medium text-brand-ink' : 'text-ink-muted',
                                        )}
                                      >
                                        {dias != null ? enCuanto(dias) : ''}
                                      </span>
                                    </>
                                  ) : (
                                    <span className="block text-micro text-ink-muted">Sin fecha</span>
                                  )}
                                  {guardado?.numero ? <span className="tnum block font-mono text-micro text-ink-muted">N.º {guardado.numero}</span> : null}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Caja>
              )}

              <TituloDeBloque>Excepción</TituloDeBloque>
              <Caja className="p-4">
                <Excepcion entidad="conductor" id={f.id} vigente={f.excepcion} puede={habilitar} onCambio={() => void ficha.refetch()} />
              </Caja>
            </div>
          ) : null}

          {/* ------------------------------------- Vehículos y servicios --- */}
          {pestana === 'vehiculos' ? (
            <div className="mt-5">
              <TituloDeBloque
                lado={
                  editando ? (
                    'Son del vehículo: cambian también para los demás que lo manejan'
                  ) : gestionar && !cambiandoVehiculos ? (
                    <Button size="sm" onClick={() => setCambiandoVehiculos(true)}>
                      Agregar o quitar
                    </Button>
                  ) : undefined
                }
              >
                Vehículos que puede manejar · {f.vehiculos.length}
              </TituloDeBloque>
              <Caja>
                {f.vehiculos.length === 0 ? (
                  <p className="px-4 py-3 text-base text-ink-muted">Ninguno todavía: sin un vehículo permitido no puede abrir turno.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[34rem] text-left text-base">
                      <thead className="bg-surface-sunk text-micro font-semibold uppercase tracking-[0.05em] text-ink-muted">
                        <tr>
                          <th className="px-4 py-2 font-semibold">Vehículo</th>
                          <th className="px-4 py-2 font-semibold">Marca y modelo</th>
                          <th className="px-4 py-2 font-semibold">Rol</th>
                          <th className="px-4 py-2 font-semibold">Documentos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {f.vehiculos.map((v) => {
                          const escrito = b.vehiculos[v.id];
                          if (editando && escrito) {
                            const anillo = (campo: Exclude<keyof BorradorDeVehiculo, 'docs'>) => cambioDeVehiculo(v.id, campo) && 'border-ink ring-[3px] ring-accent-soft';
                            const errorDe = (campo: string) => errores[`veh-${v.id}-${campo}`];
                            return (
                              <tr key={v.id} className="border-t border-line align-top">
                                <td className="px-4 py-2.5">
                                  <span className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink">{v.plate}</span>
                                  <label className="mt-2 block">
                                    <span className="block text-micro text-ink-muted">Móvil</span>
                                    <Input
                                      value={escrito.internalNumber}
                                      maxLength={10}
                                      aria-label={`Móvil de ${v.plate}`}
                                      onChange={(e) => ponVehiculo(v.id, 'internalNumber')(e.target.value)}
                                      className={cn('tnum h-9 w-24 font-mono text-caption', anillo('internalNumber'))}
                                    />
                                  </label>
                                </td>
                                <td className="px-4 py-2.5">
                                  <Input
                                    value={escrito.brand}
                                    maxLength={60}
                                    placeholder="Marca"
                                    aria-label={`Marca de ${v.plate}`}
                                    onChange={(e) => ponVehiculo(v.id, 'brand')(e.target.value)}
                                    className={cn('h-9 w-40 text-caption', anillo('brand'))}
                                  />
                                  <div className="mt-1.5 flex gap-1.5">
                                    <Input
                                      value={escrito.modelYear}
                                      inputMode="numeric"
                                      maxLength={4}
                                      placeholder="Modelo"
                                      aria-label={`Modelo de ${v.plate}`}
                                      onChange={(e) => ponVehiculo(v.id, 'modelYear')(e.target.value.replace(/\D/g, ''))}
                                      className={cn('tnum h-9 w-20 text-caption', anillo('modelYear'), errorDe('modelYear') && 'border-danger-fill')}
                                    />
                                    <Input
                                      value={escrito.capacity}
                                      inputMode="numeric"
                                      maxLength={2}
                                      placeholder="Puestos"
                                      aria-label={`Puestos de ${v.plate}`}
                                      onChange={(e) => ponVehiculo(v.id, 'capacity')(e.target.value.replace(/\D/g, ''))}
                                      className={cn('tnum h-9 w-[4.5rem] text-caption', anillo('capacity'), errorDe('capacity') && 'border-danger-fill')}
                                    />
                                  </div>
                                  <span className="mt-1 block text-micro text-ink-muted">Modelo · puestos</span>
                                  {errorDe('modelYear') || errorDe('capacity') ? (
                                    <span className="block text-micro text-danger">{errorDe('modelYear') ?? errorDe('capacity')}</span>
                                  ) : null}
                                </td>
                                <td className="px-4 py-2.5">
                                  <select
                                    value={escrito.role}
                                    aria-label={`Rol en ${v.plate}`}
                                    onChange={(e) => ponVehiculo(v.id, 'role')(e.target.value)}
                                    className={cn('h-9 rounded-md border border-line-strong bg-surface px-2 text-caption text-ink outline-none focus:border-ink', anillo('role'))}
                                  >
                                    <option value="conductor">Conductor</option>
                                    <option value="relevador">Relevador</option>
                                  </select>
                                  {cambioDeVehiculo(v.id, 'role') && escrito.role === 'conductor' ? (
                                    <span className="mt-1 block max-w-44 text-micro text-ink-muted">Si el vehículo ya tenía conductor, ese pasa a relevador.</span>
                                  ) : null}
                                  {cambioDeVehiculo(v.id, 'role') && escrito.role === 'relevador' ? (
                                    <span className="mt-1 block max-w-44 text-micro text-ink-muted">El vehículo queda sin conductor titular.</span>
                                  ) : null}
                                </td>
                                <td className="px-4 py-2.5">
                                  <PastillaDeVehiculo documentos={v.documentos} ventana={ventana} />
                                  <span className="mt-1 block text-micro text-ink-muted">Fechas y números en Documentos</span>
                                </td>
                              </tr>
                            );
                          }
                          return (
                          <tr key={v.id} className={cn('border-t border-line', !v.active && 'text-ink-muted')}>
                            <td className="px-4 py-2.5">
                              <Link to={`/vehiculos/${v.id}`} className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink hover:underline">
                                {v.plate}
                              </Link>
                              <span className="block text-micro text-ink-muted">
                                {v.internalNumber ? `móvil ${v.internalNumber}` : 'sin móvil'}
                                {driver.vehicle.plate === v.plate && driver.shiftStartedAt ? ' · hoy' : ''}
                                {v.active ? '' : ' · inactivo'}
                              </span>
                            </td>
                            <td className="px-4 py-2.5">
                              {v.brand ?? '—'}
                              <span className="block text-micro text-ink-muted">
                                {[v.modelYear, `${v.capacity} ${v.capacity === 1 ? 'puesto' : 'puestos'}`].filter(Boolean).join(' · ')}
                              </span>
                            </td>
                            <td className="px-4 py-2.5">{v.role === 'conductor' ? 'Conductor' : 'Relevador'}</td>
                            <td className="px-4 py-2.5">
                              <PastillaDeVehiculo documentos={v.documentos} ventana={ventana} />
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {editando && f.vehiculos.length > 0 ? (
                  <p className="border-t border-line px-4 py-2.5 text-micro text-ink-muted">
                    Si el vehículo está en el listado maestro, la próxima carga del Excel vuelve a poner el móvil, la marca, el modelo, los puestos y el titular que diga el Excel.
                  </p>
                ) : null}
                {cambiandoVehiculos && !editando ? (
                  <EditorDeVehiculos driver={driver} onCerrar={() => setCambiandoVehiculos(false)} onGuardado={() => void ficha.refetch()} />
                ) : null}
              </Caja>

              <PagosYServicios
                valor={b.capacidades}
                original={original?.capacidades ?? b.capacidades}
                editando={editando}
                onCambiar={(capacidades) => setB((actual) => (actual ? { ...actual, capacidades } : actual))}
              />
            </div>
          ) : null}

          {/* ------------------------------------------ Acceso y estado --- */}
          {pestana === 'acceso' ? (
            <div className="mt-5">
              {gestionar ? (
                <>
                  <TituloDeBloque>Acceso a la aplicación</TituloDeBloque>
                  <AccesoDelConductor driver={driver} rideCode={enCurso?.code} />
                </>
              ) : null}
              {gestionar || suspender ? (
                <>
                  <TituloDeBloque>Estado</TituloDeBloque>
                  <EstadoDelConductor driver={driver} gestionar={gestionar} suspender={suspender} />
                </>
              ) : null}
              {eliminar ? (
                <>
                  <TituloDeBloque>Zona delicada</TituloDeBloque>
                  <EliminarConductor driver={driver} rideCode={enCurso?.code} />
                </>
              ) : null}
              {!gestionar && !suspender && !eliminar ? (
                <p className="text-base text-ink-muted">Su rol no tiene permiso para cambiar el acceso ni el estado de los conductores.</p>
              ) : null}
            </div>
          ) : null}

          {/* --------------------------------------------------- Turnos --- */}
          {pestana === 'turnos' ? (
            <div className="-mx-5">
              <TurnosYServicios driverId={f.id} />
            </div>
          ) : null}
          </fieldset>
        </div>
      </div>

      {editando ? <BarraDeCambios cambios={cambios} error={error} guardando={guardando} onDescartar={descartar} onGuardar={() => void guardar()} /> : null}
    </div>
  );
}

/** Una cifra de la cabecera o del resumen: etiqueta pequeña, número grande. */
function Cifra({ etiqueta, valor, nota, tono }: { etiqueta: string; valor: string; nota?: string; tono?: 'aviso' | 'peligro' }) {
  return (
    <div
      className={cn(
        'rounded-lg border px-4 py-2.5',
        tono === 'aviso'
          ? 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-brand-ink'
          : tono === 'peligro'
            ? 'border-[var(--danger-line)] bg-[var(--danger-tint)] text-danger'
            : 'border-line bg-surface text-ink',
      )}
    >
      <p className={cn('text-micro', tono ? '' : 'text-ink-muted')}>{etiqueta}</p>
      <p className="tnum text-[1.25rem] font-semibold leading-tight">{valor}</p>
      {nota ? <p className={cn('text-micro', tono ? '' : 'text-ink-muted')}>{nota}</p> : null}
    </div>
  );
}

const ICONO_DE_DOCUMENTO: Record<string, ReactNode> = {
  licencia: <BadgeCheck />,
};

/** Un documento del conductor: número, vencimiento, estado y cuánta vigencia le queda. */
function TarjetaDeDocumento({
  documento: d,
  valor,
  editando,
  ventana,
  onCambiar,
}: {
  documento: DocumentoDeFicha;
  valor: { numero: string; venceEl: string };
  editando: boolean;
  ventana: number;
  onCambiar: (campo: 'numero' | 'venceEl', valor: string) => void;
}) {
  const fecha = fechaValida(valor.venceEl) ? valor.venceEl : '';
  const { estado, dias } = estadoDeFecha(fecha || null, ventana);
  // La barra: llena a los dos años o más; vacía al vencer.
  const lleno = dias == null ? 0 : Math.max(0, Math.min(100, Math.round((dias / 730) * 100)));
  return (
    <div className={cn('rounded-lg border bg-surface p-4', editando ? 'border-ink' : 'border-line')}>
      <div className="flex items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-sunk text-ink-secondary [&>svg]:size-4" aria-hidden="true">
          {ICONO_DE_DOCUMENTO[d.clave] ?? <Award />}
        </span>
        <span className="min-w-0 flex-1 text-base font-semibold text-ink">{d.nombre}</span>
        <PastillaDePapeles fecha={fecha || null} ventana={ventana} />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <div className="min-w-0">
          <p className="text-micro text-ink-muted">Número</p>
          {editando ? (
            <input
              value={valor.numero}
              maxLength={40}
              placeholder="Opcional"
              aria-label={`Número de ${d.nombre}`}
              onChange={(e) => onCambiar('numero', e.target.value)}
              className="tnum mt-0.5 h-10 w-full rounded-md border border-line-strong bg-surface px-3 font-mono text-base text-ink outline-none focus:border-ink"
            />
          ) : (
            <p className={cn('tnum truncate font-mono text-base', valor.numero ? 'font-medium text-ink' : 'text-ink-muted')}>{valor.numero || 'Sin número'}</p>
          )}
        </div>
        <div className="min-w-0">
          <p className="text-micro text-ink-muted">Vence el</p>
          {editando ? (
            <div className="mt-0.5">
              <EntradaDeFecha valor={valor.venceEl} onCambiar={(v) => onCambiar('venceEl', v)} etiqueta={`Vence ${d.nombre}`} className="h-10 text-base" />
            </div>
          ) : (
            <p className={cn('tnum text-base', fecha ? 'font-medium text-ink' : 'text-ink-muted')}>{fecha ? fechaCorta(fecha) : 'Sin fecha'}</p>
          )}
        </div>
      </div>
      {dias != null ? (
        <>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-sunk">
            <div
              className={cn('h-full rounded-full', estado === 'vencido' ? 'bg-danger-fill' : estado === 'por-vencer' ? 'bg-[var(--brand-strong)]' : 'bg-ink')}
              style={{ width: `${estado === 'vencido' ? 100 : Math.max(lleno, 3)}%` }}
            />
          </div>
          <p className={cn('mt-1 text-micro', estado === 'vencido' ? 'text-danger' : estado === 'por-vencer' ? 'text-brand-ink' : 'text-ink-muted')}>
            {cuantoFalta(dias)}
            {d.bloquea ? '' : ' · avisa, no bloquea'}
          </p>
        </>
      ) : (
        <p className="mt-3 text-micro text-ink-muted">Sin fecha registrada: no bloquea.</p>
      )}
    </div>
  );
}

/** El estado de los documentos de un vehículo en una pastilla: lo más urgente. */
function PastillaDeVehiculo({ documentos, ventana }: { documentos: DocumentoDeVehiculo[]; ventana: number }) {
  const peor = documentos
    .map((d) => ({ ...d, ...estadoDeFecha(d.venceEl, ventana) }))
    .filter((d) => d.estado === 'vencido' || d.estado === 'por-vencer')
    .sort((a, b) => (a.dias ?? 0) - (b.dias ?? 0))[0];
  if (!peor) {
    // «Al día» solo si todos tienen fecha; si a alguno le falta, «Sin fecha».
    const todosConFecha = documentos.length > 0 && documentos.every((d) => d.venceEl);
    return <PastillaDePapeles fecha={todosConFecha ? '9999-12-31' : null} ventana={ventana} />;
  }
  return (
    <span
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-micro font-medium',
        peor.estado === 'vencido'
          ? 'border-[var(--danger-line)] bg-[var(--danger-tint)] text-danger'
          : 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-brand-ink',
      )}
    >
      {peor.nombre} {peor.dias != null ? enCuanto(peor.dias) : ''}
    </span>
  );
}

/** Un campo adicional de la empresa, como los demás datos. */
function DatoExtra({
  campo,
  valor,
  original,
  editando,
  falta,
  onCambiar,
}: {
  campo: CampoExtra;
  valor: string;
  original: string;
  editando: boolean;
  falta: boolean;
  onCambiar: (valor: string) => void;
}) {
  return (
    <Dato
      etiqueta={campo.nombre}
      valor={valor}
      mostrar={campo.tipo === 'fecha' ? fechaCorta(valor) : undefined}
      editando={editando}
      onCambiar={onCambiar}
      cambiado={editando && valor !== original}
      // Los números van como texto: `type="number"` dejaba vacío un «1,5».
      tipo={campo.tipo === 'fecha' ? 'fecha' : 'text'}
      error={editando && !valorDeCampoExtraValido(campo.tipo, valor) ? (campo.tipo === 'numero' ? 'Solo números' : 'Revise el valor') : undefined}
      maxLength={200}
      falta={falta}
    />
  );
}

function Volver() {
  return (
    <Link to="/conductores" className="inline-flex items-center gap-1.5 text-base font-medium text-ink-secondary hover:text-ink">
      <ArrowLeft className="size-4" />
      Conductores
    </Link>
  );
}
