import { cn } from '@tax/ui';

/**
 * Interruptor sin texto al lado, para tablas: la etiqueta la da la fila y la
 * columna, y se la pasa en `aria-label` para quien no ve la tabla.
 *
 * Encendido es negro con el botón amarillo; `cambiado` le pone un aro dorado
 * para que se vea qué se tocó y todavía no se ha guardado.
 */
export function Interruptor({
  checked,
  onChange,
  disabled,
  cambiado,
  title,
  'aria-label': etiqueta,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  cambiado?: boolean;
  title?: string;
  'aria-label': string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={etiqueta}
      title={title}
      disabled={disabled}
      onClick={onChange}
      className={cn(
        'relative inline-block h-5 w-9 shrink-0 rounded-full border align-middle transition-colors duration-150',
        checked ? 'border-ink bg-ink' : 'border-line-strong bg-surface-sunk',
        disabled && 'cursor-not-allowed opacity-45',
        cambiado && 'ring-2 ring-[var(--brand-strong)] ring-offset-2 ring-offset-surface',
      )}
    >
      <span className={cn('absolute top-0.5 size-3.5 rounded-full transition-all duration-150', checked ? 'left-[18px] bg-brand' : 'left-0.5 bg-ink-muted')} />
    </button>
  );
}
