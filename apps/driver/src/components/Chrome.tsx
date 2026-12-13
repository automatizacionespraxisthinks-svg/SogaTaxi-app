import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CloudOff, Signal, X } from 'lucide-react';
import { LiveDot, cn, transition } from '@tax/ui';
import logo from '../assets/logo-sogataxi.png';

/**
 * Elementos fijos de la PWA.
 *
 * La barra superior es informativa: el conductor no tiene que buscar nada
 * ahí mientras conduce. Lo único que se toca es el botón de mensajes
 * (02/12/2026), grande y siempre en el mismo sitio. Va en tinta con la franja de
 * marca arriba, y el `theme-color` del HTML es esa misma tinta para que la
 * barra del celular la continúe.
 */

export function TopStatus({
  online,
  queued,
  right,
  notice,
  onDismissNotice,
  offlineHint,
  franja,
}: {
  /** Clase de fondo de la franja: el color del estado de la carrera. Sin ella, tinta. */
  franja?: string;
  online: boolean;
  queued: number;
  right?: ReactNode;
  /**
   * Qué decir cuando no hay conexión, si lo de siempre no aplica. En la
   * pantalla de acceso no hay nada encolado ni que encolar, así que prometer
   * que «se envía al reconectar» sería mentira.
   */
  offlineHint?: string;
  /** Aviso puntual: oferta perdida, GPS denegado, acción guardada. */
  notice?: string;
  onDismissNotice?: () => void;
}) {
  /*
   * El aviso se va solo a los 4 segundos (03/12/2026): el conductor está
   * conduciendo y no puede quedarse buscando dónde cerrarlo. Lo que no puede
   * perderse de un vistazo (sesión cerrada, suspensión, una acción que no se
   * registró) no va aquí sino en `AvisoImportante`, que espera «Entendido».
   */
  // Se cuenta desde que aparece el aviso: quien lo pasa crea la función en
  // cada repintado (cada lectura del GPS yendo al cliente), y depender de
  // ella reiniciaba la cuenta sin fin.
  const cerrarAviso = useRef(onDismissNotice);
  cerrarAviso.current = onDismissNotice;
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => cerrarAviso.current?.(), 4000);
    return () => window.clearTimeout(id);
  }, [notice]);
  const franjaDeRed = !online || queued > 0;

  return (
    <header
      className={cn(
        // En la app instalada de iPhone la página empieza bajo el reloj y la muesca
        // (13/12/2026): el relleno de arriba deja ese espacio. En Android vale 0.
        'flex h-[calc(3rem+env(safe-area-inset-top))] shrink-0 items-center justify-between gap-3 border-b border-transparent px-4 pt-[env(safe-area-inset-top)] transition-colors duration-300',
        franja ?? 'franja-marca bg-ink',
      )}
    >
      <div className="flex items-center gap-3">
        {/* La marca en pequeño, en todas las pantallas. Es decorativa para el
            lector de pantalla: no dice nada que haga falta oír en cada una. */}
        <img
          src={logo}
          alt=""
          aria-hidden="true"
          width={24}
          height={24}
          className="size-6 shrink-0 rounded-full bg-surface"
        />
        {/* Sobre tinta, los colores de estado claros: los de siempre no se leen. */}
        <span
          className={cn(
            'flex items-center gap-2 text-caption',
            online
              ? 'text-on-ink [--tone-solid:var(--brand)]'
              : 'text-legend-danger [--tone-solid:var(--legend-danger)]',
          )}
        >
          <LiveDot live={online} />
          {/* Las mismas palabras que en Android (03/12/2026). */}
          {online ? 'En vivo' : 'Sin señal'}
        </span>
      </div>

      <div className="flex items-center gap-2">{right}</div>

      {/* La franja de la red y el aviso van apilados, no uno encima del otro:
          antes el aviso tapaba «Sin conexión». */}
      <div className="pointer-events-none absolute inset-x-0 top-[calc(3rem+env(safe-area-inset-top))] z-30 flex flex-col">
        <AnimatePresence>
          {franjaDeRed ? (
            <motion.div
              key="red"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={transition.base}
              className={cn(
                'flex items-center justify-center gap-2 px-4 py-2 text-caption font-medium',
                online
                  ? 'tone-info bg-[var(--tone-bg)] text-[var(--tone-ink)]'
                  : 'tone-warning bg-[var(--tone-bg)] text-[var(--tone-ink)]',
              )}
            >
              {online ? <Signal className="size-3.5" /> : <CloudOff className="size-3.5" />}
              {online
                ? `Enviando ${queued === 1 ? 'una etapa guardada' : `${queued} etapas guardadas`}…`
                : offlineHint
                  ? `Sin señal · ${offlineHint}`
                  : queued === 0
                    ? 'Sin señal · lo que marques se envía al volver la señal'
                    : `Sin señal · ${queued === 1 ? 'una etapa sin enviar: queda guardada' : `${queued} etapas sin enviar: quedan guardadas`} y se envía${queued === 1 ? '' : 'n'} al volver la señal`}
            </motion.div>
          ) : null}
        </AnimatePresence>
        <AnimatePresence>
          {notice ? (
            <motion.div
              key="notice"
              role="status"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={transition.base}
              className="pointer-events-auto mx-3 mt-2 flex items-start gap-2 rounded-xl bg-ink py-3 pl-4 pr-2 text-on-ink shadow-lg"
            >
              <p className="flex-1 text-lg font-medium leading-snug">{notice}</p>
              <button
                type="button"
                aria-label="Cerrar aviso"
                onClick={onDismissNotice}
                className="-my-1 flex size-10 shrink-0 items-center justify-center rounded-full text-on-ink hover:bg-white/10"
              >
                <X className="size-5" />
              </button>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </header>
  );
}

/**
 * Aviso que no se va solo (03/12/2026): sesión cerrada por la oficina, código
 * nuevo, suspensión, turno cerrado por la oficina o una acción que no se
 * registró. Tapa la pantalla hasta que el conductor toque «Entendido».
 */
export function AvisoImportante({
  aviso,
  onEntendido,
}: {
  aviso: { titulo: string; texto: string } | null;
  onEntendido: () => void;
}) {
  return (
    <AnimatePresence>
      {aviso ? (
        <motion.div
          key="aviso-importante"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={transition.base}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:items-center"
        >
          <motion.div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="aviso-importante-titulo"
            initial={{ y: 24 }}
            animate={{ y: 0 }}
            exit={{ y: 24 }}
            transition={transition.enter}
            className="w-full max-w-md rounded-2xl bg-surface p-6 shadow-xl"
          >
            <h2 id="aviso-importante-titulo" className="text-xl font-semibold text-ink">
              {aviso.titulo}
            </h2>
            <p className="mt-2 text-lg leading-snug text-ink-secondary">{aviso.texto}</p>
            {/* Tinta: «funciona, sigo». No es una acción de marca ni una alerta. */}
            <button
              type="button"
              autoFocus
              onClick={onEntendido}
              className="mt-6 flex h-16 w-full items-center justify-center rounded-lg bg-ink text-xl font-bold text-on-ink shadow-sm hover:brightness-110 active:brightness-95"
            >
              Entendido
            </button>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/**
 * Contenedor de pantalla: una sola columna, respiro inferior para el pulgar.
 *
 * Los hijos no se encogen (`*:shrink-0`): si no caben, la pantalla hace
 * scroll. Sin esto, un bloque con `overflow-hidden` —la foto del lugar— se
 * aplastaba hasta quedar en una franja en cuanto la carrera no cabía en el
 * celular, porque para el flex era el único que podía ceder altura.
 */
export function Screen({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-6 *:shrink-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Zona de acciones fija al fondo: siempre en el mismo sitio, siempre a 64 px.
 * Es un panel blanco con las esquinas de arriba redondeadas a 22 px.
 */
export function ActionBar({ children }: { children: ReactNode }) {
  // Tope de 60 % del alto (13/12/2026): en celulares pequeños o con la letra
  // grande, la barra tapaba toda la pantalla. Si no cabe, se desliza por dentro.
  return (
    <div className="max-h-[60dvh] shrink-0 space-y-2.5 overflow-y-auto overscroll-contain rounded-t-[22px] border-t border-transparent bg-surface px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4">
      {children}
    </div>
  );
}

/** Dirección: el dato más grande de la pantalla, legible de un vistazo. */
export function AddressBlock({
  label,
  text,
  reference,
  tone = 'accent',
}: {
  label: string;
  text: string;
  reference?: string;
  tone?: 'accent' | 'neutral';
}) {
  return (
    <div>
      <p className="text-micro font-semibold uppercase tracking-[0.07em] text-ink-muted">{label}</p>
      <p
        className={cn(
          'mt-1 text-[2rem] font-bold leading-tight tracking-[-0.015em]',
          tone === 'accent' ? 'text-ink' : 'text-ink-secondary',
        )}
      >
        {text}
      </p>
      {reference ? <p className="mt-1.5 text-xl leading-snug text-ink-secondary">{reference}</p> : null}
    </div>
  );
}

export function DataRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line py-2.5 last:border-0">
      <span className="text-base text-ink-muted">{label}</span>
      <span className="text-lg font-medium text-ink">{value}</span>
    </div>
  );
}
