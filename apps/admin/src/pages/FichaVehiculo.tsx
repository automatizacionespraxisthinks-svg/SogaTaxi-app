import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Car, ChevronDown, FileBadge, ListPlus, Pencil, ShieldCheck, UserRound, Users } from 'lucide-react';
import type { VehicleType } from '@tax/shared';
import { VEHICLE_TYPES, VEHICLE_TYPE_LABEL, telefonoColombiano } from '@tax/shared';
import { Button, EmptyState, Select, StatusPill, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { usePuede } from '../api/queries';
import { actions } from '../live/store';
import { CamposExtraDeLaFicha, camposExtraValidos, soloCamposEnUso, useCamposExtra } from '../components/CamposExtra';
import { PastillaDePapeles, estadoDeFecha, fechaCorta } from '../components/Papeles';
import {
  BarraDeCambios,
  Dato,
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
}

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
  const qc = useQueryClient();
  const puede = usePuede();
  const gestionar = puede('conductores.gestionar');
  const habilitar = puede('documentos.excepcion');
  const campos = useCamposExtra().data ?? [];

  const ficha = useQuery({
    queryKey: ['ficha-vehiculo', vehicleId],
    queryFn: () => api.get<Ficha>(`/v1/admin/documentos/ficha/vehiculo/${vehicleId}`),
    enabled: Boolean(vehicleId),
  });
  const f = ficha.data;
  const ventana = Math.max(...(f?.reglas.diasDeAviso ?? [30]));

  const [editando, setEditando] = useState(false);
  const [masDatos, setMasDatos] = useState(false);
  const original = useMemo(() => (f ? borradorDe(f) : null), [f]);
  const [b, setB] = useState<Borrador | null>(null);
  // Otra ficha: lo que se estaba editando era de la anterior.
  const [fichaDe, setFichaDe] = useState(vehicleId);
  if (fichaDe !== vehicleId) {
    setFichaDe(vehicleId);
    setEditando(false);
    setB(null);
  }
  useEffect(() => {
    if (!editando) setB(original);
  }, [original, editando]);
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
    return lista;
  }, [b, original, f, campos]);

  useEffect(() => {
    if (!editando || cambios.length === 0) return;
    const avisar = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', avisar);
    return () => window.removeEventListener('beforeunload', avisar);
  }, [editando, cambios.length]);

  const errores = useMemo(() => {
    if (!b || !original) return {} as Record<string, string>;
    const e: Record<string, string> = {};
    if (b.plate.trim().length < 5) e.plate = 'La placa tiene al menos 5 caracteres';
    const cap = Number(b.capacity);
    if (!Number.isInteger(cap) || cap < 1 || cap > 20) e.capacity = 'De 1 a 20';
    if (b.modelYear && (!/^\d{4}$/.test(b.modelYear) || Number(b.modelYear) < 1980 || Number(b.modelYear) > 2035)) e.modelYear = 'Un año entre 1980 y 2035';
    if (b.weightKg && (!/^\d+$/.test(b.weightKg) || Number(b.weightKg) < 300 || Number(b.weightKg) > 10_000)) e.weightKg = 'En kilos, entre 300 y 10.000';
    if (b.ownerPhone && b.ownerPhone !== original.ownerPhone && !/^\+57\d{10}$/.test(telefonoColombiano(b.ownerPhone))) e.ownerPhone = 'Son 10 dígitos';
    if (b.ownerCedula && b.ownerCedula !== original.ownerCedula && !/^\d{6,10}$/.test(b.ownerCedula)) e.ownerCedula = 'Entre 6 y 10 dígitos, sin puntos';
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
      const extraNuevo = soloCamposEnUso(campos, 'vehiculo', b.extra);
      if (JSON.stringify(extraNuevo) !== JSON.stringify(soloCamposEnUso(campos, 'vehiculo', original.extra))) cuerpo.extra = extraNuevo;
      if (Object.keys(cuerpo).length > 0) await api.patch(`/v1/admin/vehicles/${f.id}`, cuerpo);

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
      }
      await Promise.all([ficha.refetch(), qc.invalidateQueries({ queryKey: ['vehiculos'] }), actions.refreshDrivers()]);
      toast.push({ tone: 'positive', title: 'Cambios guardados', description: `${b.plate.toUpperCase()}${b.internalNumber ? ` · móvil ${b.internalNumber}` : ''}` });
      setEditando(false);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Revise la conexión.');
      void ficha.refetch();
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
        {ficha.isError ? (
          <EmptyState
            icon={<Car className="size-4" />}
            title="No se encontró ese vehículo"
            description="Vuelva a Flota y búsquelo por móvil o placa."
            action={<Button onClick={() => navigate('/flota?vista=vehiculos')}>Ir a Flota</Button>}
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
    .filter(Boolean)
    .sort()[0];
  const papeles = estadoDeFecha(proxima ?? null, ventana);

  return (
    <div className="flex h-full min-h-0 flex-col">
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
            <PastillaDePapeles fecha={proxima ?? null} ventana={ventana} className="bg-surface" />
            {gestionar && !editando ? (
              <Button variant="primary" icon={<Pencil className="size-4" />} onClick={() => setEditando(true)}>
                Editar
              </Button>
            ) : null}
          </div>
        </header>

        {f.reglas.bloqueo && papeles.estado === 'vencido' && !f.excepcion ? (
          <p className="tone-critical mx-5 mt-3 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-2.5 text-base font-medium text-[var(--tone-ink)]">
            Tiene un documento vencido. Si bloquea, nadie puede abrir turno en este carro hasta que se actualice la fecha o se habilite por excepción.
          </p>
        ) : null}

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
                <Dato etiqueta="Matrícula" valor={b.registeredOn} mostrar={fechaCorta(b.registeredOn)} editando={editando} onCambiar={pon('registeredOn')} cambiado={cambio('registeredOn')} tipo="date" />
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
                editando={editando}
                ventana={ventana}
                onCambiar={(clave, campo, valor) =>
                  setB((actual) => (actual ? { ...actual, docs: { ...actual.docs, [clave]: { ...actual.docs[clave]!, [campo]: valor } } } : actual))
                }
              />
              <p className="mt-2 text-micro text-ink-muted">El número es opcional. Una fecha vacía no bloquea: es un dato por completar.</p>
            </Seccion>

            <Seccion titulo="Quién lo maneja" icono={<Users className="size-4" />}>
              {f.conductores.length === 0 ? (
                <p className="text-base text-ink-muted">Nadie lo tiene permitido todavía.</p>
              ) : (
                <ul>
                  {f.conductores.map((c) => (
                    <li key={c.id} className="flex items-center gap-3 border-b border-line py-2 last:border-b-0">
                      <span className="w-20 shrink-0 text-micro uppercase tracking-[0.05em] text-ink-muted">
                        {c.role === 'conductor' ? 'Conductor' : 'Relevador'}
                      </span>
                      <span className="min-w-0 flex-1">
                        <Link to={`/flota/conductor/${c.id}`} className={cn('block truncate text-base hover:underline', c.active ? 'text-ink' : 'text-ink-muted')}>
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
              <p className="mt-2 text-micro text-ink-muted">Para agregar o quitar a alguien, abra la ficha de ese conductor.</p>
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
      </div>

      {editando ? <BarraDeCambios cambios={cambios} error={error} guardando={guardando} onDescartar={descartar} onGuardar={() => void guardar()} /> : null}
    </div>
  );
}

function Volver() {
  return (
    <Link to="/flota?vista=vehiculos" className="inline-flex items-center gap-1.5 text-base font-medium text-ink-secondary hover:text-ink">
      <ArrowLeft className="size-4" />
      Flota · Vehículos
    </Link>
  );
}
