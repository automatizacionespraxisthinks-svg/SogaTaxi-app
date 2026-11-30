import { AvisosDeDocumentos, type AvisoDeDocumentos, type ExcepcionDeDocumentos } from '../components/AvisosDeDocumentos';
import { motion } from 'motion/react';
import { BellOff, BellRing, Coffee, LogOut, Play, Radar } from 'lucide-react';
import { formatDuration } from '@tax/shared';
import { useEffect, useState } from 'react';
import { Button, Field, Input, StatusPill, cn, transition } from '@tax/ui';
import { ActionBar, DataRow, Screen } from '../components/Chrome';
import type { SessionState } from '../state/session';
import type { PushState } from '../api/push';
import { Instalar } from '../components/Instalar';
import { CambiosDelCelular } from '../components/CambiosDelCelular';
import { PlacasPermitidas } from '../components/PlacasPermitidas';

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
  onEnablePush,
  onStartShift,
  onEndShift,
  onPause,
  onResume,
  conductor,
  placaDelTurno,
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
  /** Devuelven el error para mostrarlo, o `null` si salió bien. */
  onSwitchVehicle: (plate: string) => Promise<string | null>;
  onChangeDriver: () => Promise<string | null>;
  /** Si el teléfono avisará con la aplicación cerrada (ADR-07). */
  push: PushState;
  onEnablePush: () => void;
  /** La relación conductor–vehículo es por turno, no fija (§6). */
  onStartShift: (plate: string) => void;
  onEndShift: () => void;
  onPause: () => void;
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
  const onShift = available || paused;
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
  const shiftSeconds = session.shiftStartedAt ? Math.max(0, Math.floor((ahora - session.shiftStartedAt) / 1000)) : 0;

  return (
    <>
      <Screen>
        <div className="flex flex-col items-center justify-center gap-5 py-10 text-center">
          <AvisosDeDocumentos avisos={documentos} excepciones={excepciones} placa={onShift ? placaVisible || undefined : undefined} />
          {/* Mientras está disponible, el halo late: la app está escuchando.
              Es blanco al 20 %, que con el desvanecido del latido queda en
              torno al 10 % sobre el amarillo. */}
          <div className="relative flex size-28 items-center justify-center">
            {available ? (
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
            <div className={radar(available ? 'available' : paused ? 'paused' : 'off')}>
              <Radar className="size-8" />
            </div>
          </div>

          <div>
            <motion.h1
              key={session.phase}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={transition.enter}
              className={cn(
                'text-display font-semibold tracking-[-0.02em]',
                onShift ? 'text-on-brand' : 'text-ink',
              )}
            >
              {available ? 'Esperando carrera' : paused ? 'En pausa' : 'Fuera de turno'}
            </motion.h1>
            <p className={cn('mt-2 text-lg', onShift ? 'text-on-brand-muted' : 'text-ink-secondary')}>
              {available
                ? 'Te avisamos con sonido y vibración cuando llegue una oferta.'
                : paused
                  ? 'No recibirás ofertas hasta que vuelvas a estar disponible.'
                  : 'Abre el turno para empezar a recibir carreras.'}
            </p>
          </div>

          {onShift ? (
            <StatusPill tone={available ? 'available' : 'paused'} size="md" live={available} inverse>
              Turno abierto · {formatDuration(shiftSeconds)}
            </StatusPill>
          ) : null}
        </div>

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

        <Instalar compacto />

        {onShift ? <AvisoPush estado={push} onActivar={onEnablePush} /> : null}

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
            disabled={plate.trim().length < 5 || bloqueado}
            onClick={start}
          >
            Iniciar turno
          </Button>
        ) : null}

        {available ? (
          <Button
            variant="outline"
            size="touch"
            icon={<Coffee className="size-5 text-estado-pausa" />}
            onClick={onPause}
          >
            Tomar una pausa
          </Button>
        ) : null}

        {paused ? (
          <Button variant="success-solid" size="touch" className="h-[4.5rem] text-xl font-bold" icon={<Play className="size-6" />} onClick={onResume}>
            Volver a estar disponible
          </Button>
        ) : null}

        <CambiosDelCelular
          enTurno={onShift}
          placaActual={placaVisible || undefined}
          conductor={conductor}
          onCambiarCarro={onSwitchVehicle}
          onCambiarConductor={onChangeDriver}
        />

        {onShift ? (
          <Button
            variant="ghost-danger"
            size="lg"
            className="w-full"
            icon={<LogOut className="size-4" />}
            onClick={onEndShift}
          >
            Cerrar turno
          </Button>
        ) : null}
      </ActionBar>
    </>
  );
}

/**
 * El círculo del radar. Disponible: verde lleno con borde blanco de 5 px e
 * ícono blanco. En pausa: gris con el ícono blanco. Fuera de turno, sobre el
 * fondo claro, el gris suave de siempre.
 */
function radar(estado: 'available' | 'paused' | 'off') {
  const base = 'relative flex size-16 items-center justify-center rounded-full';
  if (estado === 'available') return `${base} border-[5px] border-on-accent bg-estado-disponible text-on-accent`;
  if (estado === 'paused') return `${base} border-[5px] border-on-accent bg-estado-pausa text-on-accent`;
  return `tone-neutral ${base} border border-[var(--tone-line)] bg-[var(--tone-bg)] text-[var(--tone-ink)]`;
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

  const contenido: Record<Exclude<PushState, 'activo' | 'no-soportado'>, { texto: string; accion?: string }> = {
    'sin-permiso': {
      texto: 'Sin avisos: solo verás las carreras con la aplicación abierta.',
      accion: 'Activar avisos',
    },
    denegado: {
      texto:
        'Los avisos están bloqueados en este teléfono. Actívalos en los ajustes del navegador para este sitio.',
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
