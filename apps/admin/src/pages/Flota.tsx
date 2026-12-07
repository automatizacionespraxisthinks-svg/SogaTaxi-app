import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Ban, Car, Search, SignalLow, UserX } from 'lucide-react';
import type { Driver, FilaConductorInforme, MovilVinculado } from '@tax/shared';
import { CAPACIDAD_LABEL, esMedioElectronico } from '@tax/shared';
import {
  DIAS_DE_AVISO_DE_VENCIMIENTO,
  DRIVER_STATUS_LABEL,
  DRIVER_STATUS_TONE,
  VEHICLE_TYPE_LABEL,
  ZONA_HORARIA_LOCAL,
  finDeSuspension,
  formatDistance,
  haversineKm,
  maskPhone,
} from '@tax/shared';
import {
  Card,
  EmptyState,
  Input,
  Meta,
  SectionLabel,
  Segmented,
  Stat,
  StatusPill,
  Tabs,
  cn,
} from '@tax/ui';
import { api } from '../api/client';
import { useLive } from '../live/store';
import { zoneOf } from '../live/store';
import { usePuede } from '../api/queries';
import { useCifrasDeHoy } from '../api/informes';
import { NuevoConductorBoton } from '../components/ConductorAdmin';
import { VehiculosAdmin, useVehiculos } from '../components/VehiculosAdmin';
import { GestionCamposExtra } from '../components/CamposExtra';
import { CENTRO_DEL_MAPA } from '../map/style';
import { movilDe } from '../map/taxis';
import { PastillaDePapeles, estadoDeFecha } from '../components/Papeles';

type Filter = 'turno' | 'disponibles' | 'carrera' | 'problema' | 'con-app' | 'sin-app' | 'sin-cedula' | 'todos';

/**
 * Lo que la oficina tiene que atender ya: suspendido, papeles vencidos, sin
 * señal en pleno turno o en un carro inactivo. Pinta la franja roja de la fila.
 * «Nunca ha entrado a la aplicación» NO es un problema (29/11/2026): tiene su
 * propio filtro, «Sin app».
 */
function problemaUrgente(d: Driver): boolean {
  return (
    Boolean(d.suspendidoHasta) ||
    d.vehicle.active === false ||
    estadoDeFecha(d.papelesVence).estado === 'vencido' ||
    (d.status !== 'OFF_SHIFT' && (d.positionAgeSeconds ?? 0) > 60)
  );
}

/**
 * Los datos clave que le faltan (07/12/2026): con alguno, el conductor entra en
 * «Con problema» y la fila dice cuáles. Nacimiento, dirección y contacto de
 * emergencia no cuentan: el listado no los traía y saldrían todos.
 */
function datosQueFaltan(d: Driver): string[] {
  const faltan: string[] = [];
  if (!d.tieneCedula) faltan.push('Sin cédula');
  if (!d.phone) faltan.push('Sin celular');
  if (!d.licenciaVence) faltan.push('Licencia sin fecha');
  if (!(d.moviles ?? []).some((m) => m.activo)) faltan.push('Sin móvil');
  if (d.movilSinFechas) faltan.push('Móvil sin fecha de SOAT o tecnomecánica');
  return faltan;
}

function tieneProblema(d: Driver): boolean {
  return problemaUrgente(d) || datosQueFaltan(d).length > 0;
}

const FILTERS: { value: Filter; label: string; match: (d: Driver) => boolean }[] = [
  { value: 'turno', label: 'En turno', match: (d) => d.status !== 'OFF_SHIFT' },
  { value: 'disponibles', label: 'Disponibles', match: (d) => d.status === 'AVAILABLE' },
  { value: 'carrera', label: 'En carrera', match: (d) => d.status === 'ON_RIDE' },
  { value: 'problema', label: 'Con problema', match: (d) => d.active !== false && tieneProblema(d) },
  /*
   * Con app / Sin app (07/12/2026): si ya entró a la aplicación desde un
   * celular. Se quitó «En pausa» (es parte de «En turno» y se ve en la
   * columna Estado) y «Sin código nuevo» (el aviso sigue en la
   * ficha, en Acceso y estado).
   */
  { value: 'con-app', label: 'Con app', match: (d) => d.active !== false && Boolean(d.deviceRegistered) },
  { value: 'sin-app', label: 'Sin app', match: (d) => d.active !== false && !d.deviceRegistered },
  // Sin cédula entra con su código de conductor mientras tanto.
  { value: 'sin-cedula', label: 'Sin cédula', match: (d) => d.active !== false && !d.tieneCedula },
  // Los desactivados no cuentan: se ven con su propio buscador.
  { value: 'todos', label: 'Todos', match: (d) => d.active !== false },
];

type Orden = 'movil' | 'nombre' | 'carreras';

/**
 * El móvil por el que se conoce al conductor: el del carro en el que está en
 * turno o, fuera de turno, el primero de los que tiene asignados.
 */
function movilFijo(d: Driver): string | null {
  return movilDe(d) ?? d.moviles?.find((m) => m.interno)?.interno ?? null;
}

/**
 * Vehículos (05/12/2026): antes era una pestaña de Flota. La lista con su
 * buscador y el alta, y aparte los campos adicionales de los vehículos.
 */
export function Vehiculos() {
  const [params, setParams] = useSearchParams();
  const vista = params.get('vista') === 'campos' ? 'campos' : 'lista';
  const gestionar = usePuede()('conductores.gestionar');
  return (
    <div className="space-y-4 p-5">
      <Tabs
        value={vista}
        onChange={(v) => setParams(v === 'campos' ? { vista: 'campos' } : {}, { replace: true })}
        options={[
          { value: 'lista', label: 'Vehículos' },
          { value: 'campos', label: 'Campos adicionales del vehículo' },
        ]}
      />
      {vista === 'campos' ? <GestionCamposExtra gestionar={gestionar} entidad="vehiculo" /> : <VehiculosAdmin gestionar={gestionar} />}
    </div>
  );
}

/**
 * Conductores (05/12/2026): antes la primera pestaña de Flota. Cifras,
 * filtros, buscador y alta como estaban; aparte, sus campos adicionales.
 */
export function Conductores() {
  const drivers = useLive((s) => s.drivers);
  const navigate = useNavigate();
  // En la dirección: al volver de una ficha, la lista queda como estaba.
  const [params, setParams] = useSearchParams();
  const filter: Filter = FILTERS.find((f) => f.value === params.get('ver'))?.value ?? 'turno';
  const query = params.get('q') ?? '';
  const orden: Orden = (['movil', 'nombre', 'carreras'] as const).find((o) => o === params.get('orden')) ?? 'movil';
  const cambiar = (clave: string, valor: string) =>
    setParams(
      (previos) => {
        const siguientes = new URLSearchParams(previos);
        if (valor) siguientes.set(clave, valor);
        else siguientes.delete(clave);
        return siguientes;
      },
      { replace: true },
    );
  const setFilter = (f: Filter) => cambiar('ver', f === 'turno' ? '' : f);
  const setQuery = (q: string) => cambiar('q', q);
  const vista = params.get('vista') === 'campos' ? 'campos' : 'lista';
  const setVista = (v: 'lista' | 'campos') => cambiar('vista', v === 'lista' ? '' : v);

  // Solo cortesía: quien autoriza es el guardia de la API, que exige el
  // permiso. Enseñar un botón que siempre falla es peor que ocultarlo.
  const puede = usePuede();
  /*
   * Carreras de hoy y aceptación de cada conductor, del mismo informe que
   * Reportes (17/11/2026). Antes llegaban en 0 fijo y la tarjeta decía
   * «0 carreras hoy · 0 % aceptación» a todos.
   */
  const cifrasHoy = useCifrasDeHoy(puede('reportes.ver'));
  const hoyDe = useMemo(
    () => new Map((cifrasHoy.data?.conductores ?? []).map((fila) => [fila.id, fila])),
    [cifrasHoy.data],
  );
  const gestionar = puede('conductores.gestionar');

  const active = FILTERS.find((f) => f.value === filter) ?? FILTERS[0]!;

  const counts = useMemo(
    () =>
      Object.fromEntries(FILTERS.map((f) => [f.value, drivers.filter(f.match).length])) as Record<
        Filter,
        number
      >,
    [drivers],
  );

  /*
   * Por cédula (07/12/2026): la cédula no llega al panel, así que se le
   * pregunta a la API quién la tiene. Solo con la cédula completa —de 6 a 10
   * dígitos, con o sin puntos—; mientras se escribe, sigue buscando por lo demás.
   */
  const cedulaBuscada = /^[\d.\s]+$/.test(query.trim()) ? query.replace(/\D/g, '') : '';
  const porCedula = useQuery({
    queryKey: ['conductores', 'por-cedula', cedulaBuscada],
    queryFn: ({ signal }) =>
      api.get<{ ids: string[] }>(`/v1/admin/drivers/por-cedula?c=${encodeURIComponent(cedulaBuscada)}`, signal),
    enabled: puede('conductores.gestionar') && cedulaBuscada.length >= 6 && cedulaBuscada.length <= 10,
    staleTime: 30_000,
  });
  const idsPorCedula = useMemo(() => new Set(porCedula.data?.ids ?? []), [porCedula.data]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const digitos = needle.replace(/\D/g, '');
    // Buscando, se mira toda la flota —también los desactivados—, no solo el filtro.
    const base = needle ? drivers : drivers.filter((d) => active.match(d));
    const numero = (d: Driver) => Number((movilFijo(d) ?? '').replace(/\D/g, '')) || Number.MAX_SAFE_INTEGER;
    return base
      .filter(
        (d) =>
          !needle ||
          idsPorCedula.has(d.id) ||
          d.name.toLowerCase().includes(needle) ||
          d.code.includes(needle) ||
          d.vehicle.plate.toLowerCase().includes(needle) ||
          (digitos.length >= 4 && d.phone.replace(/\D/g, '').includes(digitos)) ||
          (d.moviles ?? []).some((m) => m.placa.toLowerCase().includes(needle) || m.interno?.includes(needle)),
      )
      .sort((a, b) =>
        orden === 'nombre'
          ? a.name.localeCompare(b.name, 'es')
          : orden === 'carreras'
            ? (hoyDe.get(b.id)?.asignadas ?? 0) - (hoyDe.get(a.id)?.asignadas ?? 0)
            : numero(a) - numero(b) || a.name.localeCompare(b.name, 'es'),
      );
  }, [drivers, active, query, orden, hoyDe, idsPorCedula]);

  const stale = drivers.filter(
    (d) => d.status !== 'OFF_SHIFT' && (d.positionAgeSeconds ?? 0) > 60,
  ).length;

  /*
   * Conductores y vehículos son dos cuentas distintas (26/11/2026). La
   * tarjeta decía «Flota vinculada · Vehículos habilitados» y mostraba el
   * número de conductores: con 683 conductores y 368 carros, no cuadraba con
   * nada. Solo cuentan los activos; los desactivados van en la pista.
   */
  const conductoresActivos = drivers.filter((d) => d.active !== false).length;
  const conductoresInactivos = drivers.length - conductoresActivos;
  const vehiculos = useVehiculos().data ?? [];
  const vehiculosActivos = vehiculos.filter((v) => v.active).length;
  const vehiculosInactivos = vehiculos.length - vehiculosActivos;

  return (
    <div className="space-y-4 p-5">
      <Tabs
        value={vista}
        onChange={setVista}
        options={[
          { value: 'lista', label: 'Conductores' },
          { value: 'campos', label: 'Campos adicionales del conductor' },
        ]}
      />

      {vista === 'campos' ? (
        <GestionCamposExtra gestionar={gestionar} entidad="conductor" />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Stat
              label="Conductores"
              value={conductoresActivos}
              hint={conductoresInactivos > 0 ? `Activos · ${conductoresInactivos} desactivados` : 'Activos'}
            />
            <Stat
              label="Vehículos"
              value={vehiculosActivos}
              hint={vehiculosInactivos > 0 ? `Activos · ${vehiculosInactivos} desactivados` : 'Activos'}
            />
            <Stat label="En turno" value={counts.turno} tone="info" hint="GPS activo durante el turno" />
            <Stat label="Disponibles" value={counts.disponibles} tone="available" hint="Listos para recibir carreras" />
            <Stat
              label="Sin GPS reciente"
              value={stale}
              tone={stale > 0 ? 'warning' : 'positive'}
              icon={<SignalLow className="size-3.5" />}
              hint="Más de 60 s sin posición"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              value={filter}
              onChange={setFilter}
              options={FILTERS.map((f) => ({ value: f.value, label: f.label, count: counts[f.value] }))}
            />
            <div className="relative min-w-52 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Móvil, nombre, cédula, placa, código o celular…"
                className="pl-8"
                aria-label="Buscar conductores"
              />
            </div>
            <select
              value={orden}
              onChange={(e) => cambiar('orden', e.target.value === 'movil' ? '' : e.target.value)}
              aria-label="Ordenar"
              className="h-9 cursor-pointer rounded-md border border-line bg-surface px-2.5 text-base text-ink hover:border-line-strong"
            >
              <option value="movil">Ordenar: móvil</option>
              <option value="nombre">Ordenar: nombre</option>
              <option value="carreras">Ordenar: carreras de hoy</option>
            </select>
            {gestionar ? <NuevoConductorBoton /> : null}
          </div>

          {rows.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Car className="size-4" />}
                title="Ningún conductor coincide"
                description="Ajuste el filtro o limpie la búsqueda."
              />
            </Card>
          ) : (
            <Card flush className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[52rem] text-left text-base">
                  <thead className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.06em] text-ink-muted">
                    <tr>
                      <th className="w-1.5 p-0" />
                      <th className="px-3 py-2 font-medium">Móvil</th>
                      <th className="px-3 py-2 font-medium">Conductor</th>
                      <th className="px-3 py-2 font-medium">Estado</th>
                      <th className="px-3 py-2 text-right font-medium">Hoy</th>
                      <th className="px-3 py-2 font-medium">Papeles</th>
                      <th className="px-3 py-2 pr-4 font-medium">Aplicación</th>
                    </tr>
                  </thead>
                  <tbody>
                    {/* La tabla pinta hasta 300: con el buscador se llega a cualquiera. */}
                    {rows.slice(0, 300).map((driver) => (
                      <FilaDeConductor
                        key={driver.id}
                        driver={driver}
                        hoy={hoyDe.get(driver.id)}
                        onAbrir={() => navigate(`/conductores/${driver.id}`)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="border-t border-line px-4 py-2 text-micro text-ink-muted">
                {rows.length} {rows.length === 1 ? 'conductor' : 'conductores'}
                {rows.length > 300 ? ' · se muestran los primeros 300: use el buscador para llegar a los demás' : ''}
              </p>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Un conductor en la tabla (29/11/2026): el móvil primero, que es como lo
 * conoce la oficina; su estado, lo de hoy y cómo van sus papeles. Un clic
 * abre su ficha completa.
 */
function FilaDeConductor({
  driver,
  hoy,
  onAbrir,
}: {
  driver: Driver;
  hoy?: FilaConductorInforme;
  onAbrir: () => void;
}) {
  const suspendido = Boolean(driver.suspendidoHasta);
  const inactivo = driver.active === false;
  const sinSenal = driver.status !== 'OFF_SHIFT' && (driver.positionAgeSeconds ?? 0) > 60;
  const problema = !inactivo && problemaUrgente(driver);
  const faltan = inactivo ? [] : datosQueFaltan(driver);
  const movil = movilFijo(driver);
  const placa = driver.vehicle.plate && driver.vehicle.plate !== '—' ? driver.vehicle.plate : (driver.moviles?.[0]?.placa ?? null);

  const franja = inactivo
    ? 'bg-line'
    : problema
      ? 'bg-danger-fill'
      : driver.status === 'AVAILABLE'
        ? 'bg-estado-disponible'
        : driver.status === 'ON_RIDE'
          ? 'bg-estado-en-camino'
          : driver.status === 'PAUSED'
            ? 'bg-estado-pausa'
            : 'bg-line-strong';

  return (
    <tr
      onClick={onAbrir}
      className={cn(
        'cursor-pointer border-b border-line align-middle last:border-0',
        'transition-colors duration-150 hover:bg-surface-sunk',
        inactivo && 'text-ink-muted',
      )}
    >
      <td className={cn('w-1.5 p-0', franja)} />
      <td className="px-3 py-2">
        {movil ? (
          <span className="tnum rounded bg-ink px-1.5 py-0.5 text-caption font-semibold text-on-ink">{movil}</span>
        ) : (
          <span className="text-ink-muted">—</span>
        )}
      </td>
      <td className="max-w-64 px-3 py-2">
        <span className={cn('block truncate', inactivo ? 'text-ink-muted' : 'text-ink')}>{driver.name}</span>
        <span className="flex items-center gap-1.5 text-micro text-ink-muted">
          {placa ? (
            <span className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-ink">{placa}</span>
          ) : null}
          <span>cód. {driver.code}</span>
        </span>
        {faltan.length > 0 ? <span className="mt-0.5 block text-micro text-danger">{faltan.join(' · ')}</span> : null}
      </td>
      <td className="whitespace-nowrap px-3 py-2">
        {inactivo ? (
          <Desactivado />
        ) : suspendido ? (
          <Suspendido hasta={driver.suspendidoHasta!} />
        ) : (
          <StatusPill tone={DRIVER_STATUS_TONE[driver.status]} live={driver.status === 'AVAILABLE'}>
            {DRIVER_STATUS_LABEL[driver.status]}
          </StatusPill>
        )}
        {sinSenal ? (
          <span className="mt-0.5 block text-micro text-danger">
            {driver.appEnSegundoPlano ? 'App en segundo plano' : 'Sin señal de GPS'}
          </span>
        ) : null}
        {driver.vehicle.active === false ? <span className="mt-0.5 block text-micro text-danger">Vehículo inactivo</span> : null}
      </td>
      <td className="tnum px-3 py-2 text-right">
        {hoy?.asignadas ? (
          <>
            <span className="text-ink">{hoy.asignadas}</span>
            <span className="block text-micro text-ink-muted">
              {hoy.tasaAceptacion != null ? `${Math.round(hoy.tasaAceptacion * 100)} % acepta` : ''}
            </span>
          </>
        ) : (
          <span className="text-ink-muted">0</span>
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-2">
        {inactivo ? null : <PastillaDePapeles fecha={driver.papelesVence} />}
      </td>
      <td className="whitespace-nowrap px-3 py-2 pr-4 text-micro text-ink-muted">
        {driver.deviceRegistered ? 'Con app' : 'Sin app'}
      </td>
    </tr>
  );
}

/**
 * Desactivado: fuera de la flota hasta que la oficina lo vuelva a activar.
 *
 * Va primero y en rojo porque es lo más fuerte que puede decir la tarjeta: el
 * despacho lo excluye de toda oleada, así que no cuenta para nada. Y sin el
 * tag no se notaba, porque su estado es «Fuera de turno» —no puede abrir
 * turno—, el mismo que el de quien simplemente no ha entrado hoy: había que
 * abrir la ficha para distinguirlos.
 */
function Desactivado() {
  return (
    <span className="tone-critical inline-flex items-center gap-1 rounded-full border border-[var(--tone-line)] bg-[var(--tone-bg)] px-2 py-0.5 text-micro font-medium text-[var(--tone-ink)]">
      <UserX className="size-3" />
      Desactivado
    </span>
  );
}

/**
 * Suspendido por el reglamento: rojo, porque hoy no puede trabajar. En la
 * tarjeta va solo el día; la hora exacta, en el título y en la ficha.
 */
function Suspendido({ hasta }: { hasta: string }) {
  const dia = new Date(hasta).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', timeZone: ZONA_HORARIA_LOCAL });
  return (
    <span
      title={`Suspendido hasta el ${finDeSuspension(hasta)}`}
      className="tone-critical inline-flex items-center gap-1 rounded-full border border-[var(--tone-line)] bg-[var(--tone-bg)] px-2 py-0.5 text-micro font-medium text-[var(--tone-ink)]"
    >
      <Ban className="size-3" />
      Suspendido hasta el {dia}
    </span>
  );
}

export function DriverDetail({
  driver,
  rideCode,
  hoy,
}: {
  driver: Driver;
  rideCode?: string;
  hoy?: FilaConductorInforme;
}) {
  const zone = driver.position ? zoneOf(driver.position) : undefined;
  const distanceToCenter = driver.position
    ? haversineKm(driver.position, { lat: CENTRO_DEL_MAPA[1], lng: CENTRO_DEL_MAPA[0] })
    : undefined;

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <StatusPill tone={DRIVER_STATUS_TONE[driver.status]} size="md" live={driver.status === 'ON_RIDE'}>
          {DRIVER_STATUS_LABEL[driver.status]}
        </StatusPill>
        {rideCode ? (
          <span className="rounded-full border border-line px-2 py-0.5 font-mono text-micro text-ink-muted">
            {rideCode}
          </span>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Meta label="Teléfono" mono>
          {driver.phone ? maskPhone(driver.phone) : 'Sin celular registrado'}
        </Meta>
        <Meta label="Placa" mono>
          {driver.vehicle.plate}
        </Meta>
        <Meta label="Tipo de vehículo">{driver.vehicle.type ? VEHICLE_TYPE_LABEL[driver.vehicle.type] : '—'}</Meta>
        <Meta label="Capacidad">{driver.vehicle.capacity ? `${driver.vehicle.capacity} pasajeros` : '—'}</Meta>
        <Meta label="Carreras hoy">{hoy ? `${hoy.asignadas} tomadas · ${hoy.finalizadas} finalizadas` : '0'}</Meta>
        <Meta label="Aceptación hoy">
          {hoy?.tasaAceptacion != null ? `${Math.round(hoy.tasaAceptacion * 100)} % de ${hoy.ofertas} ofertas` : '—'}
        </Meta>
        <Meta label="Recibe">
          {['Efectivo', ...(driver.capacidades ?? []).filter(esMedioElectronico).map((c) => CAPACIDAD_LABEL[c])].join(', ')}
        </Meta>
        <Meta label="Servicios">
          {(driver.capacidades ?? []).filter((c) => !esMedioElectronico(c)).map((c) => CAPACIDAD_LABEL[c]).join(', ') ||
            'Solo carreras'}
        </Meta>
      </div>

      <div>
        <SectionLabel>Posición</SectionLabel>
        <div className="mt-2 space-y-1.5 rounded-md border border-line p-3 text-base">
          {driver.position ? (
            <>
              <Row label="Zona">{zone?.name ?? 'Fuera de zona'}</Row>
              <Row label="Antigüedad">{driver.positionAgeSeconds ?? 0} s</Row>
              <Row label="Distancia al centro">
                {distanceToCenter !== undefined ? formatDistance(distanceToCenter) : '—'}
              </Row>
              <Row label="Coordenadas">
                <span className="font-mono text-caption">
                  {driver.position.lat.toFixed(5)}, {driver.position.lng.toFixed(5)}
                </span>
              </Row>
            </>
          ) : (
            <p className="text-ink-muted">
              Sin turno abierto: el GPS no se registra fuera del turno.
            </p>
          )}
        </div>
      </div>

      <Vinculacion driver={driver} />

      <div>
        <SectionLabel>Seguridad</SectionLabel>
        <div className="mt-2 space-y-1.5 rounded-md border border-line p-3 text-base">
          <Row label="Dispositivo registrado">{driver.deviceRegistered ? 'Sí' : 'No'}</Row>
          <Row label="Acceso">
            {driver.tieneCedula ? 'Cédula' : 'Código de conductor (falta la cédula)'} + código de 6 caracteres · un celular a
            la vez
          </Row>
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-caption text-ink-muted">{label}</span>
      <span className="text-ink">{children}</span>
    </div>
  );
}

/* ------------------------------------------------------- listado maestro --- */

const fechaCorta = (dia: string) =>
  new Date(`${dia}T12:00:00Z`).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * La licencia, como la mira la oficina: vencida, por vencer pronto, o al
 * día. Solo avisa; no impide trabajar, que eso lo decide la empresa.
 */
function estadoLicencia(vence?: string): { texto: string; alerta?: string } {
  if (!vence) return { texto: 'Sin dato en el listado' };
  const dias = Math.floor((Date.parse(`${vence}T23:59:59-05:00`) - Date.now()) / 86_400_000);
  if (dias < 0) return { texto: `Vencida desde el ${fechaCorta(vence)}`, alerta: 'Licencia vencida' };
  if (dias <= DIAS_DE_AVISO_DE_VENCIMIENTO) {
    return { texto: `Vence el ${fechaCorta(vence)}`, alerta: dias === 0 ? 'Licencia vence hoy' : `Licencia vence en ${dias} días` };
  }
  return { texto: `Al día, vence el ${fechaCorta(vence)}` };
}

function Vinculacion({ driver }: { driver: Driver }) {
  const licencia = estadoLicencia(driver.licenciaVence);
  const moviles: MovilVinculado[] = driver.moviles ?? [];
  return (
    <div>
      <SectionLabel>Vinculación con la empresa</SectionLabel>
      <div className="mt-2 space-y-1.5 rounded-md border border-line p-3 text-base">
        {moviles.length ? (
          moviles.map((m) => (
            <Row key={m.placa} label={m.rol === 'conductor' ? 'Conductor del móvil' : 'Relevador del móvil'}>
              <span className="font-mono">{m.interno ?? '—'}</span> · <span className="font-mono">{m.placa}</span>
              {m.marca ? ` · ${m.marca}${m.modelo ? ` ${m.modelo}` : ''}` : ''}
              {!m.activo ? ' · inactivo' : ''}
            </Row>
          ))
        ) : (
          <p className="text-ink-muted">Sin móvil en el listado maestro.</p>
        )}
        <Row label="Licencia">
          <span className={licencia.alerta ? 'text-[var(--t-warning-ink)]' : undefined}>{licencia.texto}</span>
        </Row>
        {driver.licenciaRestriccion ? <Row label="Restricción">{driver.licenciaRestriccion}</Row> : null}
      </div>
    </div>
  );
}
