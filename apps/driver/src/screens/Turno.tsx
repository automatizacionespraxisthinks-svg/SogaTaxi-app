import { AvisosDeDocumentos, type AvisoDeDocumentos, type ExcepcionDeDocumentos } from '../components/AvisosDeDocumentos';
import { motion } from 'motion/react';
import { BellOff, BellRing, LogOut, MapPin, MapPinOff, Play, Radar, X } from 'lucide-react';
import { formatDuration, type TurnoDelConductor } from '@tax/shared';
import { BloqueDeTurno, CorregirDireccion, Encima, OtrosBarrios, cambiarTurno, useTurnosAlDia } from '../components/Turnos';
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Button, Field, Input, StatusPill, cn, transition } from '@tax/ui';
import { ActionBar, DataRow, Screen } from '../components/Chrome';
import type { SessionState } from '../state/session';
import type { PushState } from '../api/push';
import type { EstadoDeUbicacion } from '../api/position';
import { esIOS, instalada } from '../api/instalacion';
import { Instalar } from '../components/Instalar';
import { CambiosDelCelular, Hoja } from '../components/CambiosDelCelular';
import { PlacasPermitidas } from '../components/PlacasPermitidas';
import { PrepararTelefono, usePermisoDeUbicacion } from '../components/PrepararTelefono';

// El mapa trae MapLibre (1 MB): se carga solo al abrirlo.
// Si no carga (sin señal, o una versión nueva ya borró la vieja), sale un
// aviso con «Recargar» en vez de tumbar toda la app (13/12/2026).
const TaxisEnElMapa = lazy(() =>
  import('../components/TaxisEnElMapa')
    .then((m) => ({ default: m.TaxisEnElMapa }))
    .catch(() => ({ default: MapaNoDisponible })),
);

function MapaNoDisponible({ onVolver }: { onVolver: () => void }) {
  return (
    <Encima titulo="Taxis conectados" onVolver={onVolver}>
      <div className="flex flex-col gap-4 p-5 text-center">
        <p className="text-lg text-ink">No se pudo abrir el mapa. Revisa la señal y recarga.</p>
        <Button variant="outline" size="touch" onClick={() => window.location.reload()}>
          Recargar
        </Button>
      </div>
    </Encima>
  );
}

/**
 * Tres estados de espera en una sola pantalla: fuera de turno, disponible y en
 * pausa. Lo único que cambia es el bloque central y los botones; así el
 * conductor no aprende tres pantallas distintas.
 */
export function Turno({
  documentos = [],
  excepciones = [],
  session,
  push,
  ubicacion = 'ok',
  onReintentarUbicacion,
  onEnablePush,
  onStartShift,
  onEndShift,
  onPause,
  onBusy,
  onResume,
  conductor,
  placaDelTurno,
  suspendidoHasta = null,
  turnos = null,
  onTurnos,
  onSwitchVehicle,
  onChangeDriver,
}: {
  /** Licencia, SOAT o técnico-mecánica vencidos o por vencer. */
  documentos?: AvisoDeDocumentos[];
  /** La oficina lo dejó trabajar con algo vencido. */
  excepciones?: ExcepcionDeDocumentos[];
  session: SessionState;
  /** Quién tiene la sesión en este celular: con un celular compartido, importa. */
  conductor?: { code: string; name: string };
  /** La placa del turno abierto, según la API. */
  placaDelTurno?: string;
  /**
   * Sanción automática en curso (03/12/2026): la pausa no se puede quitar y,
   * al cumplirse, vuelve a recibir carreras solo.
   */
  suspendidoHasta?: number | null;
  /** Los turnos por barrio (etapa 3). Nulo o apagados: la pantalla de siempre. */
  turnos?: TurnoDelConductor | null;
  onTurnos?: (turnos: TurnoDelConductor) => void;
  /** Devuelven el error para mostrarlo, o `null` si salió bien. */
  onSwitchVehicle: (plate: string) => Promise<string | null>;
  onChangeDriver: () => Promise<string | null>;
  /** Si el teléfono avisará con la aplicación cerrada (ADR-07). */
  push: PushState;
  onEnablePush: () => void;
  /** Si el teléfono entrega la ubicación: sin ella no llegan carreras. */
  ubicacion?: EstadoDeUbicacion;
  onReintentarUbicacion?: () => void;
  /** La relación conductor–vehículo es por turno, no fija (§6). */
  onStartShift: (plate: string) => void;
  onEndShift: () => void;
  onPause: () => void;
  /** «Ocupado»: lleva un pasajero por su cuenta. */
  onBusy: () => void;
  onResume: () => void;
}) {
  // Se recuerda la última placa: casi siempre es el mismo carro, pero puede
  // cambiar, y escribirla cada mañana con guantes sería absurdo.
  const [plate, setPlate] = useState(() => {
    try {
      return window.localStorage.getItem('tax.driver.plate') ?? '';
    } catch {
      return '';
    }
  });

  const start = () => {
    const normalized = plate.trim().toUpperCase();
    try {
      window.localStorage.setItem('tax.driver.plate', normalized);
    } catch {
      // Sin almacenamiento se escribe cada vez; no impide trabajar.
    }
    onStartShift(normalized);
  };
  const available = session.phase === 'available';
  const paused = session.phase === 'paused';
  const suspendido = paused && suspendidoHasta !== null;
  const horaDeVuelta = suspendidoHasta
    ? new Date(suspendidoHasta).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' })
    : '';
  const ocupado = session.phase === 'busy';
  const onShift = available || paused || ocupado;
  // Con turno abierto manda la placa del turno; sin él, la que se va a usar.
  const placaVisible = onShift ? (placaDelTurno ?? plate) : plate;
  /*
   * Con un documento vencido que bloquea, el servidor no deja abrir turno.
   * Fuera de turno llegan los avisos de todos sus carros, pero el servidor
   * solo mira el que elige: lo bloquean su licencia o un papel de ESE carro.
   */
  const placaElegida = plate.trim().toUpperCase();
  const bloqueado = documentos.some((d) => d.bloquea && (!d.placa || d.placa.toUpperCase() === placaElegida));

  // El reloj del turno avanza solo (17/11/2026): antes se calculaba al
  // pintar y se quedaba congelado en lo que marcaba al abrir la pantalla.
  const [ahora, setAhora] = useState(() => Date.now());
  useEffect(() => {
    if (!session.shiftStartedAt) return;
    const id = window.setInterval(() => setAhora(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [session.shiftStartedAt]);
  // Al marcarse ocupado el reloj arranca en 0, no en la última vuelta.
  useEffect(() => setAhora(Date.now()), [session.phase]);
  const shiftSeconds = session.shiftStartedAt ? Math.max(0, Math.floor((ahora - session.shiftStartedAt) / 1000)) : 0;

  /*
   * Los avisos de ubicación (02/12/2026). La «x» quita el aviso, no el
   * problema: cerrado el rojo, el título sigue diciendo «Sin ubicación» y no
   * «Esperando carrera», que sería mentirle. Vuelven a salir si el problema
   * se arregla y regresa.
   */
  const [avisoCerrado, setAvisoCerrado] = useState<EstadoDeUbicacion | null>(null);
  useEffect(() => {
    if (ubicacion === 'ok') setAvisoCerrado(null);
  }, [ubicacion]);
  // Fuera de turno: lo que falta permitir, y sin ubicación no se abre turno.
  const permisoDeUbicacion = usePermisoDeUbicacion();
  const faltaUbicacion =
    !onShift && (permisoDeUbicacion.permiso === 'por-pedir' || permisoDeUbicacion.permiso === 'negado');
  const sinPermiso = available && ubicacion === 'negada';
  // En pausa no avisa, como en Android (03/12/2026): no espera carreras.
  const sinSenal = available && ubicacion === 'sin_senal';
  const avisoALaVista = avisoCerrado !== ubicacion;

  /*
   * Los turnos por barrio (etapa 3, 11/12/2026). Con la empresa trabajando
   * por turnos, el bloque central dice dónde está y su puesto, y abajo salen
   * «Enturnarme», «Ver otros barrios» y «Salir de la cola».
   */
  const porTurnos = turnos?.activos === true && available && !sinPermiso ? turnos : null;
  const [encima, setEncima] = useState<'barrios' | 'corregir' | 'mapa' | null>(null);
  const [cambiandoTurno, setCambiandoTurno] = useState(false);
  const [errorDeTurno, setErrorDeTurno] = useState<string>();
  const alLlegarTurnos = useCallback((t: TurnoDelConductor) => onTurnos?.(t), [onTurnos]);
  useTurnosAlDia(porTurnos !== null, porTurnos?.ubicado === false, alLlegarTurnos);
  // Enturnado pierde el puesto: se pregunta, por si tocó «Ocupado» sin querer.
  const [preguntarOcupado, setPreguntarOcupado] = useState(false);
  const miCola = porTurnos?.turno ?? null;
  useEffect(() => {
    if (!miCola) setPreguntarOcupado(false);
  }, [miCola]);
  const cambiarDeCola = (accion: 'entrar' | 'salir') => {
    setCambiandoTurno(true);
    setErrorDeTurno(undefined);
    void cambiarTurno(accion)
      .then((resultado) => {
        if (typeof resultado === 'string') setErrorDeTurno(resultado);
        else onTurnos?.(resultado);
      })
      .finally(() => setCambiandoTurno(false));
  };

  const cambios = (
    <CambiosDelCelular
      enTurno={onShift}
      placaActual={placaVisible || undefined}
      conductor={conductor}
      onCambiarCarro={onSwitchVehicle}
      onCambiarConductor={onChangeDriver}
    />
  );

  return (
    <>
      <Screen>
        <div className={cn('flex flex-col items-center justify-center gap-5 text-center', onShift ? 'flex-1 py-4' : 'py-10')}>
          <AvisosDeDocumentos avisos={documentos} excepciones={excepciones} placa={onShift ? placaVisible || undefined : undefined} />
          {sinSenal && avisoALaVista ? <AvisoSinSenal onCerrar={() => setAvisoCerrado('sin_senal')} /> : null}
          {/* Mientras está disponible, el halo late: la app está escuchando.
              Es blanco al 20 %, que con el desvanecido del latido queda en
              torno al 10 % sobre el amarillo. */}
          {porTurnos ? <BloqueDeTurno turnos={porTurnos} /> : null}
          {ocupado ? (
            <div className="flex w-full flex-col items-center gap-1.5 text-white">
              <p className="text-[2.5rem] font-bold leading-tight">Ocupado</p>
              <p className="text-lg">Llevas un pasajero por tu cuenta</p>
              <p className="tnum text-[3.25rem] font-bold leading-tight">{rato(session.busySince ?? ahora, ahora)}</p>
              <p className="text-lg">No te llegan carreras hasta que quedes libre.</p>
            </div>
          ) : null}
          <div className={cn('relative flex size-28 items-center justify-center', (porTurnos || ocupado) && 'hidden')}>
            {available && !sinPermiso ? (
              <>
                <span
                  className="absolute size-16 rounded-full bg-on-accent/20 opacity-20"
                  style={{ animation: 'tax-beacon 2.4s var(--ease-soft) infinite' }}
                />
                <span
                  className="absolute size-16 rounded-full bg-on-accent/20 opacity-20"
                  style={{ animation: 'tax-beacon 2.4s var(--ease-soft) infinite 1.2s' }}
                />
              </>
            ) : null}
            <div className={radar(sinPermiso ? 'sin-ubicacion' : available ? 'available' : paused ? 'paused' : 'off')}>
              {sinPermiso ? <MapPinOff className="size-8" /> : <Radar className="size-8" />}
            </div>
          </div>

          <div className={cn((porTurnos || ocupado) && 'hidden')}>
            <motion.h1
              key={sinPermiso ? 'sin-ubicacion' : session.phase}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={transition.enter}
              className={cn(
                'text-display font-semibold tracking-[-0.02em]',
                onShift ? 'text-on-brand' : 'text-ink',
              )}
            >
              {sinPermiso
                ? avisoALaVista
                  ? 'No estás recibiendo carreras'
                  : 'Sin ubicación'
                : available
                  ? 'Esperando carrera'
                  : suspendido
                    ? `Suspendido hasta las ${horaDeVuelta}`
                    : paused
                      ? 'En pausa'
                      : 'Fuera de turno'}
            </motion.h1>
            <p className={cn('mt-2 text-lg', onShift ? 'text-on-brand-muted' : 'text-ink-secondary')}>
              {sinPermiso
                ? 'El teléfono no nos deja ver dónde estás, y sin eso no te podemos ofrecer carreras.'
                : available
                ? 'Te avisamos con sonido y vibración cuando llegue una oferta.'
                : suspendido
                  ? `A las ${horaDeVuelta} vuelves a recibir carreras solo, sin tocar nada.${turnos?.activos ? ' Para enturnarte, quedarás de último.' : ''}`
                  : paused
                  ? 'No recibirás ofertas hasta que vuelvas a estar disponible.'
                  : 'Abre el turno para empezar a recibir carreras.'}
            </p>
          </div>

          {sinPermiso && avisoALaVista ? (
            <AvisoSinPermiso
              onReintentar={() => onReintentarUbicacion?.()}
              onCerrar={() => setAvisoCerrado('negada')}
            />
          ) : null}
          {sinPermiso && !avisoALaVista ? (
            <button
              type="button"
              className="rounded-lg border-[1.5px] border-current px-4 py-2 text-base font-semibold text-on-brand"
              onClick={() => setAvisoCerrado(null)}
            >
              Ver cómo activarla
            </button>
          ) : null}

          {onShift && !ocupado ? (
            <StatusPill tone={available ? 'available' : 'paused'} size="md" live={available && !sinPermiso} inverse>
              Turno abierto · {formatDuration(shiftSeconds)}
            </StatusPill>
          ) : null}
        </div>

        {!onShift ? (
          <PrepararTelefono
            ubicacion={permisoDeUbicacion.permiso}
            onPedirUbicacion={permisoDeUbicacion.pedir}
            pidiendoUbicacion={permisoDeUbicacion.pidiendo}
            push={push}
            onEnablePush={onEnablePush}
          />
        ) : null}

        {!onShift ? (
          <div className="space-y-3">
            <PlacasPermitidas elegida={plate} onElegir={setPlate} />
            <Field label="Placa del vehículo de hoy" htmlFor="plate" required>
              <Input
                id="plate"
                autoCapitalize="characters"
                value={plate}
                onChange={(event) => setPlate(event.target.value.toUpperCase())}
                placeholder="UBP472"
                className="h-14 font-mono text-xl tracking-[0.08em]"
              />
            </Field>
          </div>
        ) : null}

        <div className="rounded-lg border border-transparent bg-surface px-4 shadow-sm">
          {conductor ? (
            <DataRow label="Conductor" value={`${conductor.name} · ${conductor.code}`} />
          ) : null}
          <DataRow
            label="Carreras de hoy"
            value={<span className="text-brand-ink">{session.ridesToday}</span>}
          />
          {placaVisible ? (
            <DataRow
              label="Vehículo"
              value={
                // Como la placa de verdad: amarilla con borde negro. El
                // interlineado ajustado deja la fila con la misma altura.
                <span className="rounded-sm border border-ink bg-plate px-1.5 leading-tight text-ink">
                  {placaVisible}
                </span>
              }
            />
          ) : null}
        </div>

        {/* Fuera de turno, la instalación va en «Prepara el teléfono». */}
        {onShift && !ocupado ? <Instalar compacto /> : null}

        {onShift && !ocupado ? <AvisoPush estado={push} onActivar={onEnablePush} /> : null}

        {onShift ? (
          <div className="space-y-2.5 rounded-lg bg-surface p-4 shadow-sm">
            <p className="text-micro font-semibold uppercase tracking-[0.07em] text-ink-muted">Más opciones</p>
            {turnos ? (
              <Button variant="outline" size="touch" icon={<MapPin className="size-5" />} onClick={() => setEncima('corregir')}>
                Corregir una dirección
              </Button>
            ) : null}
            {cambios}
            <Button variant="ghost-danger" size="lg" className="w-full" icon={<LogOut className="size-4" />} onClick={onEndShift}>
              Cerrar turno
            </Button>
          </div>
        ) : null}

        {!onShift ? (
          <p className="text-caption text-ink-muted">
            El GPS solo se registra con el turno abierto. Al cerrarlo deja de enviarse tu posición.
          </p>
        ) : null}
      </Screen>

      <ActionBar>
        {!onShift ? (
          <Button
            variant="success-solid"
            size="touch"
            className="h-[4.5rem] text-2xl font-bold"
            icon={<Play className="size-6" />}
            disabled={plate.trim().length < 5 || bloqueado || faltaUbicacion}
            onClick={start}
          >
            Iniciar turno
          </Button>
        ) : null}
        {!onShift && faltaUbicacion ? (
          <p className="text-center text-base font-semibold text-danger">Primero permite la ubicación (arriba).</p>
        ) : null}

        {porTurnos && errorDeTurno ? (
          <p className="text-center text-base font-semibold text-danger">{errorDeTurno}</p>
        ) : null}
        {/*
          * Los botones de espera (15/12/2026): primero los de mirar, luego la
          * cola y al final «Ocupado» y «Pausa», al alcance del pulgar.
          */}
        {onShift && !ocupado ? (
          <div className={cn('grid gap-2.5', porTurnos && 'grid-cols-2')}>
            {porTurnos ? (
              <Button variant="outline" size="touch" className={MEDIO} onClick={() => setEncima('barrios')}>
                Ver otros barrios
              </Button>
            ) : null}
            <Button variant="outline" size="touch" className={MEDIO} onClick={() => setEncima('mapa')}>
              Taxis en el mapa
            </Button>
          </div>
        ) : null}
        {porTurnos && !porTurnos.turno && porTurnos.aqui ? (
          <Button variant="primary" size="touch" disabled={cambiandoTurno} onClick={() => cambiarDeCola('entrar')}>
            Enturnarme en {porTurnos.aqui.nombre}
          </Button>
        ) : null}
        {porTurnos?.turno ? (
          <Button variant="outline" size="touch" className={MEDIO} disabled={cambiandoTurno} onClick={() => cambiarDeCola('salir')}>
            Salir de la cola
          </Button>
        ) : null}
        {available ? (
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              className="min-h-16 rounded-lg bg-estado-en-curso px-2 text-xl font-bold text-white active:opacity-90"
              onClick={() => (miCola ? setPreguntarOcupado(true) : onBusy())}
            >
              Ocupado
            </button>
            <Button variant="outline" size="touch" className="px-2 text-lg font-bold" onClick={onPause}>
              Pausa
            </Button>
          </div>
        ) : null}

        {ocupado || (paused && !suspendido) ? (
          <Button variant="success-solid" size="touch" className="h-[4.5rem] text-xl font-bold" icon={<Play className="size-6" />} onClick={onResume}>
            {ocupado ? 'Ya estoy libre' : 'Volver a estar disponible'}
          </Button>
        ) : null}

        {!onShift ? cambios : null}
      </ActionBar>
      <Hoja abierta={preguntarOcupado && miCola !== null} onCerrar={() => setPreguntarOcupado(false)} titulo="Ocupado">
        <h2 className="text-2xl font-bold text-ink">¿Llevas un pasajero?</h2>
        <p className="mt-2 text-lg leading-snug text-ink-secondary">
          Sales de la cola de {miCola?.cola}. Cuando quedes libre, te enturnas otra vez de último.
        </p>
        <div className="mt-5 space-y-2.5">
          <Button
            variant="primary"
            size="touch"
            className="text-xl font-bold"
            onClick={() => {
              setPreguntarOcupado(false);
              onBusy();
            }}
          >
            Sí, estoy ocupado
          </Button>
          <Button variant="outline" size="touch" onClick={() => setPreguntarOcupado(false)}>
            No, sigo en la cola
          </Button>
        </div>
      </Hoja>
      {encima === 'barrios' && turnos ? <OtrosBarrios turnos={turnos} onVolver={() => setEncima(null)} /> : null}
      {encima === 'corregir' ? <CorregirDireccion onVolver={() => setEncima(null)} /> : null}
      {encima === 'mapa' ? (
        <Suspense fallback={null}>
          <TaxisEnElMapa onVolver={() => setEncima(null)} />
        </Suspense>
      ) : null}
    </>
  );
}

/** Los botones que van de a dos por fila: la letra cabe en un celular angosto. */
const MEDIO = 'min-h-14 h-auto px-2 py-2 !text-[1.0625rem] font-bold leading-tight';

/** «12 min», «1 h 5 min»: lo que lleva ocupado. */
function rato(desde: number, ahora: number): string {
  const minutos = Math.max(0, Math.floor((ahora - desde) / 60_000));
  return minutos < 60 ? `${minutos} min` : `${Math.floor(minutos / 60)} h ${minutos % 60} min`;
}

/**
 * El círculo del radar. Disponible: verde lleno con borde blanco de 5 px e
 * ícono blanco. En pausa: gris con el ícono blanco. Fuera de turno, sobre el
 * fondo claro, el gris suave de siempre.
 */
function radar(estado: 'available' | 'paused' | 'off' | 'sin-ubicacion') {
  const base = 'relative flex size-16 items-center justify-center rounded-full';
  // Rojo solo para alertas: aquí, que no le van a llegar carreras.
  if (estado === 'sin-ubicacion') return `${base} border-[5px] border-on-accent bg-danger-fill text-on-accent`;
  if (estado === 'available') return `${base} border-[5px] border-on-accent bg-estado-disponible text-on-accent`;
  if (estado === 'paused') return `${base} border-[5px] border-on-accent bg-estado-pausa text-on-accent`;
  return `tone-neutral ${base} border border-[var(--tone-line)] bg-[var(--tone-bg)] text-[var(--tone-ink)]`;
}

/** La «x» de un aviso: grande para el dedo, discreta para el ojo. */
function Cerrar({ onCerrar }: { onCerrar: () => void }) {
  return (
    <button
      type="button"
      aria-label="Quitar este aviso"
      className="-mr-2 -mt-1 flex size-10 shrink-0 items-center justify-center rounded-full text-[var(--tone-ink)]"
      onClick={onCerrar}
    >
      <X className="size-5" />
    </button>
  );
}

/**
 * Los pasos dependen del teléfono: en iPhone el permiso está en Ajustes; en
 * Android, en los permisos del sitio. No hay forma de volver a preguntarlo
 * desde la página una vez negado.
 */
function pasosParaActivar(): string[] {
  if (esIOS()) {
    return [
      'Abre Ajustes del iPhone y entra a «Privacidad y seguridad» › «Localización».',
      'Revisa que «Localización» esté encendida.',
      instalada()
        ? 'En la lista busca «Conductor» (de SOGATAXI) (o «Sitios web de Safari») y elige «Al usar la app».'
        : 'En la lista busca «Sitios web de Safari» y elige «Al usar la app».',
      'Vuelve aquí y toca «Ya la activé».',
    ];
  }
  return [
    'Revisa que la ubicación del teléfono esté encendida.',
    instalada()
      ? 'Mantén presionado el ícono «Conductor» de SOGATAXI › «Información de la app» › «Permisos» › «Ubicación» › «Permitir».'
      : 'Toca el candado junto a la dirección de la página › «Permisos» › «Ubicación» › «Permitir».',
    'Vuelve aquí y toca «Ya la activé».',
  ];
}

/** Rojo: el teléfono negó la ubicación y no llegan carreras. */
function AvisoSinPermiso({ onReintentar, onCerrar }: { onReintentar: () => void; onCerrar: () => void }) {
  return (
    <div className="tone-critical w-full rounded-lg border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-3 text-left">
      <div className="flex items-start gap-2">
        <p className="flex-1 text-lg font-semibold text-[var(--tone-ink)]">Activa la ubicación</p>
        <Cerrar onCerrar={onCerrar} />
      </div>
      <ol className="mt-1 list-decimal space-y-1.5 pl-5 text-base text-ink">
        {pasosParaActivar().map((paso) => (
          <li key={paso}>{paso}</li>
        ))}
      </ol>
      <Button size="lg" className="mt-3 w-full" onClick={onReintentar}>
        Ya la activé
      </Button>
    </div>
  );
}

/** Amarillo: hay permiso pero no llega ninguna lectura. Se quita solo. */
function AvisoSinSenal({ onCerrar }: { onCerrar: () => void }) {
  return (
    <div className="tone-warning flex w-full items-start gap-2 rounded-lg border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-3 text-left">
      <MapPinOff className="mt-1 size-5 shrink-0 text-[var(--tone-ink)]" />
      <div className="flex-1">
        <p className="text-lg font-semibold text-[var(--tone-ink)]">No llega tu ubicación</p>
        <p className="text-base text-ink">
          Revisa que el GPS esté encendido y que tengas señal. Si sigue así 20 minutos, el turno se cierra solo.
        </p>
      </div>
      <Cerrar onCerrar={onCerrar} />
    </div>
  );
}

/**
 * Estado de los avisos.
 *
 * Es importante que el conductor sepa la verdad: creer que el teléfono va a
 * sonar cuando no va a sonar significa perder carreras sin entender por qué.
 * Por eso cada caso dice qué pasa y qué hacer, en vez de un icono tachado.
 */
function AvisoPush({ estado, onActivar }: { estado: PushState; onActivar: () => void }) {
  if (estado === 'no-soportado') return null;

  // Solo se muestra con el turno abierto, sobre el amarillo de marca.
  if (estado === 'activo') {
    return (
      <p className="flex items-center justify-center gap-1.5 text-caption text-on-brand-muted">
        <BellRing className="size-3.5" />
        Te avisamos aunque cierres la aplicación.
      </p>
    );
  }

  // Hay permiso y la suscripción va en camino: todavía no se promete nada
  // (03/12/2026). «Te avisamos…» sale solo con la API confirmada.
  if (estado === 'permitido') {
    return (
      <p className="flex items-center justify-center gap-1.5 text-caption text-on-brand-muted">
        <BellRing className="size-3.5" />
        Activando los avisos…
      </p>
    );
  }

  const contenido: Record<Exclude<PushState, 'activo' | 'permitido' | 'no-soportado'>, { texto: string; accion?: string }> = {
    'sin-permiso': {
      texto: 'Sin avisos: solo verás las carreras con la aplicación abierta.',
      accion: 'Activar avisos',
    },
    // Falló la red o el registro en la API (03/12/2026): antes se tragaba el
    // error y la pantalla decía «Te avisamos aunque cierres la aplicación».
    error: {
      texto: 'No pudimos activar los avisos: con la aplicación cerrada no te llegarán las carreras.',
      accion: 'Reintentar',
    },
    denegado: {
      /*
       * En iPhone con la aplicación instalada el permiso vive en los Ajustes
       * del teléfono, no en los del navegador (03/12/2026): el texto de
       * antes mandaba a buscar algo que en iPhone no existe.
       */
      texto:
        esIOS() && instalada()
          ? 'Los avisos están bloqueados. Actívalos en Ajustes › Notificaciones › Conductor.'
          : 'Los avisos están bloqueados en este teléfono. Actívalos en los ajustes del navegador para este sitio.',
    },
    'requiere-instalar': {
      texto:
        'Instala la aplicación en la pantalla de inicio para recibir avisos con la pantalla bloqueada.',
    },
  };

  const { texto, accion } = contenido[estado];

  return (
    <div className="tone-warning flex flex-col gap-2 rounded-lg border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-3">
      <p className="flex items-start gap-2 text-base text-[var(--tone-ink)]">
        <BellOff className="mt-0.5 size-4 shrink-0" />
        {texto}
      </p>
      {accion ? (
        <Button size="lg" className="w-full" onClick={onActivar}>
          {accion}
        </Button>
      ) : null}
    </div>
  );
}
