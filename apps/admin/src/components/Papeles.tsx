import { Check } from 'lucide-react';
import { diaLocal } from '@tax/shared';
import { cn } from '@tax/ui';

/**
 * El estado de un documento según su fecha (29/11/2026): al día, por vencer,
 * vencido o sin fecha. Es lo mismo en la tabla de Flota, en las fichas y en
 * la sección Documentos, así que vive aquí.
 *
 * Una fecha vacía no es «vencido»: es un dato por completar, y no bloquea.
 */

export type EstadoDePapeles = 'al-dia' | 'por-vencer' | 'vencido' | 'sin-fecha';

/** Desde cuántos días antes se considera «por vencer», si no se dice otra cosa. */
export const VENTANA_DE_AVISO = 30;

export function diasHasta(fecha: string): number {
  const hoy = diaLocal(new Date());
  return Math.round((Date.parse(`${fecha}T00:00:00Z`) - Date.parse(`${hoy}T00:00:00Z`)) / 86_400_000);
}

export function estadoDeFecha(
  fecha: string | null | undefined,
  ventana = VENTANA_DE_AVISO,
): { estado: EstadoDePapeles; texto: string; dias: number | null } {
  if (!fecha) return { estado: 'sin-fecha', texto: 'Sin fecha', dias: null };
  const dias = diasHasta(fecha);
  if (dias < 0) {
    const hace = -dias;
    return {
      estado: 'vencido',
      texto: hace === 1 ? 'Venció ayer' : hace < 60 ? `Venció hace ${hace} días` : `Venció hace ${Math.round(hace / 30)} meses`,
      dias,
    };
  }
  if (dias <= ventana) {
    return { estado: 'por-vencer', texto: dias === 0 ? 'Vence hoy' : dias === 1 ? 'Vence mañana' : `Vence en ${dias} días`, dias };
  }
  return { estado: 'al-dia', texto: 'Al día', dias };
}

/** `2026-12-07` → `07/12/2026`. */
export function fechaCorta(fecha: string | null | undefined): string {
  if (!fecha) return '';
  const [a, m, d] = fecha.split('-');
  return `${d}/${m}/${a}`;
}

const CLASE: Record<EstadoDePapeles, string> = {
  'al-dia': 'border-line bg-surface-sunk text-ink-secondary',
  // Dorado, no naranja: el naranja es de «buscando taxi».
  'por-vencer': 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-brand-ink',
  vencido: 'border-[var(--danger-line)] bg-[var(--danger-tint)] text-danger',
  'sin-fecha': 'border-dashed border-line-strong bg-transparent text-ink-muted',
};

/** La pastilla con el estado: «Al día», «Vence en 9 días», «Venció hace 3 días», «Sin fecha». */
export function PastillaDePapeles({
  fecha,
  ventana,
  corta,
  className,
}: {
  fecha: string | null | undefined;
  ventana?: number;
  /** En tablas angostas: «en 9 d» en vez de «Vence en 9 días». */
  corta?: boolean;
  className?: string;
}) {
  const { estado, texto, dias } = estadoDeFecha(fecha, ventana);
  const breve =
    estado === 'por-vencer' ? (dias === 0 ? 'hoy' : `en ${dias} d`) : estado === 'vencido' ? 'vencido' : estado === 'al-dia' ? 'al día' : 'falta';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-micro font-medium',
        CLASE[estado],
        className,
      )}
    >
      {estado === 'al-dia' ? <Check className="size-3" strokeWidth={3} /> : null}
      {corta ? breve : texto}
    </span>
  );
}

/** El color del campo de fecha mientras se edita: avisa sin esperar a guardar. */
export function claseDeFecha(fecha: string | null | undefined, ventana?: number): string {
  const { estado } = estadoDeFecha(fecha, ventana);
  return estado === 'vencido'
    ? 'border-danger-fill bg-[var(--danger-tint)]'
    : estado === 'por-vencer'
      ? 'border-brand-strong bg-[var(--brand-tint)]'
      : '';
}
