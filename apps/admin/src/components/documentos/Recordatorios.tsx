import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { AlertTriangle, Check, ChevronDown, Eye, Search } from 'lucide-react';
import { formatRelative } from '@tax/shared';
import { Button, EmptyState, Input, cn, useToast } from '@tax/ui';
import { ApiError } from '../../api/client';
import { guardarValor, useRefrescarDocumentos, type Agenda, type ItemDeAgenda } from '../../api/documentos';
import { paraBuscar, sinSeparar } from '../../api/texto';
import { EntradaDeFecha, fechaValida } from '../FichaPiezas';
import { claseDeFecha, fechaCorta } from '../Papeles';
import { usePuede } from '../../api/queries';

/**
 * Recordatorios: lo que vence pronto, que es lo que importa (29/11/2026).
 *
 * La sección existe para prevenir: que el documento se renueve antes de
 * vencer. Por eso lo primero es un calendario de los próximos días y la
 * agenda por semana; lo ya vencido —lo que pasa cuando el recordatorio
 * falló— va al final y plegado.
 *
 * Cada fila dice si el aviso le llegó al conductor. Al que no le llega
 * —nunca ha entrado a la aplicación— hay que llamarlo: ese es el dato que
 * la oficina no tenía.
 */

const DIAS = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];

function etiquetaDeDias(dias: number): string {
  if (dias < 0) return dias === -1 ? 'Ayer' : `Hace ${-dias} d`;
  if (dias === 0) return 'Hoy';
  if (dias === 1) return 'Mañana';
  return `${dias} días`;
}

/** Más intenso entre más cerca: dorado claro, medio y fuerte; rojo si ya venció. */
function claseDeCuenta(dias: number): string {
  if (dias < 0) return 'bg-danger-fill text-white';
  if (dias <= 1) return 'bg-brand-strong text-white';
  if (dias <= 7) return 'bg-[var(--brand-line)] text-ink';
  return 'bg-[var(--brand-tint)] text-brand-ink';
}

const llaveDe = (i: ItemDeAgenda) => `${i.entidad}|${i.id}|${i.clave}`;

export function Recordatorios({ agenda, editable }: { agenda: Agenda; editable: boolean }) {
  const [buscado, setBuscado] = useState('');
  const [documento, setDocumento] = useState('');
  const [dia, setDia] = useState<number | null>(null);
  const [abierta, setAbierta] = useState<string | null>(null);
  const [verVencidos, setVerVencidos] = useState(false);

  const documentos = useMemo(() => [...new Map(agenda.items.map((i) => [i.clave, i.documento])).entries()], [agenda.items]);

  const filtrados = useMemo(() => {
    const aguja = paraBuscar(buscado);
    return agenda.items.filter(
      (i) =>
        (!documento || i.clave === documento) &&
        (dia === null || i.dias === dia) &&
        (!aguja ||
          paraBuscar(i.nombre).includes(aguja) ||
          paraBuscar(i.detalle).includes(aguja) ||
          (i.movil ?? '').includes(aguja) ||
          sinSeparar(i.placa ?? '').includes(sinSeparar(aguja))),
    );
  }, [agenda.items, buscado, documento, dia]);

  // Los próximos 14 días, con cuántos documentos vence cada uno. Sin pasar del
  // aviso más largo: más allá la agenda no trae nada y salían días vacíos.
  const diasDelCalendario = Math.min(14, agenda.ventana + 1);
  const calendario = useMemo(() => {
    const base = new Date(`${agenda.hoy}T12:00:00Z`);
    return Array.from({ length: diasDelCalendario }, (_, n) => {
      const f = new Date(base.getTime() + n * 86_400_000);
      return {
        dias: n,
        letra: n === 0 ? 'Hoy' : `${DIAS[f.getUTCDay()]} ${f.getUTCDate()}`,
        cuantos: agenda.items.filter((i) => i.dias === n && (!documento || i.clave === documento)).length,
      };
    });
  }, [agenda.hoy, agenda.items, documento, diasDelCalendario]);

  const grupos = [
    { clave: 'semana', titulo: 'Esta semana', items: filtrados.filter((i) => i.dias >= 0 && i.dias <= 7) },
    { clave: 'proxima', titulo: 'La próxima semana', items: filtrados.filter((i) => i.dias >= 8 && i.dias <= 14) },
    { clave: 'despues', titulo: `Más adelante, hasta ${agenda.ventana} días`, items: filtrados.filter((i) => i.dias > 14) },
  ];
  const vencidos = filtrados.filter((i) => i.dias < 0);

  return (
    <div className="space-y-3">
      <div>
        <p className="mb-1.5 text-caption text-ink-muted">
          Vencen en los próximos {diasDelCalendario} días · toque un día para ver solo ese
          {dia !== null ? (
            <button type="button" onClick={() => setDia(null)} className="ml-2 font-medium text-ink underline underline-offset-2">
              ver todos
            </button>
          ) : null}
        </p>
        <div className="flex gap-1">
          {calendario.map((c) => (
            <button
              key={c.dias}
              type="button"
              onClick={() => setDia(dia === c.dias ? null : c.dias)}
              aria-pressed={dia === c.dias}
              className={cn(
                'min-w-0 flex-1 rounded-md border px-1 py-1.5 text-center transition-colors duration-150',
                dia === c.dias
                  ? 'border-ink bg-ink text-on-ink'
                  : c.cuantos >= 4
                    ? 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-ink hover:border-ink'
                    : 'border-line bg-surface text-ink hover:border-line-strong',
              )}
            >
              <span className={cn('block truncate text-micro', dia === c.dias ? 'text-on-ink-muted' : 'text-ink-muted')}>{c.letra}</span>
              <span className={cn('tnum block text-lg font-semibold leading-tight', c.cuantos === 0 && dia !== c.dias && 'text-line-strong')}>
                {c.cuantos || '·'}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
          <Input value={buscado} onChange={(e) => setBuscado(e.target.value)} placeholder="Móvil, nombre, placa o código…" className="pl-8" aria-label="Buscar" />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[['', 'Todos'] as [string, string], ...documentos].map(([clave, nombre]) => (
            <button
              key={clave || 'todos'}
              type="button"
              onClick={() => setDocumento(clave)}
              aria-pressed={documento === clave}
              className={cn(
                'h-9 rounded-full border px-3 text-base',
                documento === clave ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink-secondary hover:border-line-strong',
              )}
            >
              {nombre}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
        {grupos.every((g) => g.items.length === 0) && vencidos.length === 0 ? (
          <EmptyState
            icon={<Check className="size-4" strokeWidth={3} />}
            tone="positive"
            title="Nada por vencer"
            description={`Ningún documento vence en los próximos ${agenda.ventana} días con estos filtros.`}
          />
        ) : null}

        {grupos.map((g) =>
          g.items.length === 0 ? null : (
            <section key={g.clave}>
              <h3 className="flex items-center justify-between gap-3 border-b border-line bg-surface-sunk px-4 py-2 text-base font-semibold text-ink">
                <span>
                  {g.titulo} <span className="tnum font-normal text-ink-muted">· {g.items.length}</span>
                </span>
              </h3>
              {g.items.map((i) => (
                <Fila
                  key={llaveDe(i)}
                  item={i}
                  ventana={agenda.ventana}
                  editable={editable}
                  abierta={abierta === llaveDe(i)}
                  onAbrir={() => setAbierta(abierta === llaveDe(i) ? null : llaveDe(i))}
                />
              ))}
            </section>
          ),
        )}

        {vencidos.length > 0 ? (
          <section className="tone-critical">
            <button
              type="button"
              onClick={() => setVerVencidos((v) => !v)}
              aria-expanded={verVencidos}
              className="flex w-full items-center justify-between gap-3 bg-[var(--tone-bg)] px-4 py-2.5 text-left text-base font-semibold text-[var(--tone-ink)]"
            >
              <span>
                Ya vencidos <span className="tnum font-normal">· {vencidos.length}</span>
                <span className="ml-2 font-normal">
                  · {agenda.reglas.bloqueo ? 'el bloqueo está activado: los que bloquean no pueden trabajar' : 'el bloqueo está apagado'}
                </span>
              </span>
              <ChevronDown className={cn('size-5 shrink-0 transition-transform', verVencidos && 'rotate-180')} />
            </button>
            {verVencidos
              ? vencidos.map((i) => (
                  <Fila
                    key={llaveDe(i)}
                    item={i}
                    ventana={agenda.ventana}
                    editable={editable}
                    abierta={abierta === llaveDe(i)}
                    onAbrir={() => setAbierta(abierta === llaveDe(i) ? null : llaveDe(i))}
                  />
                ))
              : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function Fila({
  item,
  ventana,
  editable,
  abierta,
  onAbrir,
}: {
  item: ItemDeAgenda;
  ventana: number;
  editable: boolean;
  abierta: boolean;
  onAbrir: () => void;
}) {
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  // «Abrir su ficha» es de Flota: sin ese permiso no se ofrece (03/12/2026).
  const verFicha = usePuede()('flota.ver');
  const [fecha, setFecha] = useState(item.venceEl);
  const [numero, setNumero] = useState(item.numero ?? '');
  const [guardando, setGuardando] = useState(false);
  // Otra persona la cambió con la fila abierta: se parte de lo nuevo (24/12/2026).
  useEffect(() => {
    setFecha(item.venceEl);
    setNumero(item.numero ?? '');
  }, [item.venceEl, item.numero]);
  const cambio = fecha !== item.venceEl || numero !== (item.numero ?? '');
  // «Ya lo renovó» siempre lleva fecha (15/12/2026): vacía, borraba el vencimiento y dejaba de avisar.
  const fechaLista = fecha !== '' && fechaValida(fecha);

  const guardar = async () => {
    setGuardando(true);
    try {
      await guardarValor({
        entidad: item.entidad,
        de: item.id,
        clave: item.clave,
        ...(fecha !== item.venceEl ? { venceEl: fecha || null } : {}),
        ...(numero !== (item.numero ?? '') ? { numero: numero.trim() || null } : {}),
      });
      toast.push({ tone: 'positive', title: `${item.documento} actualizado`, description: `${item.placa ?? item.nombre} · vence ${fechaCorta(fecha)}` });
      await refrescar();
    } catch (causa) {
      toast.push({ tone: 'critical', title: 'No se pudo guardar', description: causa instanceof ApiError ? causa.message : undefined });
    } finally {
      setGuardando(false);
    }
  };

  // A quién le llegó: si lo vio, cuántas veces se le mostró, o por qué no le llega.
  const aviso = !item.conAplicacion ? (
    <span className="flex items-center gap-1.5 font-medium text-danger">
      <AlertTriangle className="size-3.5 shrink-0" />
      No le llega: {item.entidad === 'vehiculo' ? 'nadie que lo maneje ha entrado a la aplicación' : 'no ha entrado a la aplicación'}
    </span>
  ) : item.visto ? (
    <span className="flex items-center gap-1.5 text-ink">
      <Eye className="size-3.5 shrink-0" />
      Lo vio {formatRelative(item.visto)}
    </span>
  ) : item.avisos > 0 ? (
    <span className="text-ink-secondary">
      Se le mostró {item.avisos} {item.avisos === 1 ? 'vez' : 'veces'}
      {item.ultimoAviso ? ` · la última ${formatRelative(item.ultimoAviso)}` : ''}, no lo ha cerrado
    </span>
  ) : (
    <span className="text-ink-muted">Le sale al abrir la aplicación</span>
  );

  return (
    <div className={cn('border-b border-line last:border-b-0', abierta && 'bg-accent-soft/40')}>
      <button type="button" onClick={onAbrir} aria-expanded={abierta} className="grid w-full grid-cols-[4.5rem_3rem_minmax(0,1fr)_1.25rem] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-surface-sunk md:grid-cols-[5rem_3.5rem_minmax(0,1.3fr)_9rem_minmax(0,1.4fr)_1.25rem]">
        <span className={cn('tnum rounded-md px-1.5 py-1 text-center text-caption font-semibold', claseDeCuenta(item.dias))}>
          {etiquetaDeDias(item.dias)}
        </span>
        <span>
          {item.movil ? <span className="tnum rounded bg-ink px-1.5 py-0.5 text-caption font-semibold text-on-ink">{item.movil}</span> : null}
        </span>
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 truncate text-base text-ink">
            {item.entidad === 'vehiculo' && item.placa ? (
              <span className="tnum shrink-0 rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-caption">{item.placa}</span>
            ) : null}
            <span className="truncate">{item.nombre}</span>
          </span>
          <span className="block truncate text-micro text-ink-muted">
            {item.detalle}
            {item.enTurno ? <span className="font-medium text-[var(--t-positive-ink)]"> · en turno ahora</span> : null}
            {item.excepcionHasta ? ' · habilitado por excepción' : ''}
          </span>
        </span>
        <span className="order-last col-span-full min-w-0 md:order-none md:col-span-1">
          <span className="block truncate text-base text-ink">{item.documento}</span>
          <span className="tnum block text-micro text-ink-muted">
            {fechaCorta(item.venceEl)}
            {item.dias < -365 ? <span className="text-brand-ink"> · ¿fecha vieja?</span> : null}
          </span>
        </span>
        <span className="order-last col-span-full min-w-0 text-caption md:order-none md:col-span-1 md:truncate">{aviso}</span>
        <ChevronDown className={cn('size-4 text-ink-muted transition-transform', abierta && 'rotate-180')} />
      </button>

      {abierta ? (
        <div className="flex flex-wrap items-end gap-3 px-4 pb-3 md:pl-[9.75rem]">
          {editable ? (
            <>
              <label className="block">
                <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Vence (fecha nueva)</span>
                <EntradaDeFecha valor={fecha} onCambiar={setFecha} etiqueta="Vence (fecha nueva)" className={cn('h-10 w-44', claseDeFecha(fechaValida(fecha) ? fecha : '', ventana))} />
              </label>
              <label className="block">
                <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Número (opcional)</span>
                <Input value={numero} maxLength={40} onChange={(e) => setNumero(e.target.value)} className="tnum h-10 w-44 font-mono" />
              </label>
              <Button variant="primary" disabled={!cambio || !fechaLista} loading={guardando} onClick={() => void guardar()}>
                Guardar: ya lo renovó
              </Button>
            </>
          ) : null}
          {verFicha ? (
            <Link
              to={item.entidad === 'vehiculo' ? `/vehiculos/${item.id}` : `/conductores/${item.id}`}
              className="inline-flex h-10 items-center rounded-md border border-line bg-surface px-3 text-base text-ink hover:border-line-strong"
            >
              Abrir su ficha
            </Link>
          ) : null}
          {item.celular ? <span className="tnum pb-2.5 font-mono text-caption text-ink-muted">Celular {item.celular.replace(/^\+57/, '')}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
