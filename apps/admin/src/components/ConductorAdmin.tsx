import { useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import { useNavigate } from 'react-router';
import {
  Ban,
  BatteryCharging,
  CarFront,
  Check,
  Clock,
  Copy,
  FlaskConical,
  History,
  KeyRound,
  PawPrint,
  Smartphone,
  Trash2,
  UserPlus,
  Wallet,
  Wine,
} from 'lucide-react';
import type { Capacidad, Driver } from '@tax/shared';
import { CAPACIDAD_LABEL, MEDIOS_ELECTRONICOS, SERVICIOS, formatDateTime, telefonoColombiano } from '@tax/shared';
import {
  DIAS_DE_SUSPENSION,
  MAX_DIAS_SUSPENSION,
  finDeSuspension,
  formatRelative,
} from '@tax/shared';
import {
  Banner,
  Button,
  Field,
  Input,
  Modal,
  Sheet,
  Textarea,
  cn,
  transition,
  useToast,
} from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useRefrescarDocumentos } from '../api/documentos';
import { actions } from '../live/store';
import { SelectorDeVehiculos, useVehiculos } from './VehiculosAdmin';
import { Caja, FilaDeFicha, TituloDeBloque } from './FichaPiezas';
import { Interruptor } from './Interruptor';

/**
 * Gestión de conductores desde la oficina (§6, §8.1).
 *
 * Todo lo que hay aquí lo autoriza el servidor, no esta pantalla: los
 * endpoints exigen «Gestionar conductores» o «Suspender conductores». Ocultar
 * los botones a quien no los tiene es cortesía —enseñar algo que siempre va a
 * fallar es peor que no enseñarlo—, no la barrera.
 *
 * El PIN aparece una sola vez, cuando se genera. No hay «ver PIN» en ningún
 * sitio porque en la base solo existe su hash Argon2; la única salida cuando
 * un conductor lo olvida es generarle otro.
 */

/* ---------------------------------------- código de acceso, una sola vez --- */

function PinUnaVez({ code, pin, nuevo, onCerrar }: { code: string; pin: string; /** Recién dado de alta: no hay código anterior. */ nuevo?: boolean; onCerrar: () => void }) {
  const [copiado, setCopiado] = useState(false);

  const copiar = async () => {
    try {
      await navigator.clipboard.writeText(pin);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2000);
    } catch {
      // Sin permiso de portapapeles queda leerlo de la pantalla.
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transition.enter}
      className="space-y-4"
    >
      <Banner tone="warning">
        Este código no se vuelve a mostrar: entrégueselo al conductor ahora.
        {nuevo ? null : ' El anterior deja de servir y la sesión que tuviera abierta en su celular se cierra.'}
      </Banner>

      <div className="rounded-lg border border-line bg-surface-sunk p-5 text-center">
        <p className="text-caption text-ink-muted">Código de acceso del conductor {code}</p>
        <p className="mt-1 select-all font-mono text-display font-semibold tracking-[0.25em] text-ink">
          {pin}
        </p>
      </div>

      <div className="flex gap-2">
        <Button
          className="flex-1"
          icon={copiado ? <Check className="size-4" /> : <Copy className="size-4" />}
          onClick={() => void copiar()}
        >
          {copiado ? 'Copiado' : 'Copiar'}
        </Button>
        <Button variant="primary" className="flex-1" onClick={onCerrar}>
          Ya lo entregué
        </Button>
      </div>
    </motion.div>
  );
}

/* ----------------------------------------------------- alta de conductor --- */

interface NuevoConductor {
  code: string;
  name: string;
  phone: string;
  /** Opcional al dar de alta; se puede completar después en «Editar datos». */
  cedula: string;
  /** Los vehículos que podrá manejar: solo abrirá turno en estos. */
  vehicleIds: string[];
}

const VACIO: NuevoConductor = { code: '', name: '', phone: '+57', cedula: '', vehicleIds: [] };

export function NuevoConductorBoton() {
  const [abierto, setAbierto] = useState(false);
  const [datos, setDatos] = useState<NuevoConductor>(VACIO);
  const [creado, setCreado] = useState<{ code: string; pin: string } | null>(null);
  const [error, setError] = useState<string>();
  const toast = useToast();
  const refrescarTodo = useRefrescarDocumentos();

  const vehiculos = useVehiculos(abierto);

  const crear = useMutation({
    mutationFn: ({ cedula, ...body }: NuevoConductor) =>
      api.post<{ code: string; pin: string }>('/v1/admin/drivers', { ...body, phone: telefonoColombiano(body.phone), ...(cedula ? { cedula } : {}) }),
    onSuccess: async (respuesta) => {
      setCreado({ code: respuesta.code, pin: respuesta.pin });
      setError(undefined);
      await refrescarTodo();
    },
    onError: (causa: unknown) => {
      setError(
        causa instanceof ApiError
          ? causa.message
          : 'No se pudo dar de alta. Intente de nuevo.',
      );
    },
  });

  const cerrar = () => {
    // Mientras se crea no se cierra: su código de acceso se muestra una sola vez.
    if (crear.isPending) return;
    setAbierto(false);
    setCreado(null);
    setDatos(VACIO);
    setError(undefined);
  };

  const celularValido = /^\+57\d{10}$/.test(telefonoColombiano(datos.phone));
  const hayEscrito = Boolean(datos.code || datos.name || datos.cedula || datos.vehicleIds.length || datos.phone !== VACIO.phone);
  const cedulaValida = datos.cedula === '' || /^\d{6,10}$/.test(datos.cedula);
  const listo =
    /^[0-9]{1,10}$/.test(datos.code) &&
    datos.name.trim().length >= 3 &&
    celularValido &&
    cedulaValida &&
    datos.vehicleIds.length > 0;

  return (
    <>
      <Button icon={<UserPlus className="size-4" />} onClick={() => setAbierto(true)}>
        Nuevo conductor
      </Button>

      <Sheet
        open={abierto}
        onClose={creado ? () => undefined : cerrar}
        soloConBotones={Boolean(creado) || hayEscrito || crear.isPending}
        title={creado ? 'Conductor dado de alta' : 'Nuevo conductor'}
        subtitle={creado ? undefined : 'El código de acceso se genera solo y se muestra una vez'}
      >
        {creado ? (
          <PinUnaVez
            code={creado.code}
            pin={creado.pin}
            nuevo
            onCerrar={() => {
              toast.push({ tone: 'positive', title: `Conductor ${creado.code} dado de alta` });
              cerrar();
            }}
          />
        ) : (
          <div className="space-y-4">
            <Field label="Código" htmlFor="code" required hint="El número con el que entra cada mañana.">
              <Input
                id="code"
                inputMode="numeric"
                placeholder="106"
                maxLength={10}
                value={datos.code}
                onChange={(e) => setDatos({ ...datos, code: e.target.value.replace(/\D/g, '') })}
                className="font-mono"
              />
            </Field>

            <Field label="Nombre completo" htmlFor="name" required>
              <Input
                id="name"
                maxLength={120}
                value={datos.name}
                onChange={(e) => setDatos({ ...datos, name: e.target.value })}
              />
            </Field>

            <Field label="Teléfono" htmlFor="phone" required hint={celularValido || datos.phone.length < 13 ? 'Con indicativo: +573001234567' : 'Son 10 dígitos después del +57'}>
              <Input
                id="phone"
                maxLength={13}
                inputMode="tel"
                value={datos.phone}
                onChange={(e) => setDatos({ ...datos, phone: e.target.value.replace(/[^\d+]/g, '') })}
                className="font-mono"
              />
            </Field>

            <Field
              label="Cédula"
              htmlFor="cedula-nuevo"
              hint={cedulaValida ? 'Solo números, sin puntos. Se puede completar después.' : 'Entre 6 y 10 dígitos, sin puntos'}
            >
              <Input
                id="cedula-nuevo"
                inputMode="numeric"
                maxLength={10}
                value={datos.cedula}
                onChange={(e) => setDatos({ ...datos, cedula: e.target.value.replace(/\D/g, '') })}
                className="font-mono"
              />
            </Field>

            {/* Solo podrá abrir turno o cambiar de carro dentro de estos
                (18/11/2026). Un vehículo nuevo se da de alta antes en la
                sección Vehículos. */}
            <Field
              label="Vehículos que puede manejar"
              htmlFor="vehiculos-nuevo"
              required
              hint="Solo podrá abrir turno o cambiar de carro en estos. ¿Falta uno? Créelo en la pestaña Vehículos."
            >
              <SelectorDeVehiculos
                id="vehiculos-nuevo"
                value={datos.vehicleIds}
                onChange={(vehicleIds) => setDatos({ ...datos, vehicleIds })}
                vehiculos={vehiculos.data ?? []}
                cargando={vehiculos.isLoading}
              />
            </Field>

            {error ? <Banner tone="critical">{error}</Banner> : null}

            <Button
              variant="primary"
              size="lg"
              className="w-full"
              disabled={!listo}
              loading={crear.isPending}
              onClick={() => crear.mutate(datos)}
            >
              Dar de alta
            </Button>
          </div>
        )}
      </Sheet>
    </>
  );
}

/* --------------------------------------------- gestión de un conductor --- */

interface Dispositivo {
  id: string;
  label: string;
  lastSeenAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  recibeAvisos: boolean;
}

/**
 * Suspensión por el reglamento interno: la desactivación con fecha de vuelta.
 *
 * Se elige en días porque así la piden («tres días»), contados desde ahora,
 * y debajo se ve la fecha exacta en que vuelve antes de confirmar. El motivo
 * es obligatorio: es una sanción y tiene que poder explicarse después. Al
 * cumplirse vuelve solo; «Levantar» es para perdonar antes de tiempo.
 */
function Suspension({ driver }: { driver: Driver }) {
  const toast = useToast();
  const refrescarTodo = useRefrescarDocumentos();
  const [abierta, setAbierta] = useState(false);
  const [dias, setDias] = useState<number>(3);
  const [otra, setOtra] = useState('');
  const [motivo, setMotivo] = useState('');

  const diasElegidos = otra ? Number(otra) : dias;
  const diasValidos = Number.isInteger(diasElegidos) && diasElegidos >= 1 && diasElegidos <= MAX_DIAS_SUSPENSION;
  const motivoValido = motivo.trim().length >= 5;

  const suspender = useMutation({
    mutationFn: () =>
      api.post<{ suspendidoHasta: string }>(`/v1/admin/drivers/${driver.id}/suspension`, {
        dias: diasElegidos,
        motivo: motivo.trim(),
      }),
    onSuccess: async (r) => {
      await refrescarTodo();
      setAbierta(false);
      setOtra('');
      setMotivo('');
      toast.push({
        tone: 'warning',
        title: `Suspendido hasta el ${finDeSuspension(r.suspendidoHasta)}`,
        description: 'Deja de recibir carreras ya y no puede entrar a la aplicación. Una carrera en curso la termina.',
      });
    },
    onError: (error) =>
      toast.push({
        tone: 'critical',
        title: 'No se pudo suspender',
        description: error instanceof ApiError ? error.message : undefined,
      }),
  });

  const levantar = useMutation({
    mutationFn: () => api.del(`/v1/admin/drivers/${driver.id}/suspension`),
    onSuccess: async () => {
      await refrescarTodo();
      toast.push({ tone: 'positive', title: 'Suspensión levantada', description: 'Ya puede volver a trabajar.' });
    },
    onError: () => toast.push({ tone: 'critical', title: 'No se pudo levantar la suspensión' }),
  });

  if (driver.suspendidoHasta) {
    return (
      <FilaDeFicha
        aviso
        icono={<Ban />}
        titulo={<span className="font-medium">Suspendido hasta el {finDeSuspension(driver.suspendidoHasta)}</span>}
        nota={`${driver.motivoSuspension ? `«${driver.motivoSuspension}» · ` : ''}Vuelve solo al cumplirse la fecha.`}
        accion={
          <Button size="sm" variant="secondary" loading={levantar.isPending} onClick={() => levantar.mutate()}>
            Levantar
          </Button>
        }
      />
    );
  }

  return (
    <FilaDeFicha
      icono={<Clock />}
      titulo="Suspensión"
      nota="Sin suspensión. Por el reglamento interno: con motivo y por días; no recibe carreras ni entra a la aplicación, y vuelve solo."
      accion={
        !abierta ? (
          <Button size="sm" variant="secondary" onClick={() => setAbierta(true)}>
            Suspender…
          </Button>
        ) : null
      }
    >
      {abierta ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (diasValidos && motivoValido) suspender.mutate();
          }}
        >
          <Field label="Cuántos días" hint={`De 1 a ${MAX_DIAS_SUSPENSION}, contados desde ahora.`}>
            <div className="flex flex-wrap items-center gap-1.5">
              {DIAS_DE_SUSPENSION.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => {
                    setDias(n);
                    setOtra('');
                  }}
                  className={cn(
                    'h-8 rounded-md border px-3 text-caption font-medium transition-colors',
                    !otra && dias === n
                      ? 'border-[var(--brand)] bg-brand text-on-brand'
                      : 'border-line-strong bg-surface text-ink hover:bg-surface-sunk',
                  )}
                >
                  {n} {n === 1 ? 'día' : 'días'}
                </button>
              ))}
              <div className="w-20">
                <Input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_DIAS_SUSPENSION}
                  placeholder="Otro"
                  aria-label="Otra cantidad de días"
                  value={otra}
                  onChange={(e) => setOtra(e.target.value.replace(/\D/g, '').slice(0, 2))}
                  className="h-8"
                />
              </div>
            </div>
          </Field>

          <Field label="Motivo" htmlFor="motivo-suspension" required>
            <Textarea
              id="motivo-suspension"
              rows={2}
              maxLength={280}
              placeholder="Qué falta del reglamento se sanciona"
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
            />
          </Field>

          <p className="text-caption text-ink-secondary">
            {diasValidos
              ? // Sin punto final: la hora ya termina en «p. m.».
                `Vuelve a trabajar el ${finDeSuspension(new Date(Date.now() + diasElegidos * 86_400_000))}`
              : `Escriba entre 1 y ${MAX_DIAS_SUSPENSION} días.`}
          </p>

          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setAbierta(false)}>
              Cancelar
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="danger"
              disabled={!diasValidos || !motivoValido}
              loading={suspender.isPending}
            >
              {diasValidos ? `Suspender ${diasElegidos} ${diasElegidos === 1 ? 'día' : 'días'}` : 'Suspender'}
            </Button>
          </div>
        </form>
      ) : null}
    </FilaDeFicha>
  );
}

/*
 * Las piezas de la ficha del conductor (04/12/2026). Antes iban todas juntas
 * en un bloque «Gestión»; ahora cada una va en su pestaña: acceso y estado,
 * vehículos y servicios. Todo se guarda en el acto, como antes.
 */

/** Los celulares del conductor: el activo y los cerrados. */
export function useDispositivos(driverId: string, activo: boolean) {
  return useQuery({
    queryKey: ['dispositivos', driverId],
    queryFn: () => api.get<Dispositivo[]>(`/v1/admin/drivers/${driverId}/devices`),
    enabled: activo,
    // «Visto hace…» envejecía con la ficha abierta (15/12/2026).
    refetchInterval: 60_000,
  });
}

const ICONO_DE_CAPACIDAD: Record<Capacidad, ReactNode> = {
  nequi: <Wallet />,
  daviplata: <Wallet />,
  llave: <KeyRound />,
  mascotas: <PawPrint />,
  licorera: <Wine />,
  cables: <BatteryCharging />,
};

/**
 * Medios de pago y servicios: uno por casilla, con su interruptor.
 *
 * 04/12/2026: ya no se guarda al tocarlo. Va con el «Editar» de la ficha,
 * como todo lo demás, y se guarda con «Guardar» en la lista completa.
 */
export function PagosYServicios({
  valor,
  original,
  editando,
  onCambiar,
}: {
  valor: readonly Capacidad[];
  original: readonly Capacidad[];
  editando: boolean;
  onCambiar: (capacidades: Capacidad[]) => void;
}) {
  const casillas = (lista: readonly Capacidad[]) => (
    <Caja>
      <div className="grid gap-px bg-line sm:grid-cols-3">
        {lista.map((c) => {
          const tiene = valor.includes(c);
          const cambiado = editando && tiene !== original.includes(c);
          return (
            <div key={c} className={cn('flex items-center gap-3 bg-surface px-4 py-3', cambiado && 'ring-[3px] ring-inset ring-accent-soft')}>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-sunk text-ink-secondary [&>svg]:size-4" aria-hidden="true">
                {ICONO_DE_CAPACIDAD[c]}
              </span>
              <span className="min-w-0 flex-1 text-base text-ink">{c === 'cables' ? 'Cables de inicio' : CAPACIDAD_LABEL[c]}</span>
              <Interruptor
                checked={tiene}
                disabled={!editando}
                onChange={() => onCambiar(tiene ? valor.filter((x) => x !== c) : [...valor, c])}
                aria-label={CAPACIDAD_LABEL[c]}
              />
            </div>
          );
        })}
      </div>
    </Caja>
  );

  return (
    <>
      <TituloDeBloque lado="El efectivo lo reciben todos">Medios de pago que recibe</TituloDeBloque>
      {casillas(MEDIOS_ELECTRONICOS)}
      <TituloDeBloque lado="Solo se le ofrecen a quien los presta">Servicios que presta</TituloDeBloque>
      {casillas(SERVICIOS)}
    </>
  );
}

/**
 * Cambiar los vehículos que puede manejar (18/11/2026). Solo abre turno o
 * cambia de carro dentro de estos; la API lo comprueba. Los del listado
 * maestro van marcados: si se quitan aquí, la próxima carga los vuelve a poner.
 */
export function EditorDeVehiculos({ driver, onCerrar, onGuardado }: { driver: Driver; onCerrar: () => void; onGuardado: () => void }) {
  const toast = useToast();
  const vehiculos = useVehiculos();
  /*
   * Los que tenía al abrir el editor, fijos (05/12/2026): la flota en vivo se
   * recarga cada 15 s y desde la ficha del vehículo también se asigna. Se
   * mandan con lo elegido para que solo cuente lo que se cambió aquí.
   */
  const [actuales] = useState<string[]>(() => (driver.moviles ?? []).map((m) => m.vehiculoId).filter((x): x is string => Boolean(x)));
  const [elegidos, setElegidos] = useState<string[]>(actuales);
  const refrescarTodo = useRefrescarDocumentos();
  const cambiado = elegidos.length !== actuales.length || elegidos.some((x) => !actuales.includes(x));
  const delListado = new Set((driver.moviles ?? []).filter((m) => m.origen === 'listado').map((m) => m.vehiculoId));
  const quitaDelListado = actuales.some((x) => delListado.has(x) && !elegidos.includes(x));

  const guardar = useMutation({
    mutationFn: () => api.post<{ placas: string[] }>(`/v1/admin/drivers/${driver.id}/vehicles`, { vehicleIds: elegidos, antes: actuales }),
    onSuccess: async (r) => {
      // Vehículos, la ficha de cada vehículo y Documentos también lo muestran.
      await refrescarTodo();
      onGuardado();
      onCerrar();
      toast.push({
        tone: 'positive',
        title: 'Vehículos guardados',
        description: r.placas.length ? `Puede manejar: ${r.placas.join(', ')}.` : 'No podrá abrir turno hasta que se le asigne uno.',
      });
    },
    onError: (e) => toast.push({ tone: 'critical', title: 'No se pudo guardar', description: e instanceof ApiError ? e.message : undefined }),
  });

  return (
    <div className="space-y-3 border-t border-line bg-surface p-4">
      <SelectorDeVehiculos value={elegidos} onChange={setElegidos} vehiculos={vehiculos.data ?? []} cargando={vehiculos.isLoading} />
      {quitaDelListado ? (
        <Banner tone="info">Está quitando un vehículo que viene del listado maestro: la próxima carga del listado se lo vuelve a asignar.</Banner>
      ) : null}
      {elegidos.length === 0 ? <Banner tone="warning">Sin ningún vehículo no podrá abrir turno.</Banner> : null}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="secondary" disabled={guardar.isPending} onClick={onCerrar}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" disabled={!cambiado} loading={guardar.isPending} onClick={() => guardar.mutate()}>
          Guardar
        </Button>
      </div>
    </div>
  );
}

/** El código de acceso y los celulares del conductor. */
export function AccesoDelConductor({ driver, rideCode }: { driver: Driver; rideCode?: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [pinNuevo, setPinNuevo] = useState<string | null>(null);
  const [confirmando, setConfirmando] = useState(false);
  const [cerrando, setCerrando] = useState<string | null>(null);
  const [verAnteriores, setVerAnteriores] = useState(false);
  const dispositivos = useDispositivos(driver.id, true);

  const reiniciarPin = useMutation({
    mutationFn: () => api.post<{ pin: string }>(`/v1/admin/drivers/${driver.id}/pin`),
    onSuccess: (r) => {
      setConfirmando(false);
      setPinNuevo(r.pin);
      // La ficha dice quién y cuándo lo generó, y sus celulares quedaron cerrados.
      void qc.invalidateQueries({ queryKey: ['dispositivos', driver.id] });
      void actions.refreshDrivers();
    },
    onError: () => toast.push({ tone: 'critical', title: 'No se pudo generar el código' }),
  });

  const revocar = useMutation({
    mutationFn: (deviceId: string) => api.post(`/v1/admin/drivers/devices/${deviceId}/revoke`),
    onSuccess: async () => {
      setCerrando(null);
      await qc.invalidateQueries({ queryKey: ['dispositivos', driver.id] });
      await actions.refreshDrivers();
      toast.push({ tone: 'positive', title: 'Sesión cerrada en ese celular', description: 'Deja de recibir ofertas y su acceso caduca.' });
    },
    onError: () => toast.push({ tone: 'critical', title: 'No se pudo cerrar la sesión' }),
  });

  const vivos = (dispositivos.data ?? []).filter((d) => !d.revokedAt);
  /*
   * Un conductor tiene un solo celular activo (17/11/2026): entrar en otro
   * cierra el anterior. Los cerrados se ven plegados, solo los últimos.
   */
  const anteriores = (dispositivos.data ?? [])
    .filter((d) => d.revokedAt)
    .sort((a, b) => (b.revokedAt ?? '').localeCompare(a.revokedAt ?? ''))
    .slice(0, 3);

  return (
    <>
      <Caja>
        <FilaDeFicha
          icono={<KeyRound />}
          titulo="Código de acceso"
          nota={
            driver.codigoDeAccesoEn ? (
              `Generado el ${formatDateTime(driver.codigoDeAccesoEn)}${driver.codigoDeAccesoPor ? ` por ${driver.codigoDeAccesoPor}` : ''} · entra con ${driver.tieneCedula ? 'su cédula' : 'su código de conductor (le falta la cédula)'}. No se puede consultar: si lo perdió, genere otro.`
            ) : (
              <span className="font-medium text-danger">Todavía tiene el PIN viejo de 4 dígitos, que ya no sirve: genérele su código.</span>
            )
          }
          accion={
            <Button size="sm" loading={reiniciarPin.isPending} onClick={() => setConfirmando(true)}>
              Generar nuevo…
            </Button>
          }
        />

        {dispositivos.isLoading ? (
          <FilaDeFicha icono={<Smartphone />} titulo="Celular" nota="Cargando…" />
        ) : vivos.length === 0 ? (
          <FilaDeFicha icono={<Smartphone />} titulo="Sin celular activo" nota="Lo registra al entrar a la aplicación." />
        ) : (
          vivos.map((d) => (
            <FilaDeFicha
              key={d.id}
              icono={<Smartphone />}
              // El `label` es el user-agent: largo e ilegible entero.
              titulo={<span className="block truncate">{d.label.slice(0, 48)}</span>}
              nota={`${d.lastSeenAt ? `Visto ${formatRelative(d.lastSeenAt)}` : 'Sin actividad'} · ${d.recibeAvisos ? 'recibe avisos' : 'sin avisos'}`}
              accion={
                <Button size="sm" loading={revocar.isPending} onClick={() => setCerrando(d.id)}>
                  Cerrar sesión
                </Button>
              }
            />
          ))
        )}

        {anteriores.length > 0 ? (
          <FilaDeFicha
            icono={<History />}
            titulo={`${anteriores.length === 1 ? '1 celular anterior' : `${anteriores.length} celulares anteriores`}`}
            nota="Sirven para ver cuándo cambió de teléfono."
            accion={
              <Button size="sm" variant="ghost" onClick={() => setVerAnteriores((v) => !v)}>
                {verAnteriores ? 'Ocultar' : 'Ver'}
              </Button>
            }
          >
            {verAnteriores ? (
              <ul className="space-y-1">
                {anteriores.map((d) => (
                  <li key={d.id} className="flex items-center gap-2 text-caption text-ink-muted">
                    <span className="min-w-0 flex-1 truncate">{d.label.slice(0, 48)}</span>
                    <span className="shrink-0">cerrado {formatRelative(d.revokedAt!)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </FilaDeFicha>
        ) : null}
      </Caja>

      {/* Pregunta antes (03/12/2026): un clic le cerraba la sesión aunque llevara pasajero. */}
      <Modal
        open={confirmando}
        // Generando no se cierra: el código nuevo se muestra una sola vez.
        onClose={() => {
          if (!reiniciarPin.isPending) setConfirmando(false);
        }}
        title={`¿Generar un código nuevo para ${driver.name} (${driver.code})?`}
        footer={
          <>
            <Button variant="secondary" disabled={reiniciarPin.isPending} onClick={() => setConfirmando(false)}>
              No, volver
            </Button>
            <Button
              variant="primary"
              icon={<KeyRound className="size-4" />}
              loading={reiniciarPin.isPending}
              onClick={() => reiniciarPin.mutate()}
            >
              Generar código nuevo
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-base text-ink-secondary">
          <p>El código de ahora deja de servir y se le cierra la sesión en el celular.</p>
          {rideCode ? (
            <Banner tone="critical" icon={<Ban className="size-4" />}>
              Va en la carrera {rideCode}. Si sigue, la aplicación se le cierra en plena carrera.
            </Banner>
          ) : null}
        </div>
      </Modal>

      {/*
        En su ventana (15/12/2026): iba dentro de esta pestaña y al tocar otra
        desaparecía sin haberlo copiado, con el código anterior ya anulado.
      */}
      <Modal open={pinNuevo !== null} onClose={() => undefined} soloConBotones title="Código de acceso nuevo">
        {pinNuevo ? <PinUnaVez code={driver.code} pin={pinNuevo} onCerrar={() => setPinNuevo(null)} /> : null}
      </Modal>

      <Modal
        open={cerrando !== null}
        onClose={() => {
          if (!revocar.isPending) setCerrando(null);
        }}
        title={`¿Cerrar la sesión de ${driver.name} en su celular?`}
        footer={
          <>
            <Button variant="secondary" disabled={revocar.isPending} onClick={() => setCerrando(null)}>
              No, volver
            </Button>
            <Button variant="primary" loading={revocar.isPending} onClick={() => cerrando && revocar.mutate(cerrando)}>
              Cerrar sesión
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-base text-ink-secondary">
          <p>Deja de recibir ofertas hasta que vuelva a entrar con su código de acceso.</p>
          {rideCode ? (
            <Banner tone="critical" icon={<Ban className="size-4" />}>
              Va en la carrera {rideCode}. Si sigue, la aplicación se le cierra en plena carrera.
            </Banner>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

/**
 * Recibir carreras, suspensión y cuenta de prueba. `gestionar` es todo menos
 * suspender, y `suspender` es solo eso.
 */
export function EstadoDelConductor({ driver, gestionar, suspender }: { driver: Driver; gestionar: boolean; suspender: boolean }) {
  const toast = useToast();
  const refrescarTodo = useRefrescarDocumentos();
  const cambiarActivo = useMutation({
    mutationFn: (activo: boolean) => api.patch(`/v1/admin/drivers/${driver.id}`, { active: activo }),
    onSuccess: async (_r, activo) => {
      await refrescarTodo();
      toast.push({
        tone: activo ? 'positive' : 'warning',
        title: activo ? 'Puede recibir carreras' : 'Ya no recibe carreras',
        description: activo ? undefined : 'No recibirá ofertas nuevas hasta que lo vuelva a prender. Una carrera en curso no se interrumpe.',
      });
    },
    onError: () => toast.push({ tone: 'critical', title: 'No se pudo cambiar el estado' }),
  });

  const cambiarPrueba = useMutation({
    mutationFn: (esPrueba: boolean) => api.patch(`/v1/admin/drivers/${driver.id}`, { esPrueba }),
    onSuccess: async (_r, esPrueba) => {
      await refrescarTodo();
      toast.push({
        tone: 'info',
        title: esPrueba ? 'Marcado como cuenta de prueba' : 'Ya no es cuenta de prueba',
        description: esPrueba ? 'Despacha igual que siempre, pero Reportes puede dejar fuera sus carreras.' : 'Sus carreras vuelven a contar en Reportes.',
      });
    },
    onError: () => toast.push({ tone: 'critical', title: 'No se pudo cambiar la marca de prueba' }),
  });

  return (
    <Caja>
      {gestionar ? (
        <FilaDeFicha
          icono={<CarFront />}
          titulo="Puede recibir carreras"
          nota={
            driver.active
              ? 'Apagarlo lo deja sin ofertas, sin fecha, hasta que la oficina lo vuelva a prender. La carrera en curso sigue.'
              : 'Está apagado: no recibe carreras hasta que lo prenda.'
          }
          accion={
            <Interruptor
              checked={driver.active}
              disabled={cambiarActivo.isPending}
              onChange={() => cambiarActivo.mutate(!driver.active)}
              aria-label="Puede recibir carreras"
            />
          }
        />
      ) : null}
      {suspender ? <Suspension driver={driver} /> : null}
      {gestionar ? (
        <FilaDeFicha
          icono={<FlaskConical />}
          titulo="Cuenta de prueba"
          nota={driver.esPrueba ? 'Sus carreras no cuentan en Reportes con «No incluir pruebas».' : 'Márquela si el equipo la usa para probar la aplicación.'}
          accion={
            <Interruptor
              checked={Boolean(driver.esPrueba)}
              disabled={cambiarPrueba.isPending}
              onChange={() => cambiarPrueba.mutate(!driver.esPrueba)}
              aria-label="Cuenta de prueba"
            />
          }
        />
      ) : null}
    </Caja>
  );
}

/**
 * Eliminar al conductor: lo último de la ficha, aparte, porque no se puede
 * deshacer (18/11/2026).
 *
 * Dos pasos: el botón solo abre la ventana, y ahí hay que escribir el motivo
 * y el código del conductor. El código escrito a mano es lo que evita
 * eliminar a otro por un clic equivocado; la API lo vuelve a comprobar.
 *
 * `comoBoton` (06/12/2026): el botón «Eliminar» en la cabecera de la ficha,
 * junto a «Editar». La oficina no lo encontraba al final de «Acceso y estado».
 */
export function EliminarConductor({ driver, rideCode, comoBoton = false }: { driver: Driver; rideCode?: string; comoBoton?: boolean }) {
  const toast = useToast();
  const navigate = useNavigate();
  const refrescarTodo = useRefrescarDocumentos();
  const [abierta, setAbierta] = useState(false);
  const [motivo, setMotivo] = useState('');
  const [confirmacion, setConfirmacion] = useState('');
  const [error, setError] = useState<string | null>(null);

  const listo = motivo.trim().length >= 5 && confirmacion.trim() === driver.code && !rideCode;

  const cerrar = () => {
    setAbierta(false);
    setMotivo('');
    setConfirmacion('');
    setError(null);
  };

  const eliminar = useMutation({
    mutationFn: () =>
      api.post<{ code: string; modo: 'borrado' | 'baja' }>(`/v1/admin/drivers/${driver.id}/eliminar`, {
        motivo: motivo.trim(),
        confirmacion: confirmacion.trim(),
      }),
    onSuccess: async (r) => {
      cerrar();
      // Primero fuera de la ficha, como en los vehículos (15/12/2026): al refrescar ya no existe.
      navigate('/conductores');
      await refrescarTodo();
      toast.push({
        tone: 'positive',
        title: `Conductor ${r.code} eliminado`,
        description:
          r.modo === 'baja'
            ? 'Sus carreras pasadas se conservan con su nombre; sus datos personales se borraron.'
            : 'No tenía carreras ni turnos: se borró por completo.',
      });
    },
    onError: (e) => setError((e instanceof ApiError && e.message) || 'No se pudo eliminar. Intente de nuevo.'),
  });

  return (
    <>
      {comoBoton ? (
        <Button variant="danger-solid" icon={<Trash2 className="size-4" />} onClick={() => setAbierta(true)}>
          Eliminar
        </Button>
      ) : (
        <Caja peligro>
          <FilaDeFicha
            peligro
            icono={<Trash2 />}
            titulo="Eliminar conductor"
            nota="Definitivo: sale de Conductores, pierde el acceso y se borran sus datos personales. Pide motivo y escribir su código."
            accion={
              <Button size="sm" variant="danger-solid" icon={<Trash2 className="size-4" />} onClick={() => setAbierta(true)}>
                Eliminar…
              </Button>
            }
          />
        </Caja>
      )}

      <Modal
        open={abierta}
        onClose={() => {
          if (!eliminar.isPending) cerrar();
        }}
        title={`¿Eliminar a ${driver.name}?`}
        subtitle={`Código ${driver.code}`}
        footer={
          <>
            <Button variant="secondary" disabled={eliminar.isPending} onClick={cerrar}>
              No, volver
            </Button>
            <Button
              variant="danger-solid"
              icon={<Trash2 className="size-4" />}
              disabled={!listo}
              loading={eliminar.isPending}
              onClick={() => {
                setError(null);
                eliminar.mutate();
              }}
            >
              Sí, eliminar conductor
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {rideCode ? (
            <Banner tone="warning" icon={<Ban className="size-4" />}>
              Tiene la carrera {rideCode} en curso. Espere a que termine o cancélela antes de eliminarlo.
            </Banner>
          ) : null}

          <div className="space-y-1.5 text-base text-ink-secondary">
            <p>Al eliminarlo:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>Desaparece de Conductores y deja de recibir carreras.</li>
              <li>Se cierran sus celulares y su sesión, y ya no puede entrar a la aplicación.</li>
              <li>Se borran su cédula, teléfono, licencia y código de acceso.</li>
              <li>
                Sus carreras pasadas se conservan con su nombre y código, y el código {driver.code} no se le vuelve a
                asignar a nadie.
              </li>
            </ul>
            <p className="text-ink">Queda registrado en la auditoría quién lo eliminó, cuándo y por qué.</p>
          </div>

          <Field label="Motivo" htmlFor="motivo-eliminar" required hint="Queda en la auditoría.">
            <Textarea
              id="motivo-eliminar"
              rows={3}
              maxLength={300}
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="Por ejemplo: se retiró de la empresa"
            />
          </Field>

          <Field label={`Para confirmar, escriba su código: ${driver.code}`} htmlFor="confirmar-eliminar" required>
            <Input
              id="confirmar-eliminar"
              inputMode="numeric"
              autoComplete="off"
              value={confirmacion}
              onChange={(e) => setConfirmacion(e.target.value)}
              className="font-mono"
            />
          </Field>

          {error ? (
            <Banner tone="critical" icon={<Ban className="size-4" />}>
              {error}
            </Banner>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

