import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import type { StatusTone } from '@tax/shared';
import { BANDA_DE_ESTADO, TONE_CLASS, cn, spring } from '@tax/ui';

type EstadoConBanda = keyof typeof BANDA_DE_ESTADO;

/** El tono de cada estado, para el relleno claro del botón bloqueado. */
const TONO: Record<EstadoConBanda, StatusTone> = {
  NOTIFIED: 'searching',
  ASSIGNED: 'enroute',
  DRIVER_ARRIVED: 'onsite',
  IN_PROGRESS: 'riding',
};

/**
 * Cuánto tarda en aceptar un toque el botón de una etapa recién aparecida.
 * El mismo tiempo que en la aplicación de Android (`PantallaCarrera.kt`).
 */
const GUARDA_DE_DOBLE_TOQUE_MS = 1_200;

/**
 * El botón de cada etapa (29/11/2026): a todo el ancho, alto y con letra
 * grande, del mismo color que la franja de arriba y que la carrera en el
 * panel. Naranja «Aceptar», azul «Llegué», morado «Pasajero a bordo» y azul
 * petróleo «Finalizar»: el conductor sabe en qué paso está sin leer.
 *
 * Bloqueado se queda gris, y por dentro se va llenando del color de la etapa
 * a medida que pasa el tiempo: se ve de lejos cuánto falta sin leer el número.
 *
 * `guardaDeDobleToque` (02/12/2026): el botón cambia de etapa en el mismo
 * sitio, y un doble toque en un bache marcaba «Llegué» y «Pasajero a bordo» a
 * la vez. Con ella, el botón no atiende toques durante 1,2 s desde que
 * aparece o cambia de etapa, como en Android. No cambia cómo se ve.
 */
export function BotonDeEtapa({
  estado,
  icon,
  children,
  onClick,
  disabled = false,
  progreso,
  guardaDeDobleToque = false,
}: {
  estado: EstadoConBanda;
  icon: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  progreso?: number;
  guardaDeDobleToque?: boolean;
}) {
  const [listo, setListo] = useState(!guardaDeDobleToque);
  useEffect(() => {
    if (!guardaDeDobleToque) {
      setListo(true);
      return;
    }
    setListo(false);
    const espera = window.setTimeout(() => setListo(true), GUARDA_DE_DOBLE_TOQUE_MS);
    return () => window.clearTimeout(espera);
  }, [estado, guardaDeDobleToque]);

  return (
    <motion.button
      type="button"
      onClick={listo ? onClick : undefined}
      disabled={disabled}
      aria-disabled={disabled}
      whileTap={disabled ? undefined : { scale: 0.985 }}
      transition={spring.snappy}
      className={cn(
        TONE_CLASS[TONO[estado]],
        'relative flex h-[5.5rem] w-full items-center justify-center overflow-hidden rounded-xl px-6',
        'text-[1.75rem] font-bold leading-tight tracking-[-0.01em]',
        disabled
          ? 'cursor-not-allowed border border-line bg-surface-sunk text-ink-secondary'
          : cn('border border-transparent text-on-accent shadow-sm', BANDA_DE_ESTADO[estado]),
      )}
    >
      {progreso !== undefined ? (
        <motion.span
          aria-hidden="true"
          initial={false}
          animate={{ scaleX: Math.min(1, Math.max(0, progreso)) }}
          transition={{ duration: 0.9, ease: 'linear' }}
          style={{ originX: 0 }}
          className="absolute inset-0 bg-[var(--tone-bg)]"
        />
      ) : null}
      <span className="relative flex items-center gap-3">
        {icon}
        <span>{children}</span>
      </span>
    </motion.button>
  );
}

/** El tono de una etapa, para la píldora y la barra de progreso. */
export function tonoDeEtapa(estado: EstadoConBanda): StatusTone {
  return TONO[estado];
}
