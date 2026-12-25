import { useState } from 'react';
import { Lock } from 'lucide-react';
import { Button, cn } from '@tax/ui';

/**
 * La nota de la oficina sobre un cliente (02/12/2026): «hay que timbrar y
 * esperarla», «siempre paga con billete de 50».
 *
 * Es del cliente, no de la carrera, y solo la ve la oficina: no le llega al
 * conductor ni al cliente. Aparece al digitar el celular y se edita ahí
 * mismo, con un clic (Tab la salta). Ocupa un renglón; crece a tres mientras
 * se escribe, para no quitarle vista al resto del formulario.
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
  compacta = false,
}: {
  /** En una línea pequeña: se abre con un clic. */
  compacta?: boolean;
  /** Lo que hay escrito ahora. */
  valor: string;
  /** Lo último que quedó guardado; nulo si el cliente no tiene nota. */
  guardada: NotaGuardada | null;
  guardando: boolean;
  onCambiar: (texto: string) => void;
  onGuardar: () => void;
}) {
  const [enfocada, setEnfocada] = useState(false);
  const [abrir, setAbrir] = useState(false);
  // Cada vez que se abre o se cierra «Más opciones», vuelve a su forma de esa vez.
  const [eraCompacta, setEraCompacta] = useState(compacta);
  if (eraCompacta !== compacta) {
    setEraCompacta(compacta);
    setAbrir(false);
  }
  const cambiada = valor.trim() !== (guardada?.texto ?? '');
  const autor = guardada ? autorDeLaNota(guardada) : null;

  /*
   * Con «Más opciones» abierto (04/12/2026) la nota baja a una línea pequeña,
   * para que Nueva carrera quepa entera. Un clic la vuelve a abrir.
   */
  if (compacta && !enfocada && !cambiada && !abrir) {
    return (
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setAbrir(true)}
        className="mt-0.5 flex h-8 w-full items-center gap-1.5 text-left text-caption text-ink-muted hover:text-ink"
        title="Abrir la nota del cliente"
      >
        <Lock className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{valor.trim() || 'Sin nota de este cliente'}</span>
        {autor ? <span className="shrink-0">{autor}</span> : null}
      </button>
    );
  }

  return (
    <div className="tone-neutral mt-2 flex items-start gap-2 rounded-md border border-[var(--tone-line)] bg-[var(--tone-bg)] px-2.5 py-1.5">
      <Lock className="mt-1.5 size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <textarea
          aria-label="Nota de este cliente, solo para la oficina"
          // Fuera del recorrido con Tab (04/12/2026): de «Nombre» se pasa
          // directo a la dirección; antes la dirección caía en la nota.
          tabIndex={-1}
          // Abierta desde la línea pequeña: el cursor queda ya en ella.
          autoFocus={abrir}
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
