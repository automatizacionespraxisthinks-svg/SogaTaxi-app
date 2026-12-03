import { useState } from 'react';
import { Lock } from 'lucide-react';
import { Button, cn } from '@tax/ui';

/**
 * La nota de la oficina sobre un cliente (02/12/2026): «hay que timbrar y
 * esperarla», «siempre paga con billete de 50».
 *
 * Es del cliente, no de la carrera, y solo la ve la oficina: no le llega al
 * conductor ni al cliente. Aparece al digitar el celular y se edita ahí
 * mismo. Ocupa un renglón; crece a tres mientras se escribe, para no
 * quitarle vista al resto del formulario.
 */

export interface NotaGuardada {
  texto: string;
  por: string | null;
  en: string | null;
}

export const TOPE_DE_LA_NOTA = 500;

const FECHA = new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', timeZone: 'America/Bogota' });

/** «Laura, 28 nov»: quién la cambió por última vez y cuándo. */
export function autorDeLaNota(nota: Pick<NotaGuardada, 'por' | 'en'>): string | null {
  const cuando = nota.en ? FECHA.format(new Date(nota.en)).replace('.', '') : null;
  const quien = nota.por?.split(' ')[0] ?? null;
  if (quien && cuando) return `${quien}, ${cuando}`;
  return quien ?? cuando;
}

export function NotaDelCliente({
  valor,
  guardada,
  guardando,
  onCambiar,
  onGuardar,
}: {
  /** Lo que hay escrito ahora. */
  valor: string;
  /** Lo último que quedó guardado; nulo si el cliente no tiene nota. */
  guardada: NotaGuardada | null;
  guardando: boolean;
  onCambiar: (texto: string) => void;
  onGuardar: () => void;
}) {
  const [enfocada, setEnfocada] = useState(false);
  const cambiada = valor.trim() !== (guardada?.texto ?? '');
  const autor = guardada ? autorDeLaNota(guardada) : null;

  return (
    <div className="tone-neutral mt-2 flex items-start gap-2 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-2.5 py-1.5">
      <Lock className="mt-1.5 size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <textarea
          aria-label="Nota de este cliente, solo para la oficina"
          value={valor}
          rows={enfocada ? 3 : 1}
          maxLength={TOPE_DE_LA_NOTA}
          placeholder="Nota de este cliente (solo la ve la oficina)"
          onFocus={() => setEnfocada(true)}
          onBlur={() => setEnfocada(false)}
          onChange={(e) => onCambiar(e.target.value)}
          className={cn(
            'block w-full resize-none bg-transparent py-1 text-base text-ink outline-none placeholder:text-ink-muted',
            !enfocada && 'truncate whitespace-nowrap',
          )}
        />
        {enfocada || cambiada ? (
          <p className="text-micro text-ink-muted">
            Solo la ve la oficina: no le llega al conductor ni al cliente.
            {valor.length > TOPE_DE_LA_NOTA - 60 ? ` ${valor.length} de ${TOPE_DE_LA_NOTA}.` : ''}
          </p>
        ) : null}
      </div>
      {cambiada ? (
        // `onMouseDown` evita que el campo pierda el foco y se encoja antes del clic.
        <Button size="sm" loading={guardando} onMouseDown={(e) => e.preventDefault()} onClick={onGuardar}>
          Guardar nota
        </Button>
      ) : autor ? (
        <span className="mt-1.5 shrink-0 text-micro text-ink-muted">{autor}</span>
      ) : null}
    </div>
  );
}
