import { Minus, Plus } from 'lucide-react';
import { cn } from '@tax/ui';

/** Un valor con − y +: se cambia de a pasos, sin escribir. */
export function Paso({
  valor,
  unidad,
  paso,
  minimo,
  maximo,
  cambiado,
  deshabilitado,
  onCambiar,
  etiqueta,
  texto,
}: {
  valor: number;
  unidad: string;
  /** Para decir un valor con palabras: «Sin sanción» en vez de «0 min». */
  texto?: (valor: number) => string | null;
  /** Cuánto cambia cada clic; puede depender del valor y de si sube o baja. */
  paso: number | ((valor: number, sube: boolean) => number);
  minimo: number;
  maximo: number;
  cambiado: boolean;
  deshabilitado: boolean;
  onCambiar: (valor: number) => void;
  etiqueta: string;
}) {
  const cuanto = (sube: boolean) => (typeof paso === 'number' ? paso : paso(valor, sube));
  const mover = (sube: boolean) => {
    const delta = sube ? cuanto(true) : -cuanto(false);
    onCambiar(Math.min(maximo, Math.max(minimo, Math.round((valor + delta) * 10) / 10)));
  };
  return (
    <span
      className={cn(
        'inline-flex h-11 items-stretch overflow-hidden rounded-md border-2 bg-surface',
        cambiado ? 'border-ink ring-[3px] ring-accent-soft' : 'border-line-strong',
        deshabilitado && 'opacity-70',
      )}
    >
      <button type="button" disabled={deshabilitado || valor <= minimo} onClick={() => mover(false)} aria-label={`Menos ${etiqueta}`} className="flex w-10 items-center justify-center text-ink-secondary hover:bg-surface-sunk disabled:opacity-30">
        <Minus className="size-4" />
      </button>
      <span className="tnum flex min-w-[5.5rem] items-center justify-center border-x border-line px-2 text-lg font-semibold text-ink" aria-label={etiqueta}>
        {texto?.(valor) ?? `${String(valor).replace('.', ',')} ${unidad}`}
      </span>
      <button type="button" disabled={deshabilitado || valor >= maximo} onClick={() => mover(true)} aria-label={`Más ${etiqueta}`} className="flex w-10 items-center justify-center text-ink-secondary hover:bg-surface-sunk disabled:opacity-30">
        <Plus className="size-4" />
      </button>
    </span>
  );
}
