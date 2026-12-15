import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Car, ChevronDown, FileBadge, ListPlus, Pencil, Search, ShieldCheck, UserPlus, UserRound, Users } from 'lucide-react';
import type { VehicleType } from '@tax/shared';
import { VEHICLE_TYPES, VEHICLE_TYPE_LABEL, telefonoColombiano } from '@tax/shared';
import { Button, EmptyState, Input, Select, StatusPill, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { usePuede } from '../api/queries';
import { useRefrescarDocumentos } from '../api/documentos';
import { paraBuscar } from '../api/texto';
import { useLive } from '../live/store';
import { AvisoAlSalir } from '../components/AvisoAlSalir';
import { EliminarVehiculo } from '../components/EliminarVehiculo';
import { CamposExtraDeLaFicha, camposExtraCambiados, camposExtraValidos, soloCamposEnUso, useCamposExtra } from '../components/CamposExtra';
import { PastillaDePapeles, estadoDeFecha, fechaCorta } from '../components/Papeles';
import {
  BarraDeCambios,
  Dato,
  fechaValida,
  Excepcion,
  Seccion,
  TablaDeDocumentos,
  type DocumentoDeFicha,
  type ExcepcionVigente,
} from '../components/FichaPiezas';

/**
 * La ficha de un vehículo, en pantalla completa (29/11/2026): su
 * identificación, el propietario, los documentos con sus vencimientos, quién
 * lo maneja y su estado. Se edita igual que la del conductor: un botón
 * «Editar» y la barra de cambios abajo.
 */

interface Ficha {
  id: string;
  plate: string;
  internalNumber: string | null;
  type: VehicleType;
  capacity: number;
  active: boolean;
  brand: string | null;
  modelYear: number | null;
  fuel: string | null;
  engineNumber: string | null;
  chassisNumber: string | null;
  weightKg: number | null;
  registeredOn: string | null;
  ownerName: string | null;
  ownerPhone: string | null;
  ownerCedula: string | null;
  tieneCedulaDelPropietario: boolean;
  extra: Record<string, string>;
  documentos: DocumentoDeFicha[];
  conductores: { id: string; code: string; name: string; active: boolean; role: string; licenciaVence: string | null }[];
  excepcion: ExcepcionVigente | null;
  reglas: { bloqueo: boolean; diasDeAviso: number[] };
}

interface Borrador {
  internalNumber: string;
  plate: string;
  type: VehicleType;
  capacity: string;
  brand: string;
  modelYear: string;
  fuel: string;
  registeredOn: string;
  engineNumber: string;
  chassisNumber: string;
  weightKg: string;
  ownerName: string;
  ownerCedula: string;
  ownerPhone: string;
  active: boolean;
  extra: Record<string, string>;
  docs: Record<string, { numero: string; venceEl: string }>;
  /** Quién lo puede manejar y con qué rol (05/12/2026). */
  conductores: { id: string; role: Rol }[];
}

type Rol = 'conductor' | 'relevador';

const mismosConductores = (a: Borrador['conductores'], b: Borrador['conductores']) =>
  a.length === b.length && a.every((c) => b.some((o) => o.id === c.id && o.role === c.role));

const local = (telefono: string | null | undefined) => (telefono ?? '').replace(/^\+57/, '');
const bonito = (digitos: string) =>
  digitos.length === 10 ? `${digitos.slice(0, 3)} ${digitos.slice(3, 6)} ${digitos.slice(6)}` : digitos;

function borradorDe(f: Ficha): Borrador {
  return {
    internalNumber: f.internalNumber ?? '',
    plate: f.plate,
    type: f.type,
    capacity: String(f.capacity),
    brand: f.brand ?? '',
    modelYear: f.modelYear ? String(f.modelYear) : '',
    fuel: f.fuel ?? '',
    registeredOn: f.registeredOn ?? '',
    engineNumber: f.engineNumber ?? '',
    chassisNumber: f.chassisNumber ?? '',
    weightKg: f.weightKg ? String(f.weightKg) : '',
    ownerName: f.ownerName ?? '',
    ownerCedula: f.ownerCedula ?? '',
    ownerPhone: local(f.ownerPhone),
    active: f.active,
    extra: { ...f.extra },
    docs: Object.fromEntries(f.documentos.map((d) => [d.clave, { numero: d.numero ?? '', venceEl: d.venceEl ?? '' }])),
    conductores: f.conductores.map((c) => ({ id: c.id, role: c.role === 'conductor' ? 'conductor' : 'relevador' })),
  };
}

const ETIQUETA: Record<string, string> = {
  internalNumber: 'Móvil',
  plate: 'Placa',
  type: 'Tipo',
  capacity: 'Pasajeros',
  brand: 'Marca y línea',
  modelYear: 'Modelo',
  fuel: 'Combustible',
  registeredOn: 'Matrícula',
  engineNumber: 'Motor',
  chassisNumber: 'Chasis',
  weightKg: 'Peso',
  ownerName: 'Propietario',
  ownerCedula: 'Cédula del propietario',
  ownerPhone: 'Celular del propietario',
  active: 'Activo',
};

export function FichaVehiculo() {
  const { vehicleId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const puede = usePuede();
  const gestionar = puede('conductores.gestionar');
  const eliminar = puede('vehiculos.eliminar');
  const habilitar = puede('documentos.excepcion');
  const campos = useCamposExtra().data ?? [];
  const refrescarTodo = useRefrescarDocumentos();

  const ficha = useQuery({
    queryKey: ['ficha-vehiculo', vehicleId],
    queryFn: () => api.get<Ficha>(`/v1/admin/documentos/ficha/vehiculo/${vehicleId}`),
    enabled: Boolean(vehicleId),
    // Se comparte con la otra sección y con otras personas (05/12/2026): al
    // abrirse se lee de nuevo, y mientras está a la vista, cada 30 s.
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
  const f = ficha.data;
  const ventana = Math.max(...(f?.reglas.diasDeAviso ?? [30]));

  const [editando, setEditando] = useState(false);
  const [masDatos, setMasDatos] = useState(false);
  const guardado = useMemo(() => (f ? borradorDe(f) : null), [f]);
  /*
   * Contra qué se compara al editar (05/12/2026), igual que en la ficha del
   * conductor: lo guardado al pulsar «Editar». Si siguiera a lo que se
   * vuelve a leer, el cambio de otra persona mientras tanto contaría como
   * propio y se le pisaría con lo viejo.
   */
  const [congelado, setCongelado] = useState<Borrador | null>(null);
  const original = editando && congelado ? congelado : guardado;
  const [b, setB] = useState<Borrador | null>(null);
  const empezarAEditar = () => {
    setCongelado(guardado);
    setB(guardado);
    setEditando(true);
  };
  // Otra ficha: lo que se estaba editando era de la anterior.
  const [fichaDe, setFichaDe] = useState(vehicleId);
  if (fichaDe !== vehicleId) {
    setFichaDe(vehicleId);
    setEditando(false);
    setB(null);
  }
  useEffect(() => {
    if (!editando) setB(guardado);
  }, [guardado, editando]);

  // Para nombrar a quien se agrega: la flota en vivo (05/12/2026).
  const enVivo = useLive((s) => s.drivers);
  const quien = useMemo(() => {
    const mapa = new Map<string, { name: string; code: string; active: boolean; licenciaVence: string | null }>();
    for (const d of enVivo) mapa.set(d.id, { name: d.name, code: d.code, active: d.active !== false, licenciaVence: d.licenciaVence ?? null });
    for (const c of f?.conductores ?? []) mapa.set(c.id, c);
    return mapa;
  }, [enVivo, f?.conductores]);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  const cambios = useMemo(() => {
    if (!b || !original || !f) return [] as string[];
    const lista: string[] = [];
    for (const clave of Object.keys(ETIQUETA)) {
      if ((b as unknown as Record<string, unknown>)[clave] !== (original as unknown as Record<string, unknown>)[clave]) lista.push(ETIQUETA[clave]!);
    }
    for (const d of f.documentos) {
      const ahora = b.docs[d.clave];
      const antes = original.docs[d.clave];
      if (!ahora || !antes) continue;
      if (ahora.venceEl !== antes.venceEl) lista.push(`Vence ${d.nombre}`);
      if (ahora.numero !== antes.numero) lista.push(`Número de ${d.nombre}`);
    }
    if (JSON.stringify(soloCamposEnUso(campos, 'vehiculo', b.extra)) !== JSON.stringify(soloCamposEnUso(campos, 'vehiculo', original.extra))) {
      lista.push('Otros datos');
    }
    if (!mismosConductores(b.conductores, original.conductores)) lista.push('Quién lo maneja');
    return lista;
  }, [b, original, f, campos]);

  const errores = useMemo(() => {
    if (!b || !original) return {} as Record<string, string>;
    const e: Record<string, string> = {};
    // Solo lo que se tocó: un dato viejo fuera de rango no debe trabar lo demás.
    if (b.plate !== original.plate && b.plate.trim().length < 5) e.plate = 'La placa tiene al menos 5 caracteres';
    const cap = Number(b.capacity);
    if (b.capacity !== original.capacity && (!Number.isInteger(cap) || cap < 1 || cap > 20)) e.capacity = 'De 1 a 20';
    if (b.modelYear && b.modelYear !== original.modelYear && (!/^\d{4}$/.test(b.modelYear) || Number(b.modelYear) < 1980 || Number(b.modelYear) > 2035)) e.modelYear = 'Un año entre 1980 y 2035';
    if (b.weightKg && b.weightKg !== original.weightKg && (!/^\d+$/.test(b.weightKg) || Number(b.weightKg) < 300 || Number(b.weightKg) > 10_000)) e.weightKg = 'En kilos, entre 300 y 10.000';
    if (b.ownerPhone && b.ownerPhone !== original.ownerPhone && !/^\+57\d{10}$/.test(telefonoColombiano(b.ownerPhone))) e.ownerPhone = 'Son 10 dígitos';
    if (b.ownerCedula && b.ownerCedula !== original.ownerCedula && !/^\d{6,10}$/.test(b.ownerCedula)) e.ownerCedula = 'Entre 6 y 10 dígitos, sin puntos';
    if (!fechaValida(b.registeredOn)) e.registeredOn = 'La fecha de matrícula no es una fecha';
    for (const [clave, d] of Object.entries(b.docs)) {
      if (!fechaValida(d.venceEl)) e[`doc-${clave}`] = 'Una fecha de vencimiento no es una fecha';
    }
    if (!camposExtraValidos(campos, 'vehiculo', b.extra)) e.extra = 'Revise los otros datos';
    return e;
  }, [b, original, campos]);

  const guardar = async () => {
    if (!b || !original || !f) return;
    if (Object.keys(errores).length > 0) {
      setError(`Revise: ${Object.values(errores)[0]}`);
      return;
    }
    setGuardando(true);
    setError(null);
    // Lo que ya quedó guardado, paso a paso: si algo falla a mitad de camino,
    // eso deja de contar como pendiente y no se vuelve a mandar.
    let hecho: Borrador = original;
    try {
      const cuerpo: Record<string, unknown> = {};
      const texto = (campo: 'internalNumber' | 'brand' | 'fuel' | 'engineNumber' | 'chassisNumber' | 'ownerName') => {
        if (b[campo] !== original[campo]) cuerpo[campo] = b[campo].trim() || null;
      };
      (['internalNumber', 'brand', 'fuel', 'engineNumber', 'chassisNumber', 'ownerName'] as const).forEach(texto);
      if (b.plate !== original.plate) cuerpo.plate = b.plate.trim().toUpperCase();
      if (b.type !== original.type) cuerpo.type = b.type;
      if (b.capacity !== original.capacity) cuerpo.capacity = Number(b.capacity);
      if (b.modelYear !== original.modelYear) cuerpo.modelYear = b.modelYear ? Number(b.modelYear) : null;
      if (b.weightKg !== original.weightKg) cuerpo.weightKg = b.weightKg ? Number(b.weightKg) : null;
      if (b.registeredOn !== original.registeredOn) cuerpo.registeredOn = b.registeredOn || null;
      if (b.ownerPhone !== original.ownerPhone) cuerpo.ownerPhone = b.ownerPhone ? telefonoColombiano(b.ownerPhone) : null;
      if (b.ownerCedula !== original.ownerCedula) cuerpo.ownerCedula = b.ownerCedula || null;
      if (b.active !== original.active) cuerpo.active = b.active;
      const extraCambiado = camposExtraCambiados(campos, 'vehiculo', b.extra, original.extra);
      if (Object.keys(extraCambiado).length > 0) cuerpo.extra = extraCambiado;
      if (Object.keys(cuerpo).length > 0) await api.patch(`/v1/admin/vehicles/${f.id}`, cuerpo);
      hecho = { ...b, docs: hecho.docs, conductores: hecho.conductores };

      for (const d of f.documentos) {
        const ahora = b.docs[d.clave];
        const antes = original.docs[d.clave];
        // Un documento que apareció mientras se editaba no tiene borrador: no se toca.
        if (!ahora || !antes || (ahora.venceEl === antes.venceEl && ahora.numero === antes.numero)) continue;
        await api.put('/v1/admin/documentos/valor', {
          entidad: 'vehiculo',
          de: f.id,
          clave: d.clave,
          ...(ahora.venceEl !== antes.venceEl ? { venceEl: ahora.venceEl || null } : {}),
          ...(ahora.numero !== antes.numero ? { numero: ahora.numero.trim() || null } : {}),
        });
        hecho = { ...hecho, docs: { ...hecho.docs, [d.clave]: ahora } };
      }

      if (!mismosConductores(b.conductores, original.conductores)) {
        // Solo lo cambiado: lo que otro asignó mientras tanto se conserva.
        await api.patch(`/v1/admin/vehicles/${f.id}/drivers`, {
          quitar: original.conductores.filter((o) => !b.conductores.some((c) => c.id === o.id)).map((o) => o.id),
          agregar: b.conductores
            .filter((c) => !original.conductores.some((o) => o.id === c.id))
            .map((c) => ({ driverId: c.id, role: c.role })),
          roles: b.conductores
            .filter((c) => original.conductores.some((o) => o.id === c.id && o.role !== c.role))
            .map((c) => ({ driverId: c.id, role: c.role })),
        });
        hecho = { ...hecho, conductores: b.conductores };
      }

      // La ficha de cada conductor, Vehículos, Conductores y Documentos leen
      // esto mismo. Si releer falla, lo guardado igual quedó guardado.
      await Promise.all([ficha.refetch(), refrescarTodo()]).catch(() => undefined);
      toast.push({ tone: 'positive', title: 'Cambios guardados', description: `${b.plate.toUpperCase()}${b.internalNumber ? ` · móvil ${b.internalNumber}` : ''}` });
      setEditando(false);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Revise la conexión.');
      setCongelado(hecho);
      // Parte pudo haberse guardado: todo lo que la muestra se vuelve a leer.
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

  if (!f || !b) {
    return (
      <div className="p-5">
        <Volver />
        {ficha.isError && !(ficha.error instanceof ApiError && ficha.error.status === 404) ? (
          <EmptyState
            icon={<Car className="size-4" />}
            title="No se pudo cargar la ficha"
            description={ficha.error instanceof ApiError ? ficha.error.message : 'Revise la conexión.'}
            action={<Button loading={ficha.isFetching} onClick={() => void ficha.refetch()}>Reintentar</Button>}
          />
        ) : ficha.isError ? (
          <EmptyState
            icon={<Car className="size-4" />}
            title="No se encontró ese vehículo"
            description="Vuelva a Vehículos y búsquelo por móvil o placa."
            action={<Button onClick={() => navigate('/vehiculos')}>Ir a Vehículos</Button>}
          />
        ) : (
          <p className="mt-4 text-base text-ink-muted">Cargando la ficha…</p>
        )}
      </div>
    );
  }

  const pon = (campo: keyof Borrador) => (valor: string) => setB((actual) => (actual ? { ...actual, [campo]: valor } : actual));
  const cambio = (campo: keyof Borrador) => editando && (b as unknown as Record<string, unknown>)[campo] !== (original as unknown as Record<string, unknown>)[campo];
  const err = (campo: string) => (editando ? errores[campo] : undefined);
  // Lo primero que se le vence, con lo que hay escrito ahora.
  const proxima = Object.values(b.docs)
    .map((d) => d.venceEl)
    .filter((v) => v && fechaValida(v))
    .sort()[0];
  const papeles = estadoDeFecha(proxima ?? null, ventana);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AvisoAlSalir hayCambios={editando && cambios.length > 0} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-5 pt-4">
          <Volver />
        </div>

        <header className="mx-5 mt-3 flex flex-wrap items-center gap-4 rounded-lg bg-ink px-5 py-4 text-on-ink">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-brand text-on-brand">
            <Car className="size-7" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="flex flex-wrap items-center gap-2 text-[1.375rem] font-semibold leading-tight">
              {f.internalNumber ? `Móvil ${f.internalNumber}` : 'Sin número de móvil'}
              <span className="tnum rounded-sm border border-on-ink bg-[var(--plate)] px-1.5 font-mono text-lg text-ink">{f.plate}</span>
            </h1>
            <p className="mt-1 text-base text-on-ink-muted">
              {[f.brand, f.modelYear, VEHICLE_TYPE_LABEL[f.type], `${f.capacity} pasajeros`].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={f.active ? 'positive' : 'neutral'} inverse>{f.active ? 'Activo' : 'Inactivo'}</StatusPill>
            {/* Sobre la franja negra: «Sin fecha» es transparente y no se veía (15/12/2026). */}
            <span className="inline-flex rounded-full bg-surface">
              <PastillaDePapeles fecha={proxima ?? null} ventana={ventana} />
            </span>
            {gestionar && !editando ? (
              <Button variant="primary" icon={<Pencil className="size-4" />} onClick={empezarAEditar}>
                Editar
              </Button>
            ) : null}
            {eliminar && !editando ? <EliminarVehiculo vehiculo={f} /> : null}
          </div>
        </header>

        {f.reglas.bloqueo && papeles.estado === 'vencido' && !f.excepcion ? (
          <p className="tone-critical mx-5 mt-3 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-2.5 text-base font-medium text-[var(--tone-ink)]">
            Tiene un documento vencido. Si bloquea, nadie puede abrir turno en este carro hasta que se actualice la fecha o se habilite por excepción.
          </p>
        ) : null}

        {/* Mientras guarda no se escribe: al terminar se cierra la edición y se perdería. */}
        <fieldset disabled={guardando} className="min-w-0">
        <div className="grid gap-4 p-5 xl:grid-cols-2">
          <div className="space-y-4">
            <Seccion titulo="Identificación" icono={<Car className="size-4" />}>
              <div className="grid gap-3 sm:grid-cols-3">
                <Dato etiqueta="Móvil" valor={b.internalNumber} editando={editando} onCambiar={pon('internalNumber')} cambiado={cambio('internalNumber')} mono maxLength={10} />
                <Dato etiqueta="Placa" valor={b.plate} editando={editando} onCambiar={(v) => pon('plate')(v.toUpperCase())} cambiado={cambio('plate')} error={err('plate')} mono maxLength={10} />
                <label className="block min-w-0">
                  <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Tipo</span>
                  {editando ? (
                    <Select value={b.type} onChange={(e) => setB((a) => (a ? { ...a, type: e.target.value as VehicleType } : a))} className="h-10 text-base">
                      {VEHICLE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {VEHICLE_TYPE_LABEL[t]}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <span className="block min-h-6 text-base text-ink">{VEHICLE_TYPE_LABEL[b.type]}</span>
                  )}
                </label>
                <Dato etiqueta="Marca y línea" valor={b.brand} editando={editando} onCambiar={pon('brand')} cambiado={cambio('brand')} maxLength={60} className="sm:col-span-2" />
                <Dato etiqueta="Modelo (año)" valor={b.modelYear} editando={editando} onCambiar={(v) => pon('modelYear')(v.replace(/\D/g, ''))} cambiado={cambio('modelYear')} error={err('modelYear')} tipo="tel" maxLength={4} />
                <Dato etiqueta="Pasajeros" valor={b.capacity} editando={editando} onCambiar={(v) => pon('capacity')(v.replace(/\D/g, ''))} cambiado={cambio('capacity')} error={err('capacity')} tipo="tel" maxLength={2} />
                <Dato etiqueta="Combustible" valor={b.fuel} editando={editando} onCambiar={pon('fuel')} cambiado={cambio('fuel')} maxLength={30} placeholder="Gasolina" />
                <Dato etiqueta="Matrícula" valor={b.registeredOn} mostrar={fechaCorta(b.registeredOn)} editando={editando} onCambiar={pon('registeredOn')} cambiado={cambio('registeredOn')} error={err('registeredOn')} tipo="fecha" pasado />
              </div>
              <button
                type="button"
                onClick={() => setMasDatos((v) => !v)}
                aria-expanded={masDatos}
                className="mt-3 flex items-center gap-1 text-base text-ink-secondary hover:text-ink"
              >
                <ChevronDown className={cn('size-4 transition-transform', masDatos && 'rotate-180')} />
                Motor, chasis y peso
              </button>
              {masDatos ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-3">
                  <Dato etiqueta="Número de motor" valor={b.engineNumber} editando={editando} onCambiar={pon('engineNumber')} cambiado={cambio('engineNumber')} mono maxLength={40} />
                  <Dato etiqueta="Número de chasis" valor={b.chassisNumber} editando={editando} onCambiar={pon('chassisNumber')} cambiado={cambio('chassisNumber')} mono maxLength={40} />
                  <Dato etiqueta="Peso (kg)" valor={b.weightKg} editando={editando} onCambiar={(v) => pon('weightKg')(v.replace(/\D/g, ''))} cambiado={cambio('weightKg')} error={err('weightKg')} tipo="tel" maxLength={5} />
                </div>
              ) : null}
            </Seccion>

            <Seccion titulo="Propietario" icono={<UserRound className="size-4" />}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Dato etiqueta="Nombre" valor={b.ownerName} editando={editando} onCambiar={pon('ownerName')} cambiado={cambio('ownerName')} maxLength={120} className="sm:col-span-2" />
                {gestionar ? (
                  <Dato
                    etiqueta="Cédula"
                    valor={b.ownerCedula}
                    editando={editando}
                    onCambiar={(v) => pon('ownerCedula')(v.replace(/\D/g, ''))}
                    cambiado={cambio('ownerCedula')}
                    error={err('ownerCedula')}
                    ayuda={f.tieneCedulaDelPropietario && !f.ownerCedula ? 'Está registrada pero no se puede mostrar: escríbala de nuevo.' : 'Opcional'}
                    tipo="tel"
                    mono
                    maxLength={10}
                  />
                ) : null}
                <Dato etiqueta="Celular" valor={b.ownerPhone} mostrar={bonito(b.ownerPhone)} editando={editando} onCambiar={(v) => pon('ownerPhone')(v.replace(/\D/g, ''))} cambiado={cambio('ownerPhone')} error={err('ownerPhone')} ayuda="Opcional" tipo="tel" mono maxLength={10} />
              </div>
            </Seccion>

            {campos.some((c) => c.entidad === 'vehiculo' && c.activo) ? (
              <Seccion titulo="Otros datos de la empresa" icono={<ListPlus className="size-4" />}>
                <fieldset disabled={!editando}>
                  <CamposExtraDeLaFicha entidad="vehiculo" valores={b.extra} onCambiar={(extra) => setB((a) => (a ? { ...a, extra } : a))} />
                </fieldset>
              </Seccion>
            ) : null}
          </div>

          <div className="space-y-4">
            <Seccion titulo="Documentos del vehículo" icono={<FileBadge className="size-4" />}>
              <TablaDeDocumentos
                documentos={f.documentos}
                valores={b.docs}
                originales={original?.docs ?? b.docs}
                editando={editando}
                ventana={ventana}
                onCambiar={(clave, campo, valor) =>
                  setB((actual) => (actual ? { ...actual, docs: { ...actual.docs, [clave]: { ...actual.docs[clave]!, [campo]: valor } } } : actual))
                }
              />
              <p className="mt-2 text-micro text-ink-muted">El número es opcional. Una fecha vacía no bloquea: es un dato por completar.</p>
            </Seccion>

            <Seccion titulo="Quién lo maneja" icono={<Users className="size-4" />}>
              {editando ? (
                <QuienLoManeja
                  lista={b.conductores}
                  original={original!.conductores}
                  quien={quien}
                  ventana={ventana}
                  onCambiar={(conductores) => setB((a) => (a ? { ...a, conductores } : a))}
                />
              ) : f.conductores.length === 0 ? (
                <p className="text-base text-ink-muted">Nadie lo tiene permitido todavía.</p>
              ) : (
                <ul>
                  {f.conductores.map((c) => (
                    <li key={c.id} className="flex items-center gap-3 border-b border-line py-2 last:border-b-0">
                      <span className="w-20 shrink-0 text-micro uppercase tracking-[0.05em] text-ink-muted">
                        {c.role === 'conductor' ? 'Conductor' : 'Relevador'}
                      </span>
                      <span className="min-w-0 flex-1">
                        <Link to={`/conductores/${c.id}`} className={cn('block truncate text-base hover:underline', c.active ? 'text-ink' : 'text-ink-muted')}>
                          {c.name}
                        </Link>
                        <span className="text-micro text-ink-muted">
                          código {c.code}
                          {c.active ? '' : ' · desactivado'}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block text-micro text-ink-muted">Licencia</span>
                        <PastillaDePapeles fecha={c.licenciaVence} ventana={ventana} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-micro text-ink-muted">
                {editando
                  ? 'Si el vehículo está en el listado maestro, la próxima carga del Excel vuelve a poner a quienes nombre el Excel y su titular.'
                  : gestionar
                    ? 'Para agregar, quitar o cambiar el rol de alguien, pulse «Editar».'
                    : 'Solo lectura.'}
              </p>
            </Seccion>

            <Seccion titulo="Estado" icono={<ShieldCheck className="size-4" />}>
              <label className="flex items-center justify-between gap-3 border-b border-line pb-3">
                <span className="min-w-0">
                  <span className="block text-base text-ink">Vehículo activo</span>
                  <span className="block text-micro text-ink-muted">Si se apaga, nadie puede abrir turno en él, aunque lo tenga permitido.</span>
                </span>
                {editando ? (
                  <input
                    type="checkbox"
                    checked={b.active}
                    onChange={(e) => setB((a) => (a ? { ...a, active: e.target.checked } : a))}
                    className="size-5 accent-[var(--ink)]"
                    aria-label="Vehículo activo"
                  />
                ) : (
                  <span className="text-base font-medium text-ink">{b.active ? 'Sí' : 'No'}</span>
                )}
              </label>
              <div className="pt-3">
                <Excepcion entidad="vehiculo" id={f.id} vigente={f.excepcion} puede={habilitar} onCambio={() => void ficha.refetch()} />
              </div>
            </Seccion>
          </div>
        </div>
        </fieldset>
      </div>

      {editando ? <BarraDeCambios cambios={cambios} error={error} guardando={guardando} onDescartar={descartar} onGuardar={() => void guardar()} /> : null}
    </div>
  );
}

type Persona = { name: string; code: string; active: boolean; licenciaVence: string | null };

/**
 * Quién lo maneja, editando (05/12/2026): el rol de cada uno, quitar y
 * agregar. Un solo titular: al nombrar uno, el que había pasa a relevador.
 * Lo quitado queda a la vista hasta guardar, con «Devolver».
 */
function QuienLoManeja({
  lista,
  original,
  quien,
  ventana,
  onCambiar,
}: {
  lista: { id: string; role: Rol }[];
  original: { id: string; role: Rol }[];
  quien: Map<string, Persona>;
  ventana: number;
  onCambiar: (lista: { id: string; role: Rol }[]) => void;
}) {
  const [buscar, setBuscar] = useState('');
  const quitados = original.filter((o) => !lista.some((c) => c.id === o.id));
  const ponRol = (id: string, role: Rol) =>
    onCambiar(lista.map((c) => (c.id === id ? { ...c, role } : role === 'conductor' && c.role === 'conductor' ? { ...c, role: 'relevador' } : c)));
  const agregar = (id: string) => {
    onCambiar([...lista, { id, role: lista.some((c) => c.role === 'conductor') ? 'relevador' : 'conductor' }]);
    setBuscar('');
  };
  const devolver = (o: { id: string; role: Rol }) =>
    onCambiar([...lista.map((c) => (o.role === 'conductor' && c.role === 'conductor' ? { ...c, role: 'relevador' as const } : c)), o]);

  const needle = paraBuscar(buscar);
  const candidatos = needle.length < 2
    ? []
    : [...quien.entries()]
        .filter(([id, p]) => !lista.some((c) => c.id === id) && (paraBuscar(p.name).includes(needle) || p.code.includes(needle)))
        // El código exacto primero: buscar «103» no debe enterrarlo bajo «1103».
        .sort(([, a], [, b]) => Number(b.code === needle) - Number(a.code === needle) || Number(b.active) - Number(a.active))
        .slice(0, 8);

  const nombre = (id: string) => quien.get(id) ?? { name: 'Conductor', code: '—', active: true, licenciaVence: null };

  return (
    <div className="space-y-3">
      {lista.length === 0 ? <p className="text-base text-ink-muted">Nadie lo tendrá permitido.</p> : null}
      <ul>
        {lista.map((c) => {
          const p = nombre(c.id);
          const antes = original.find((o) => o.id === c.id);
          const cambiado = !antes || antes.role !== c.role;
          return (
            <li
              key={c.id}
              className={cn(
                'flex items-center gap-3 border-b border-line py-2 last:border-b-0',
                cambiado && 'rounded-md px-2 ring-[3px] ring-inset ring-accent-soft',
              )}
            >
              <select
                value={c.role}
                aria-label={`Rol de ${p.name}`}
                onChange={(e) => ponRol(c.id, e.target.value as Rol)}
                className="h-9 w-32 shrink-0 rounded-md border border-line-strong bg-surface px-2 text-caption text-ink outline-none focus:border-ink"
              >
                <option value="conductor">Conductor</option>
                <option value="relevador">Relevador</option>
              </select>
              <span className="min-w-0 flex-1">
                <span className={cn('block truncate text-base', p.active ? 'text-ink' : 'text-ink-muted')}>{p.name}</span>
                <span className="text-micro text-ink-muted">
                  código {p.code}
                  {p.active ? '' : ' · desactivado'}
                  {!antes ? ' · se agrega al guardar' : ''}
                </span>
              </span>
              <PastillaDePapeles fecha={p.licenciaVence} ventana={ventana} />
              <Button size="sm" onClick={() => onCambiar(lista.filter((o) => o.id !== c.id))}>
                Quitar
              </Button>
            </li>
          );
        })}
      </ul>

      {quitados.length ? (
        <div className="rounded-md border border-dashed border-line-strong px-3 py-2">
          <p className="text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Se quitan al guardar</p>
          {quitados.map((o) => (
            <div key={o.id} className="flex items-center gap-3 py-1">
              <span className="min-w-0 flex-1 truncate text-base text-ink-muted line-through">
                {nombre(o.id).name} · código {nombre(o.id).code}
              </span>
              <Button size="sm" onClick={() => devolver(o)}>
                Devolver
              </Button>
            </div>
          ))}
          <p className="mt-1 text-micro text-ink-muted">Si está en turno en este carro sin carrera, el turno se le cierra y su celular se entera.</p>
        </div>
      ) : null}

      <div>
        <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Agregar conductor</span>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
          <Input
            value={buscar}
            onChange={(e) => setBuscar(e.target.value)}
            placeholder="Nombre o código…"
            className="pl-8"
            aria-label="Buscar conductor para agregar"
          />
        </div>
        {candidatos.length ? (
          <ul className="mt-1 overflow-hidden rounded-md border border-line">
            {candidatos.map(([id, p]) => (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => agregar(id)}
                  className="flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left last:border-b-0 hover:bg-surface-sunk"
                >
                  <UserPlus className="size-4 shrink-0 text-ink-muted" />
                  <span className={cn('min-w-0 flex-1 truncate text-base', p.active ? 'text-ink' : 'text-ink-muted')}>{p.name}</span>
                  <span className="text-micro text-ink-muted">
                    código {p.code}
                    {p.active ? '' : ' · desactivado'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : needle.length >= 2 ? (
          <p className="mt-1 text-micro text-ink-muted">Ningún conductor coincide, o ya está en la lista.</p>
        ) : null}
        <p className="mt-1 text-micro text-ink-muted">El primero sin titular queda de conductor; los demás, de relevadores. Un vehículo tiene un solo titular.</p>
      </div>
    </div>
  );
}

function Volver() {
  return (
    <Link to="/vehiculos" className="inline-flex items-center gap-1.5 text-base font-medium text-ink-secondary hover:text-ink">
      <ArrowLeft className="size-4" />
      Vehículos
    </Link>
  );
}
