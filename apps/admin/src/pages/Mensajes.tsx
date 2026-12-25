import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { Check, CheckCheck, Megaphone, MessageSquare, Search, Send } from 'lucide-react';
import type { DestinoDeDifusion, Driver, Mensaje } from '@tax/shared';
import { DRIVER_STATUS_LABEL, DRIVER_STATUS_TONE, MENSAJE_MAX, cierreAjeno, diaLocal, formatDateTime, formatTime } from '@tax/shared';
import { Button, EmptyState, Modal, StatusPill, Textarea, cn, useToast } from '@tax/ui';
import { ApiError } from '../api/client';
import {
  enviarATodos,
  nuevoIdDeEnvio,
  enviarMensaje,
  marcarLeida,
  useConversacion,
  useConversaciones,
  useDifusiones,
  type Conversacion,
} from '../api/mensajes';
import { paraBuscar } from '../api/texto';
import { useLive } from '../live/store';
import { textoDelCierre } from '../components/NovedadesDeTurno';

/**
 * Mensajes con los conductores (02/12/2026).
 *
 * A la izquierda las conversaciones, la más reciente arriba y con lo que
 * está sin leer; a la derecha la conversación, con los inicios y cierres de
 * turno entre los mensajes. De cada mensaje de la oficina se dice la verdad:
 * enviado, entregado (la aplicación lo recibió) o leído.
 */

/** «Móvil 37» si tiene número; si no, la placa; si no, el código. */
function movilDe(d: Driver): string {
  const delTurno = d.moviles?.find((m) => m.placa === d.vehicle.plate && m.interno)?.interno;
  const alguno = delTurno ?? d.moviles?.find((m) => m.interno)?.interno;
  if (alguno) return `Móvil ${alguno}`;
  return d.vehicle.plate && d.vehicle.plate !== '—' ? d.vehicle.plate : `Código ${d.code}`;
}

const hora = (iso: string) => (diaLocal(new Date(iso)) === diaLocal(new Date()) ? formatTime(iso) : formatDateTime(iso));

export function Mensajes() {
  const drivers = useLive((s) => s.drivers);
  const lista = useConversaciones(true);
  const [params, setParams] = useSearchParams();
  const elegido = params.get('c');
  const [buscar, setBuscar] = useState('');
  const [aTodos, setATodos] = useState(false);

  const resumen = useMemo(() => new Map((lista.data?.conversaciones ?? []).map((c) => [c.driverId, c])), [lista.data]);
  const filas = useMemo(() => {
    const q = paraBuscar(buscar);
    const activos = drivers.filter((d) => d.active !== false || resumen.has(d.id));
    const visibles = q
      ? activos.filter((d) => paraBuscar(`${movilDe(d)} ${d.name} ${d.code} ${d.vehicle.plate}`).includes(q))
      : // Sin buscar: los que tienen conversación y los que están en turno.
        activos.filter((d) => resumen.has(d.id) || d.status !== 'OFF_SHIFT' || d.id === elegido);
    return visibles.sort((a, b) => {
      const ra = resumen.get(a.id);
      const rb = resumen.get(b.id);
      if (ra && rb) return rb.ultimo.at.localeCompare(ra.ultimo.at);
      if (ra || rb) return ra ? -1 : 1;
      return movilDe(a).localeCompare(movilDe(b), 'es', { numeric: true });
    });
  }, [drivers, resumen, buscar, elegido]);

  const conductor = drivers.find((d) => d.id === elegido) ?? null;

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto p-3 md:grid-cols-[19rem_minmax(0,1fr)] md:overflow-visible md:p-5">
      <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
        <div className="space-y-2 border-b border-line p-3">
          <Button className="w-full" icon={<Megaphone className="size-4" />} onClick={() => setATodos(true)}>
            Mensaje a varios
          </Button>
          <label className="flex items-center gap-2 rounded-md border border-line bg-surface-sunk px-2.5 py-1.5">
            <Search className="size-4 shrink-0 text-ink-muted" />
            <input
              value={buscar}
              onChange={(e) => setBuscar(e.target.value)}
              placeholder="Buscar móvil o conductor"
              aria-label="Buscar móvil o conductor"
              className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-muted"
            />
          </label>
        </div>
        {lista.isError && !lista.data ? (
          <p className="flex items-center justify-between gap-2 border-b border-line px-3 py-2 text-caption text-danger">
            No se pudieron cargar las conversaciones.
            <Button size="sm" loading={lista.isFetching} onClick={() => void lista.refetch()}>
              Reintentar
            </Button>
          </p>
        ) : null}
        <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
          {filas.length === 0 ? (
            <li className="px-3 py-4 text-caption text-ink-muted">
              {buscar ? 'Ningún conductor coincide.' : 'No hay conversaciones ni conductores en turno. Busque un conductor para escribirle.'}
            </li>
          ) : (
            filas.map((d) => {
              const r = resumen.get(d.id);
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => setParams({ c: d.id })}
                    className={cn('flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-surface-sunk', d.id === elegido && 'bg-surface-sunk')}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="tnum shrink-0 text-base font-semibold text-ink">{movilDe(d)}</span>
                        <span className="truncate text-caption text-ink-secondary">{d.name}</span>
                      </span>
                      <span className={cn('block truncate text-caption', r?.sinLeer ? 'font-medium text-ink' : 'text-ink-muted')}>
                        {r ? `${r.ultimo.de === 'oficina' ? 'Oficina: ' : ''}${r.ultimo.texto}` : DRIVER_STATUS_LABEL[d.status]}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-1">
                      {r ? <span className="tnum text-micro text-ink-muted">{hora(r.ultimo.at)}</span> : null}
                      {r?.sinLeer ? (
                        <span className="tnum rounded-full bg-brand px-1.5 text-micro font-semibold text-on-brand" aria-label={`${r.sinLeer} sin leer`}>
                          {r.sinLeer}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </aside>

      <section className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
        {conductor ? (
          <Charla key={conductor.id} conductor={conductor} />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={<MessageSquare className="size-4" />}
              title="Elija un conductor"
              description="A la izquierda están las conversaciones y los conductores en turno. Los mensajes se guardan 90 días."
            />
          </div>
        )}
      </section>

      <ParaTodos open={aTodos} onClose={() => setATodos(false)} />
    </div>
  );
}

/* ------------------------------------------------------------ conversación */

type Linea =
  | { clase: 'mensaje'; at: string; m: Mensaje }
  | { clase: 'turno'; at: string; id: string; texto: string; ajeno: boolean };

function lineasDe(c: Conversacion): Linea[] {
  const lineas: Linea[] = c.mensajes.map((m) => ({ clase: 'mensaje', at: m.enviadoEn, m }));
  for (const t of c.turnos) {
    lineas.push({ clase: 'turno', at: t.startedAt, id: `i${t.id}`, texto: 'Inició turno', ajeno: false });
    if (t.endedAt) {
      const minutos = Math.round((Date.parse(t.endedAt) - Date.parse(t.startedAt)) / 60_000);
      const texto = textoDelCierre(t.cierre, minutos);
      lineas.push({ clase: 'turno', at: t.endedAt, id: `c${t.id}`, texto: texto.charAt(0).toUpperCase() + texto.slice(1), ajeno: cierreAjeno(t.cierre) });
    }
  }
  return lineas.sort((a, b) => a.at.localeCompare(b.at));
}

/** Lo que se dejó a medio escribir a cada conductor, mientras el panel siga abierto (24/12/2026). */
const borradores = new Map<string, string>();

function Charla({ conductor }: { conductor: Driver }) {
  const toast = useToast();
  const qc = useQueryClient();
  const consulta = useConversacion(conductor.id);
  const [texto, setTexto] = useState(() => borradores.get(conductor.id) ?? '');
  useEffect(() => {
    if (texto) borradores.set(conductor.id, texto);
    else borradores.delete(conductor.id);
  }, [texto, conductor.id]);
  const [enviando, setEnviando] = useState(false);
  const fin = useRef<HTMLDivElement>(null);
  const lineas = useMemo(() => (consulta.data ? lineasDe(consulta.data) : []), [consulta.data]);

  // Lo que el conductor escribió queda leído al verlo aquí.
  const sinLeer = consulta.data?.mensajes.filter((m) => m.de === 'conductor' && !m.leidoEn).length ?? 0;
  // Solo con la ventana a la vista (03/12/2026): con el panel detrás de otra
  // ventana, el mensaje quedaba leído sin que nadie lo viera.
  useEffect(() => {
    if (sinLeer === 0) return;
    const revisar = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) {
        void marcarLeida(conductor.id).catch(() => undefined);
      }
    };
    revisar();
    document.addEventListener('visibilitychange', revisar);
    window.addEventListener('focus', revisar);
    return () => {
      document.removeEventListener('visibilitychange', revisar);
      window.removeEventListener('focus', revisar);
    };
  }, [sinLeer, conductor.id]);

  const ultima = lineas.at(-1);
  const ultimaLinea = ultima ? (ultima.clase === 'mensaje' ? ultima.m.id : ultima.id) : '';
  useEffect(() => {
    fin.current?.scrollIntoView({ block: 'end' });
    // Por la última línea, no por cuántas hay: al llegar al tope el total ya no cambia.
  }, [ultimaLinea]);

  /*
   * El mismo envío mientras no salga bien o no cambie el texto (03/12/2026),
   * como en `ParaTodos`: un reintento tras perder la respuesta no duplica el
   * mensaje. La referencia `enviandoYa` corta el doble Enter, que llega antes
   * de que `enviando` se pinte.
   */
  const idDelEnvio = useRef<{ id: string; driverId: string; texto: string } | null>(null);
  const enviandoYa = useRef(false);

  const enviar = (evento: FormEvent) => {
    evento.preventDefault();
    const limpio = texto.trim();
    if (!limpio || enviando || enviandoYa.current) return;
    enviandoYa.current = true;
    setEnviando(true);
    const previo = idDelEnvio.current;
    const envio =
      previo && previo.driverId === conductor.id && previo.texto === limpio
        ? previo
        : { id: nuevoIdDeEnvio(), driverId: conductor.id, texto: limpio };
    idDelEnvio.current = envio;
    enviarMensaje(conductor.id, limpio, envio.id)
      .then(() => {
        idDelEnvio.current = null;
        // Lo que se empezó a escribir mientras salía se conserva.
        setTexto((actual) => (actual.trim() === limpio ? '' : actual.startsWith(texto) ? actual.slice(texto.length).trimStart() : actual));
        return qc.invalidateQueries({ queryKey: ['mensajes'] });
      })
      .catch((error: unknown) =>
        toast.push({
          tone: 'critical',
          title: 'El mensaje no salió',
          description: error instanceof ApiError ? error.message : 'Revise la conexión e intente de nuevo.',
        }),
      )
      .finally(() => {
        enviandoYa.current = false;
        setEnviando(false);
      });
  };

  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <h2 className="text-base font-semibold text-ink">
          {movilDe(conductor)} · {conductor.name}
        </h2>
        <StatusPill tone={DRIVER_STATUS_TONE[conductor.status]}>{DRIVER_STATUS_LABEL[conductor.status]}</StatusPill>
      </header>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {consulta.isLoading ? (
          <p className="text-base text-ink-muted">Cargando…</p>
        ) : consulta.isError && !consulta.data ? (
          <p className="text-base text-danger">No se pudo cargar la conversación.</p>
        ) : lineas.length === 0 ? (
          <p className="text-base text-ink-muted">Todavía no hay mensajes con este conductor.</p>
        ) : (
          lineas.map((l) =>
            l.clase === 'turno' ? (
              <p key={l.id} className={cn('text-center text-micro', l.ajeno ? 'tone-warning font-medium text-[var(--tone-ink)]' : 'text-ink-muted')}>
                {l.texto} · <span className="tnum">{hora(l.at)}</span>
              </p>
            ) : (
              <Globo key={l.m.id} m={l.m} />
            ),
          )
        )}
        <div ref={fin} />
      </div>

      <form onSubmit={enviar} className="flex items-end gap-2 border-t border-line p-3">
        <Textarea
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) enviar(e);
          }}
          rows={2}
          maxLength={MENSAJE_MAX}
          placeholder={`Escriba un mensaje para ${movilDe(conductor)}`}
          aria-label="Mensaje"
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="primary" icon={<Send className="size-4" />} loading={enviando} disabled={!texto.trim()}>
          Enviar
        </Button>
      </form>
      {conductor.status === 'OFF_SHIFT' ? (
        <p className="border-t border-line px-4 py-1.5 text-micro text-ink-muted">
          Está fuera de turno: el mensaje le queda guardado y lo ve al abrir la aplicación. No puede responder hasta que abra turno.
        </p>
      ) : null}
    </>
  );
}

function Globo({ m }: { m: Mensaje }) {
  const deLaOficina = m.de === 'oficina';
  return (
    <div className={cn('flex', deLaOficina ? 'justify-start' : 'justify-end')}>
      <div className={cn('max-w-[75%] rounded-lg px-3 py-1.5', deLaOficina ? 'bg-surface-sunk' : 'bg-[var(--brand-tint)]')}>
        <p className="whitespace-pre-wrap break-words text-base text-ink">{m.texto}</p>
        <p className="tnum mt-0.5 flex flex-wrap items-center gap-x-1 text-micro text-ink-muted">
          {deLaOficina ? (
            <>
              <span>
                Oficina{m.autor ? ` (${m.autor})` : ''}
                {m.aTodos ? ' · a todos' : ''} · {hora(m.enviadoEn)} ·
              </span>
              {m.leidoEn ? (
                <span className="flex items-center gap-0.5 font-medium text-[var(--estado-en-camino-ink)]">
                  Leído {hora(m.leidoEn)} <CheckCheck className="size-3.5" />
                </span>
              ) : m.entregadoEn ? (
                <span className="flex items-center gap-0.5">
                  Entregado <CheckCheck className="size-3.5" />
                </span>
              ) : (
                <span className="flex items-center gap-0.5">
                  Enviado, sin entregar <Check className="size-3.5" />
                </span>
              )}
            </>
          ) : (
            <span>
              {hora(m.enviadoEn)}
              {m.rapida ? ' · respuesta rápida' : ''}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ a todos */

/**
 * Un mensaje a varios conductores (06/12/2026): a todos los de la empresa o
 * solo a los que están en turno, y abajo los envíos anteriores con cuántos lo
 * leyeron. Antes solo se podía a los que estaban en turno.
 */
function ParaTodos({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const resumen = useDifusiones(open);
  const [texto, setTexto] = useState('');
  const [para, setPara] = useState<DestinoDeDifusion>('todos');
  const [enviando, setEnviando] = useState(false);
  // El mismo envío mientras no salga bien o no cambie el texto: un reintento no duplica.
  const idDelEnvio = useRef<string | null>(null);

  const cuantos = resumen.data ? (para === 'todos' ? resumen.data.todos : resumen.data.enTurno) : null;
  const conductores = (n: number) => `${n} ${n === 1 ? 'conductor' : 'conductores'}`;

  const enviar = () => {
    const limpio = texto.trim();
    if (!limpio || enviando) return;
    setEnviando(true);
    idDelEnvio.current ??= nuevoIdDeEnvio();
    enviarATodos(limpio, idDelEnvio.current, para)
      .then((r) => {
        idDelEnvio.current = null;
        toast.push({
          tone: r.enviados > 0 ? 'positive' : 'warning',
          title:
            r.enviados > 0
              ? `Mensaje enviado a ${conductores(r.enviados)}`
              : para === 'todos'
                ? 'No hay conductores a quién enviarlo'
                : 'No hay conductores en turno',
        });
        setTexto('');
        onClose();
        return qc.invalidateQueries({ queryKey: ['mensajes'] });
      })
      .catch((error: unknown) =>
        toast.push({ tone: 'critical', title: 'El mensaje no salió', description: error instanceof ApiError ? error.message : 'Intente de nuevo.' }),
      )
      .finally(() => setEnviando(false));
  };

  const opciones: { clave: DestinoDeDifusion; titulo: string; nota: string }[] = [
    {
      clave: 'todos',
      titulo: 'Todos los conductores',
      nota: resumen.data
        ? `${conductores(resumen.data.todos)}. Quien no está en turno recibe el aviso en el teléfono y lo ve al abrir la app.`
        : 'Contando…',
    },
    {
      clave: 'enTurno',
      titulo: 'Solo los que están en turno',
      nota: resumen.data ? `${resumen.data.enTurno} ahora mismo.` : 'Contando…',
    },
  ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Mensaje a varios conductores"
      subtitle="A cada uno le llega en su conversación y le responde solo a la oficina."
      footer={
        <>
          <Button onClick={onClose}>Cancelar</Button>
          <Button variant="primary" loading={enviando} disabled={!texto.trim() || cuantos === 0} onClick={enviar}>
            {cuantos ? `Enviar a ${conductores(cuantos)}` : 'Enviar'}
          </Button>
        </>
      }
    >
      <p className="mb-1 text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">¿A quiénes?</p>
      <div className="mb-3 grid gap-2 sm:grid-cols-2">
        {opciones.map((o) => (
          <button
            key={o.clave}
            type="button"
            aria-pressed={para === o.clave}
            onClick={() => {
              setPara(o.clave);
              idDelEnvio.current = null;
            }}
            className={cn(
              'rounded-md border-2 px-3 py-2 text-left',
              para === o.clave ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink hover:border-line-strong',
            )}
          >
            <span className="block text-base font-semibold">{o.titulo}</span>
            <span className={cn('block text-caption', para === o.clave ? 'text-on-ink-muted' : 'text-ink-muted')}>{o.nota}</span>
          </button>
        ))}
      </div>
      <Textarea
        value={texto}
        onChange={(e) => {
          setTexto(e.target.value);
          idDelEnvio.current = null;
        }}
        rows={4}
        maxLength={MENSAJE_MAX}
        placeholder="Ej.: Hay retén en la salida a Duitama."
        aria-label="Mensaje para varios conductores"
        className="w-full"
      />
      <p className="mt-1 text-micro text-ink-muted">Queda en la auditoría quién lo envió.</p>

      {resumen.data?.envios.length ? (
        <div className="mt-4 border-t border-line pt-3">
          <p className="mb-1 text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Enviados antes</p>
          <ul className="divide-y divide-line">
            {resumen.data.envios.map((e) => (
              <li key={e.id} className="flex items-baseline gap-3 py-1.5">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base text-ink" title={e.texto}>
                    «{e.texto}»
                  </span>
                  <span className="block text-micro text-ink-muted">
                    {hora(e.enviadoEn)}
                    {e.autor ? ` · ${e.autor}` : ''}
                  </span>
                </span>
                <span className="tnum shrink-0 text-caption text-ink-secondary">
                  Leído {e.leidos} de {e.total}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Modal>
  );
}
