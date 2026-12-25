import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, Check, CloudOff, MessageSquare, Send, X } from 'lucide-react';
import { MENSAJE_MAX, RESPUESTAS_RAPIDAS, formatDateTime, formatTime, type Mensaje, type RespuestaRapida } from '@tax/shared';
import { cn } from '@tax/ui';
import { descartarFallido, enviarMensaje, marcarLeidos, useMensajes, type MensajeEnPantalla } from '../state/mensajes';

const hoy = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();
const hora = (iso: string) => (hoy(iso) ? formatTime(iso) : formatDateTime(iso));

/** Los dos botones grandes: se contesta de un toque, sin escribir al volante. */
export function RespuestasRapidas({ onElegir, className }: { onElegir: (r: RespuestaRapida) => void; className?: string }) {
  return (
    <div className={cn('grid grid-cols-2 gap-3', className)}>
      {(Object.keys(RESPUESTAS_RAPIDAS) as RespuestaRapida[]).map((clave) => (
        <button
          key={clave}
          type="button"
          onClick={() => onElegir(clave)}
          className="flex h-14 items-center justify-center gap-2 rounded-xl border-2 border-ink bg-surface text-lg font-semibold text-ink active:scale-[0.98]"
        >
          {clave === 'entendido' ? <Check className="size-5" /> : <X className="size-5" />}
          {RESPUESTAS_RAPIDAS[clave]}
        </button>
      ))}
    </div>
  );
}

/**
 * La franja que baja cuando llega un mensaje (02/12/2026): el texto y los
 * dos botones para contestar sin abrir nada. Va en el flujo de la pantalla,
 * debajo de la barra: empuja el contenido, no lo tapa.
 */
export function FranjaDeMensaje({ mensaje, puedeResponder, compacta, onAbrir }: { mensaje: Mensaje; puedeResponder: boolean; compacta: boolean; onAbrir: () => void }) {
  const responder = (rapida: RespuestaRapida) => {
    marcarLeidos();
    void enviarMensaje({ rapida });
  };
  // En carrera y con pantalla baja (24/12/2026): completa dejaba la dirección
  // de recogida en una rendija. Se contesta al abrir. Igual que en Android.
  if (compacta) {
    return (
      <section className="tone-info flex shrink-0 items-center gap-3 border-b border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-2" aria-live="polite">
        <p className="line-clamp-2 min-w-0 flex-1 break-words text-base leading-snug text-ink">{mensaje.texto}</p>
        <button
          type="button"
          onClick={onAbrir}
          className="min-h-11 shrink-0 rounded-lg border-[1.5px] border-[var(--tone-ink)] px-3.5 text-base font-semibold text-[var(--tone-ink)]"
        >
          {puedeResponder ? 'Contestar' : 'Abrir'}
        </button>
      </section>
    );
  }
  return (
    <section className="tone-info shrink-0 space-y-3 border-b border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-3" aria-live="polite">
      <p className="text-caption font-medium text-[var(--tone-ink)]">Mensaje de la oficina · {hora(mensaje.enviadoEn)}</p>
      <p className="whitespace-pre-wrap break-words text-lg leading-snug text-ink"><ConEnlaces texto={mensaje.texto} /></p>
      {puedeResponder ? <RespuestasRapidas onElegir={responder} /> : null}
      <button
        type="button"
        onClick={onAbrir}
        className="block w-full rounded-lg border-[1.5px] border-[var(--tone-ink)] py-2.5 text-center text-base font-semibold text-[var(--tone-ink)]"
      >
        Abrir mensajes
      </button>
    </section>
  );
}

/** El botón de la barra de arriba, con lo que hay sin leer. */
export function BotonDeMensajes({ sinLeer, onAbrir, soloContador }: { sinLeer: number; onAbrir: () => void; soloContador?: boolean }) {
  const contenido = (
    <>
      <MessageSquare className="size-5" />
      {sinLeer > 0 ? (
        <span className="tnum absolute -right-1 -top-1 min-w-5 rounded-full bg-brand px-1 text-center text-micro font-bold leading-5 text-on-brand">
          {sinLeer}
        </span>
      ) : null}
    </>
  );
  // Con una oferta en pantalla no se abre nada: solo se ve el contador.
  if (soloContador) {
    return sinLeer > 0 ? <span className="relative flex size-10 items-center justify-center text-on-ink">{contenido}</span> : null;
  }
  return (
    <button
      type="button"
      onClick={onAbrir}
      aria-label={sinLeer > 0 ? `Mensajes, ${sinLeer} sin leer` : 'Mensajes'}
      className="relative flex size-10 items-center justify-center rounded-lg bg-on-ink/15 text-on-ink active:scale-95"
    >
      {contenido}
    </button>
  );
}

/** La conversación con la oficina, a pantalla completa. */
export function Mensajes({ onVolver }: { onVolver: () => void }) {
  const { lista, puedeEscribir, sinLeer } = useMensajes();
  const [texto, setTexto] = useState('');
  const fin = useRef<HTMLDivElement>(null);

  // Con la pantalla abierta, lo que llega se está viendo: queda leído.
  // Pero solo si la aplicación está a la vista: con el celular bloqueado o la
  // aplicación atrás, el mensaje llegó y nadie lo ha visto.
  useEffect(() => {
    const ver = () => {
      if (sinLeer > 0 && document.visibilityState === 'visible') marcarLeidos();
    };
    ver();
    document.addEventListener('visibilitychange', ver);
    return () => document.removeEventListener('visibilitychange', ver);
  }, [sinLeer]);
  useEffect(() => {
    fin.current?.scrollIntoView({ block: 'end' });
  }, [lista.length]);

  const enviar = (evento: FormEvent) => {
    evento.preventDefault();
    const limpio = texto.trim();
    if (!limpio) return;
    setTexto('');
    void enviarMensaje({ texto: limpio });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-surface px-2 py-2">
        <button type="button" onClick={onVolver} aria-label="Volver" className="flex size-11 items-center justify-center rounded-lg text-ink active:scale-95">
          <ArrowLeft className="size-6" />
        </button>
        <h1 className="text-lg font-semibold text-ink">Mensajes con la oficina</h1>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {lista.length === 0 ? (
          <p className="pt-8 text-center text-base text-ink-muted">Todavía no hay mensajes. Los de la oficina aparecen aquí.</p>
        ) : (
          lista.map((m) => <Globo key={m.id} m={m} />)
        )}
        <div ref={fin} />
      </div>

      {puedeEscribir ? (
        <div className="shrink-0 space-y-3 border-t border-line bg-surface px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <RespuestasRapidas onElegir={(rapida) => void enviarMensaje({ rapida })} />
          <form onSubmit={enviar} className="flex items-center gap-2">
            <input
              value={texto}
              onChange={(e) => setTexto(e.target.value)}
              maxLength={MENSAJE_MAX}
              placeholder="Escribir a la oficina"
              aria-label="Escribir a la oficina"
              enterKeyHint="send"
              className="h-12 min-w-0 flex-1 rounded-xl border border-line-strong bg-surface px-3 text-lg text-ink outline-none placeholder:text-ink-muted focus:border-ink"
            />
            <button
              type="submit"
              disabled={!texto.trim()}
              aria-label="Enviar"
              className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-ink text-on-ink disabled:opacity-40"
            >
              <Send className="size-5" />
            </button>
          </form>
        </div>
      ) : (
        <p className="shrink-0 border-t border-line bg-surface px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 text-center text-base text-ink-secondary">
          Para escribirle a la oficina abre tu turno. Aquí puedes leer lo que te dejaron.
        </p>
      )}
    </div>
  );
}

function Globo({ m }: { m: MensajeEnPantalla }) {
  const mio = m.de === 'conductor';
  return (
    <div className={cn('flex', mio ? 'justify-end' : 'justify-start')}>
      <div className={cn('max-w-[85%] rounded-xl px-3 py-2', mio ? 'bg-[var(--brand-tint)]' : 'bg-surface shadow-sm')}>
        <p className="whitespace-pre-wrap break-words text-lg leading-snug text-ink"><ConEnlaces texto={m.texto} /></p>
        <p className="tnum mt-0.5 flex flex-wrap items-center gap-1 text-caption text-ink-muted">
          {mio ? null : 'Oficina · '}
          {hora(m.enviadoEn)}
          {mio && !m.estado ? ' · enviado' : null}
          {m.estado === 'enviando' ? ' · enviando…' : null}
          {m.estado === 'en_cola' ? (
            <>
              {' · '}
              <CloudOff className="size-3.5" /> sin señal, sale al reconectar
            </>
          ) : null}
        </p>
        {m.estado === 'fallido' ? (
          <p className="mt-1 text-caption font-medium text-danger">
            No se envió: {m.motivo}{' '}
            <button
              type="button"
              className="ml-1 rounded-md border border-line-strong px-2 py-0.5 text-ink-muted"
              onClick={() => m.clientId && descartarFallido(m.clientId)}
            >
              Quitar
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Lo que en un mensaje es un enlace: desde http(s):// hasta el primer espacio. */
const ENLACE = /https?:\/\/[^\s<>"]+/g;

/**
 * Los enlaces de un mensaje se pueden tocar (13/12/2026): la oficina mandaba
 * el de la descarga de la app y el conductor lo veía, pero no podía abrirlo.
 * React escapa el texto: aquí solo se arma un <a> con lo que ya es un enlace.
 */
function ConEnlaces({ texto }: { texto: string }) {
  const partes: ReactNode[] = [];
  let desde = 0;
  for (const hallado of texto.matchAll(ENLACE)) {
    // El punto o la coma que cierran la frase no son parte del enlace.
    const enlace = hallado[0].replace(/[.,;:!?)»]+$/, '');
    const inicio = hallado.index ?? 0;
    partes.push(texto.slice(desde, inicio));
    partes.push(
      <a
        key={inicio}
        href={enlace}
        target="_blank"
        rel="noopener noreferrer"
        className="font-bold underline underline-offset-2"
      >
        {enlace}
      </a>,
    );
    desde = inicio + enlace.length;
  }
  partes.push(texto.slice(desde));
  return <>{partes}</>;
}
