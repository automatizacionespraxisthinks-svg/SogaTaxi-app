import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Car, FileBadge, ListPlus, Pencil, ShieldCheck, UserRound } from 'lucide-react';
import { DRIVER_STATUS_LABEL, DRIVER_STATUS_TONE, telefonoColombiano } from '@tax/shared';
import { Button, EmptyState, StatusPill, Tabs, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { usePuede } from '../api/queries';
import { useCifrasDeHoy } from '../api/informes';
import { actions, useLive } from '../live/store';
import { movilDe } from '../map/taxis';
import { GestionConductor } from '../components/ConductorAdmin';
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
import { DriverDetail } from './Flota';
import { TurnosYServicios } from '../components/Recorrido';

/**
 * La ficha de un conductor, en pantalla completa (29/11/2026).
 *
 * Antes era un panel angosto con todo en una lista, y editar estaba
 * repartido en tres sitios. Ahora toda su información está aquí, por
 * secciones, y un solo botón «Editar» vuelve editables todos los campos a la
 * vez; abajo se ve cuántos cambios hay sin guardar.
 *
 * Sin «Gestionar conductores» se ve igual pero solo de lectura, y sin la
 * cédula, la dirección ni el contacto de emergencia: esos no salen de la API.
 */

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
    active: boolean;
    role: string;
    vence: string | null;
  }[];
  excepcion: ExcepcionVigente | null;
  reglas: { bloqueo: boolean; diasDeAviso: number[] };
}

interface Borrador {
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
}

/** `+573105552190` → `3105552190`, que es como se digita. */
const local = (telefono: string | null | undefined) => (telefono ?? '').replace(/^\+57/, '');
/** `3105552190` → `310 555 2190`. */
const bonito = (digitos: string) =>
  digitos.length === 10 ? `${digitos.slice(0, 3)} ${digitos.slice(3, 6)} ${digitos.slice(6)}` : digitos;

function borradorDe(f: Ficha, extra: Record<string, string>): Borrador {
  return {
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
  };
}

const ETIQUETA: Record<string, string> = {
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
  const puede = usePuede();
  const gestionar = puede('conductores.gestionar');
  const suspender = puede('conductores.suspender');
  const eliminar = puede('conductores.eliminar');
  const habilitar = puede('documentos.excepcion');
  /** La ficha de siempre, o sus turnos con los servicios y el recorrido (02/12/2026). */
  const [vista, setVista] = useState<'ficha' | 'turnos'>('ficha');

  const driver = useLive((s) => s.drivers.find((d) => d.id === driverId));
  const cargando = useLive((s) => s.loading);
  const rides = useLive((s) => s.rides);
  const cifras = useCifrasDeHoy(puede('reportes.ver'));
  const hoy = cifras.data?.conductores.find((c) => c.id === driverId);
  const enCurso = rides.find((r) => r.driverId === driverId && ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(r.status));
  const campos = useCamposExtra().data ?? [];

  const ficha = useQuery({
    queryKey: ['ficha-conductor', driverId],
    queryFn: () => api.get<Ficha>(`/v1/admin/documentos/ficha/conductor/${driverId}`),
    enabled: Boolean(driverId),
  });
  const f = ficha.data;
  const ventana = Math.max(...(f?.reglas.diasDeAviso ?? [30]));

  const [editando, setEditando] = useState(false);
  const original = useMemo(() => (f ? borradorDe(f, driver?.extra ?? {}) : null), [f, driver?.extra]);
  const [b, setB] = useState<Borrador | null>(null);
  // Otra ficha: lo que se estaba editando era de la anterior.
  const [fichaDe, setFichaDe] = useState(driverId);
  if (fichaDe !== driverId) {
    setFichaDe(driverId);
    setEditando(false);
    setB(null);
  }
  // Mientras no se edita, el borrador es lo guardado.
  useEffect(() => {
    if (!editando) setB(original);
  }, [original, editando]);
  const [error, setError] = useState<string | null>(null);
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
      lista.push('Otros datos');
    }
    return lista;
  }, [b, original, f, campos]);

  // Salir con cambios sin guardar avisa: el navegador pregunta antes de cerrar.
  useEffect(() => {
    if (!editando || cambios.length === 0) return;
    const avisar = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', avisar);
    return () => window.removeEventListener('beforeunload', avisar);
  }, [editando, cambios.length]);

  /* ---------------------------------------------------------- errores --- */

  const errores = useMemo(() => {
    if (!b || !original) return {} as Record<string, string>;
    const e: Record<string, string> = {};
    if (b.name.trim().length < 3) e.name = 'Escriba el nombre completo';
    if (b.phone !== original.phone && !/^\+57\d{10}$/.test(telefonoColombiano(b.phone))) e.phone = 'Son 10 dígitos y empieza por 3';
    if (b.cedula !== original.cedula && !/^\d{6,10}$/.test(b.cedula)) e.cedula = 'Entre 6 y 10 dígitos, sin puntos';
    if (b.emergencyPhone && b.emergencyPhone !== original.emergencyPhone && !/^\+57\d{10}$/.test(telefonoColombiano(b.emergencyPhone))) {
      e.emergencyPhone = 'Son 10 dígitos';
    }
    if (!camposExtraValidos(campos, 'conductor', b.extra)) e.extra = 'Revise los otros datos';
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
      if (b.name !== original.name) cuerpo.name = b.name.trim();
      if (b.phone !== original.phone) cuerpo.phone = telefonoColombiano(b.phone);
      if (b.cedula !== original.cedula) cuerpo.cedula = b.cedula;
      if (b.address !== original.address) cuerpo.address = b.address.trim() || null;
      if (b.birthDate !== original.birthDate) cuerpo.birthDate = b.birthDate || null;
      if (b.emergencyName !== original.emergencyName) cuerpo.emergencyName = b.emergencyName.trim() || null;
      if (b.emergencyPhone !== original.emergencyPhone) cuerpo.emergencyPhone = b.emergencyPhone ? telefonoColombiano(b.emergencyPhone) : null;
      if (b.licenseCategory !== original.licenseCategory) cuerpo.licenseCategory = b.licenseCategory.trim() || null;
      if (b.licenseRestriction !== original.licenseRestriction) cuerpo.licenseRestriction = b.licenseRestriction.trim() || null;
      const extraNuevo = soloCamposEnUso(campos, 'conductor', b.extra);
      if (JSON.stringify(extraNuevo) !== JSON.stringify(soloCamposEnUso(campos, 'conductor', original.extra))) cuerpo.extra = extraNuevo;
      if (Object.keys(cuerpo).length > 0) await api.patch(`/v1/admin/drivers/${f.id}`, cuerpo);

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
      }
      await Promise.all([ficha.refetch(), actions.refreshDrivers(), qc.invalidateQueries({ queryKey: ['cedula', f.id] })]);
      toast.push({ tone: 'positive', title: 'Cambios guardados', description: `${b.name.trim()} · código ${f.code}` });
      setEditando(false);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Revise la conexión.');
      // Parte pudo haberse guardado: se vuelve a leer para no mostrar lo que no es.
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

  /* ------------------------------------------------------------ vista --- */

  if (!driver || !f || !b) {
    return (
      <div className="p-5">
        <Volver />
        {ficha.isError || (!cargando && !driver) ? (
          <EmptyState
            icon={<UserRound className="size-4" />}
            title="No se encontró ese conductor"
            description="Puede que se haya eliminado. Vuelva a Flota y búsquelo."
            action={<Button onClick={() => navigate('/flota')}>Ir a Flota</Button>}
          />
        ) : (
          <p className="mt-4 text-base text-ink-muted">Cargando la ficha…</p>
        )}
      </div>
    );
  }

  const pon = (campo: keyof Borrador) => (valor: string) => setB((actual) => (actual ? { ...actual, [campo]: valor } : actual));
  const cambio = (campo: keyof Borrador) => editando && (b as unknown as Record<string, unknown>)[campo] !== (original as unknown as Record<string, unknown>)[campo];
  const movil = movilDe(driver) ?? f.vehiculos.find((v) => v.internalNumber)?.internalNumber ?? null;
  const placa = driver.vehicle.plate && driver.vehicle.plate !== '—' ? driver.vehicle.plate : (f.vehiculos[0]?.plate ?? null);
  const iniciales = f.name.split(/\s+/).slice(0, 2).map((p) => p.charAt(0)).join('').toUpperCase();
  const papeles = estadoDeFecha(driver.papelesVence, ventana);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-5 pt-4">
          <Volver />
        </div>

        <header className="mx-5 mt-3 flex flex-wrap items-center gap-4 rounded-lg bg-ink px-5 py-4 text-on-ink">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-brand text-xl font-bold text-on-brand">
            {iniciales}
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[1.375rem] font-semibold leading-tight">{f.name}</h1>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-base text-on-ink-muted">
              {movil ? <span className="tnum rounded bg-brand px-1.5 font-semibold text-on-brand">Móvil {movil}</span> : null}
              {placa ? <span className="tnum rounded-sm border border-on-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink">{placa}</span> : null}
              <span>código {f.code}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {driver.active === false ? (
              <StatusPill tone="neutral" inverse>Desactivado</StatusPill>
            ) : (
              <StatusPill tone={DRIVER_STATUS_TONE[driver.status]} inverse>{DRIVER_STATUS_LABEL[driver.status]}</StatusPill>
            )}
            <PastillaDePapeles fecha={driver.papelesVence} ventana={ventana} className="bg-surface" />
            {gestionar && !editando ? (
              <Button variant="primary" icon={<Pencil className="size-4" />} onClick={() => setEditando(true)}>
                Editar
              </Button>
            ) : null}
          </div>
        </header>

        {f.reglas.bloqueo && papeles.estado === 'vencido' && !f.excepcion ? (
          <p className="tone-critical mx-5 mt-3 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-2.5 text-base font-medium text-[var(--tone-ink)]">
            Tiene un documento vencido. Si bloquea, no puede abrir turno hasta que se actualice la fecha o se le habilite por excepción.
          </p>
        ) : null}

        {editando ? null : (
          <div className="mx-5 mt-4">
            <Tabs
              value={vista}
              onChange={setVista}
              options={[
                { value: 'ficha', label: 'Ficha' },
                { value: 'turnos', label: 'Turnos y servicios' },
              ]}
            />
          </div>
        )}

        {vista === 'turnos' && !editando ? <TurnosYServicios driverId={f.id} /> : null}

        <div className={cn('grid gap-4 p-5 xl:grid-cols-2', vista === 'turnos' && !editando && 'hidden')}>
          <div className="space-y-4">
            <Seccion titulo="Datos personales" icono={<UserRound className="size-4" />}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Dato etiqueta="Nombre completo" valor={b.name} editando={editando} onCambiar={pon('name')} cambiado={cambio('name')} error={editando ? errores.name : undefined} maxLength={120} className="sm:col-span-2" />
                <Dato etiqueta="Celular" valor={b.phone} mostrar={bonito(b.phone)} editando={editando} onCambiar={(v) => pon('phone')(v.replace(/\D/g, ''))} cambiado={cambio('phone')} error={editando ? errores.phone : undefined} tipo="tel" mono maxLength={10} />
                {f.personales ? (
                  <>
                    <Dato
                      etiqueta="Cédula"
                      valor={b.cedula}
                      editando={editando}
                      onCambiar={(v) => pon('cedula')(v.replace(/\D/g, ''))}
                      cambiado={cambio('cedula')}
                      error={editando ? errores.cedula : undefined}
                      ayuda={f.personales.cedulaIlegible ? 'Está registrada pero no se puede mostrar: escríbala de nuevo.' : undefined}
                      tipo="tel"
                      mono
                      maxLength={10}
                    />
                    <Dato etiqueta="Dirección" valor={b.address} editando={editando} onCambiar={pon('address')} cambiado={cambio('address')} maxLength={160} />
                    <Dato etiqueta="Fecha de nacimiento" valor={b.birthDate} mostrar={fechaCorta(b.birthDate)} editando={editando} onCambiar={pon('birthDate')} cambiado={cambio('birthDate')} tipo="date" />
                    <Dato etiqueta="En emergencia llamar a" valor={b.emergencyName} editando={editando} onCambiar={pon('emergencyName')} cambiado={cambio('emergencyName')} maxLength={120} />
                    <Dato etiqueta="Celular de emergencia" valor={b.emergencyPhone} mostrar={bonito(b.emergencyPhone)} editando={editando} onCambiar={(v) => pon('emergencyPhone')(v.replace(/\D/g, ''))} cambiado={cambio('emergencyPhone')} error={editando ? errores.emergencyPhone : undefined} tipo="tel" mono maxLength={10} />
                  </>
                ) : null}
              </div>
            </Seccion>

            <Seccion titulo="Documentos del conductor" icono={<FileBadge className="size-4" />}>
              <TablaDeDocumentos
                documentos={f.documentos}
                valores={b.docs}
                editando={editando}
                ventana={ventana}
                onCambiar={(clave, campo, valor) =>
                  setB((actual) => (actual ? { ...actual, docs: { ...actual.docs, [clave]: { ...actual.docs[clave]!, [campo]: valor } } } : actual))
                }
              />
              <div className="mt-3 grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
                <Dato etiqueta="Categoría de la licencia" valor={b.licenseCategory} editando={editando} onCambiar={(v) => pon('licenseCategory')(v.toUpperCase())} cambiado={cambio('licenseCategory')} placeholder="C1" maxLength={10} />
                <Dato etiqueta="Restricción" valor={b.licenseRestriction} editando={editando} onCambiar={pon('licenseRestriction')} cambiado={cambio('licenseRestriction')} placeholder="Usa lentes" maxLength={120} />
              </div>
              <div className="mt-3 border-t border-line pt-3">
                <Excepcion entidad="conductor" id={f.id} vigente={f.excepcion} puede={habilitar} onCambio={() => void ficha.refetch()} />
              </div>
            </Seccion>

            {campos.some((c) => c.entidad === 'conductor' && c.activo) ? (
              <Seccion titulo="Otros datos de la empresa" icono={<ListPlus className="size-4" />}>
                <fieldset disabled={!editando} className={cn(!editando && 'opacity-90')}>
                  <CamposExtraDeLaFicha
                    entidad="conductor"
                    valores={b.extra}
                    onCambiar={(extra) => setB((actual) => (actual ? { ...actual, extra } : actual))}
                  />
                </fieldset>
              </Seccion>
            ) : null}
          </div>

          <div className="space-y-4">
            <Seccion titulo="Vehículos que puede manejar" icono={<Car className="size-4" />}>
              {f.vehiculos.length === 0 ? (
                <p className="text-base text-ink-muted">Ninguno todavía: sin un vehículo permitido no puede abrir turno.</p>
              ) : (
                <ul>
                  {f.vehiculos.map((v) => (
                    <li key={v.id} className="flex items-center gap-3 border-b border-line py-2 last:border-b-0">
                      {v.internalNumber ? (
                        <span className="tnum rounded bg-ink px-1.5 py-0.5 text-caption font-semibold text-on-ink">{v.internalNumber}</span>
                      ) : null}
                      <span className="min-w-0 flex-1">
                        <Link to={`/flota/vehiculo/${v.id}`} className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1.5 font-mono text-caption text-ink hover:underline">
                          {v.plate}
                        </Link>
                        <span className="ml-2 text-micro text-ink-muted">
                          {v.role === 'conductor' ? 'Conductor' : 'Relevador'}
                          {v.brand ? ` · ${v.brand}${v.modelYear ? ` ${v.modelYear}` : ''}` : ''}
                          {v.active ? '' : ' · inactivo'}
                        </span>
                      </span>
                      <PastillaDePapeles fecha={v.vence} ventana={ventana} />
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-micro text-ink-muted">
                Los papeles de cada carro se ven y se actualizan en su ficha: toque la placa. Para agregar o quitar carros, abajo en «Gestión».
              </p>
            </Seccion>

            <Seccion titulo="Ahora" icono={<ShieldCheck className="size-4" />}>
              <DriverDetail driver={driver} rideCode={enCurso?.code} hoy={hoy} />
            </Seccion>

            {gestionar || suspender || eliminar ? (
              <section className="rounded-lg border border-line bg-surface p-4 shadow-sm">
                <GestionConductor driver={driver} gestionar={gestionar} suspender={suspender} eliminar={eliminar} rideCode={enCurso?.code} enFicha />
              </section>
            ) : null}
          </div>
        </div>
      </div>

      {editando ? <BarraDeCambios cambios={cambios} error={error} guardando={guardando} onDescartar={descartar} onGuardar={() => void guardar()} /> : null}
    </div>
  );
}

function Volver() {
  return (
    <Link to="/flota" className="inline-flex items-center gap-1.5 text-base font-medium text-ink-secondary hover:text-ink">
      <ArrowLeft className="size-4" />
      Flota · Conductores
    </Link>
  );
}
