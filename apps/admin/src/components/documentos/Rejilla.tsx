import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Check, Search } from 'lucide-react';
import { EmptyState, Input, Segmented, cn, useToast } from '@tax/ui';
import { ApiError } from '../../api/client';
import {
  guardarValor,
  leerFecha,
  useRefrescarDocumentos,
  useRejilla,
  type Entidad,
  type FilaDeRejilla,
} from '../../api/documentos';
import { estadoDeFecha, fechaCorta } from '../Papeles';
import { usePuede } from '../../api/queries';

/**
 * Llenar fechas, como en una hoja de cálculo (29/11/2026).
 *
 * Una fila por vehículo (o por conductor) y una columna por documento. Se
 * escribe la fecha y se pasa con Tab o Enter: se guarda sola, sin botón ni
 * ventanas. Acepta la fecha como la digiten —`150327`, `15/3/27`—, y pegar
 * una columna entera copiada de Excel.
 *
 * Es por donde se pone al día una flota de cientos de carros: digitarlo
 * ficha por ficha no es realista.
 */

const TOPE = 150;

export function Rejilla({ editable }: { editable: boolean }) {
  const [entidad, setEntidad] = useState<Entidad>('vehiculo');
  const [ver, setVer] = useState<'pendientes' | 'todos'>('pendientes');
  const [buscado, setBuscado] = useState('');
  const { data, isLoading, isError } = useRejilla(entidad);
  // Sin permiso de ver Flota, el nombre no lleva a la ficha (03/12/2026).
  const verFicha = usePuede()('flota.ver');

  const filas = useMemo(() => {
    if (!data) return [];
    const aguja = buscado.trim().toLowerCase().replace(/\s+/g, '');
    return data.filas.filter((f) => {
      const coincide =
        !aguja ||
        (f.movil ?? '').includes(aguja) ||
        (f.placa ?? '').toLowerCase().includes(aguja) ||
        f.nombre.toLowerCase().replace(/\s+/g, '').includes(aguja) ||
        f.detalle.toLowerCase().replace(/\s+/g, '').includes(aguja);
      if (!coincide) return false;
      if (ver === 'todos' || aguja) return true;
      // Pendiente: le falta alguna fecha, o tiene algo vencido o por vencer.
      return data.tipos.some((t) => estadoDeFecha(f.docs[t.clave]?.venceEl, data.ventana).estado !== 'al-dia');
    });
  }, [data, buscado, ver]);

  const pendientes = useMemo(
    () => (data ? data.filas.filter((f) => data.tipos.some((t) => estadoDeFecha(f.docs[t.clave]?.venceEl, data.ventana).estado !== 'al-dia')).length : 0),
    [data],
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={entidad}
          onChange={(v: Entidad) => setEntidad(v)}
          options={[
            { value: 'vehiculo', label: 'Vehículos' },
            { value: 'conductor', label: 'Conductores' },
          ]}
        />
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
          <Input
            value={buscado}
            onChange={(e) => setBuscado(e.target.value)}
            placeholder={entidad === 'vehiculo' ? 'Móvil o placa…' : 'Móvil, nombre o código…'}
            className="pl-8"
            aria-label="Buscar"
          />
        </div>
        <Segmented
          value={ver}
          onChange={(v: 'pendientes' | 'todos') => setVer(v)}
          options={[
            { value: 'pendientes', label: 'Con algo pendiente', count: pendientes },
            { value: 'todos', label: 'Todos', count: data?.filas.length },
          ]}
        />
      </div>

      {isLoading ? (
        <p className="text-base text-ink-muted">Cargando…</p>
      ) : isError || !data ? (
        <EmptyState icon={<Search className="size-4" />} title="No se pudo cargar" description="Revise la conexión y vuelva a intentarlo." />
      ) : filas.length === 0 ? (
        <div className="rounded-lg border border-line bg-surface">
          <EmptyState
            icon={<Check className="size-4" strokeWidth={3} />}
            tone="positive"
            title={buscado ? 'Nada coincide' : 'Todo al día'}
            description={buscado ? 'Limpie la búsqueda.' : 'No queda ninguno con fechas pendientes. Para verlos igual, elija «Todos».'}
          />
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-base">
                <thead className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.05em] text-ink-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">Móvil</th>
                    <th className="px-3 py-2 font-medium">{entidad === 'vehiculo' ? 'Vehículo' : 'Conductor'}</th>
                    {data.tipos.map((t) => (
                      <th key={t.clave} className="px-2 py-2 font-medium" title={t.bloquea ? 'Vencido, bloquea' : 'Avisa, no bloquea'}>
                        {t.nombre}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filas.slice(0, TOPE).map((f, indice) => (
                    <tr key={f.id} className="border-b border-line last:border-0">
                      <td className="px-3 py-1.5">
                        {f.movil ? <span className="tnum rounded bg-ink px-1.5 py-0.5 text-caption font-semibold text-on-ink">{f.movil}</span> : <span className="text-ink-muted">—</span>}
                      </td>
                      <td className="max-w-60 px-3 py-1.5">
                        {/* Sin `flota.ver`, texto sin enlace (03/12/2026): antes era un
                            enlace apagado con CSS que aún se abría con clic derecho. */}
                        {verFicha ? (
                          <Link
                            to={entidad === 'vehiculo' ? `/flota/vehiculo/${f.id}` : `/flota/conductor/${f.id}`}
                            className="flex items-center gap-1.5 truncate text-ink hover:underline"
                            tabIndex={-1}
                          >
                            {entidad === 'vehiculo' && f.placa ? (
                              <span className="tnum shrink-0 rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-caption">{f.placa}</span>
                            ) : null}
                            <span className="truncate">{f.nombre}</span>
                          </Link>
                        ) : (
                          <span className="flex items-center gap-1.5 truncate text-ink">
                            {entidad === 'vehiculo' && f.placa ? (
                              <span className="tnum shrink-0 rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-caption">{f.placa}</span>
                            ) : null}
                            <span className="truncate">{f.nombre}</span>
                          </span>
                        )}
                        <span className="block truncate text-micro text-ink-muted">
                          {f.detalle}
                          {f.excepcionHasta ? ' · habilitado por excepción' : ''}
                        </span>
                      </td>
                      {data.tipos.map((t, columna) => (
                        <td key={t.clave} className="px-1 py-1">
                          <Casilla
                            entidad={entidad}
                            fila={f}
                            clave={t.clave}
                            nombre={t.nombre}
                            ventana={data.ventana}
                            editable={editable}
                            posicion={`${indice}-${columna}`}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <p className="text-caption text-ink-muted">
            {filas.length > TOPE ? `Se muestran ${TOPE} de ${filas.length}: use el buscador para llegar a los demás. ` : `${filas.length} ${filas.length === 1 ? 'fila' : 'filas'}. `}
            {editable
              ? 'Escriba la fecha y pase con Tab o Enter: se guarda sola. Acepta 150327, 15/3/27 o pegar una columna desde Excel.'
              : 'Para cambiar las fechas hace falta el permiso «Gestionar conductores».'}
          </p>
        </>
      )}
    </div>
  );
}

const CLASE: Record<string, string> = {
  'al-dia': 'border-transparent bg-transparent',
  'por-vencer': 'border-[var(--brand-line)] bg-[var(--brand-tint)]',
  vencido: 'border-[var(--danger-line)] bg-[var(--danger-tint)] text-danger',
  'sin-fecha': 'border-dashed border-line-strong bg-transparent',
};

/** Una fecha de la rejilla: se escribe, se sale de la casilla y queda guardada. */
function Casilla({
  entidad,
  fila,
  clave,
  nombre,
  ventana,
  editable,
  posicion,
}: {
  entidad: Entidad;
  fila: FilaDeRejilla;
  clave: string;
  nombre: string;
  ventana: number;
  editable: boolean;
  posicion: string;
}) {
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  const guardada = fila.docs[clave]?.venceEl ?? '';
  const [texto, setTexto] = useState(fechaCorta(guardada));
  const [estado, setEstado] = useState<'quieta' | 'guardando' | 'guardada' | 'error'>('quieta');
  const enfocada = useRef(false);

  // Si la fecha cambia por fuera —otra pestaña, una carga—, la casilla la sigue, salvo mientras se escribe en ella.
  useEffect(() => {
    if (!enfocada.current) setTexto(fechaCorta(guardada));
  }, [guardada]);

  const guardar = async (valor: string) => {
    const leida = leerFecha(valor);
    if (leida === null) {
      setEstado('error');
      return;
    }
    if (leida === guardada) {
      setTexto(fechaCorta(guardada));
      setEstado('quieta');
      return;
    }
    setEstado('guardando');
    try {
      await guardarValor({ entidad, de: fila.id, clave, venceEl: leida || null });
      setTexto(fechaCorta(leida));
      setEstado('guardada');
      void refrescar();
    } catch (causa) {
      setEstado('error');
      toast.push({ tone: 'critical', title: `No se guardó ${nombre}`, description: causa instanceof ApiError ? causa.message : undefined });
    }
  };

  const papeles = estadoDeFecha(estado === 'error' ? null : (leerFecha(texto) ?? null) || null, ventana).estado;

  if (!editable) {
    return <span className={cn('tnum block rounded-md border px-2 py-1.5 font-mono text-caption', CLASE[papeles])}>{texto || 'falta'}</span>;
  }

  /** Pasa a la casilla de abajo: así se llena una columna de corrido. */
  const bajar = () => {
    const [f, c] = posicion.split('-').map(Number);
    const siguiente = document.querySelector<HTMLInputElement>(`input[data-casilla="${f! + 1}-${c}"]`);
    siguiente?.focus();
    siguiente?.select();
  };

  return (
    <span className="relative block">
      <input
        data-casilla={posicion}
        value={texto}
        placeholder="falta"
        inputMode="numeric"
        autoComplete="off"
        aria-label={`${nombre} de ${fila.placa ?? fila.nombre}`}
        aria-invalid={estado === 'error'}
        onFocus={(e) => {
          enfocada.current = true;
          e.target.select();
        }}
        onChange={(e) => {
          setTexto(e.target.value);
          if (estado !== 'quieta') setEstado('quieta');
        }}
        onBlur={(e) => {
          enfocada.current = false;
          void guardar(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            bajar();
          } else if (e.key === 'Escape') {
            setTexto(fechaCorta(guardada));
            setEstado('quieta');
            (e.target as HTMLInputElement).blur();
          }
        }}
        onPaste={(e) => {
          // Una columna copiada de Excel: cada renglón va a la casilla de abajo.
          const renglones = e.clipboardData.getData('text').split(/\r?\n/).map((r) => r.trim());
          while (renglones.length && !renglones.at(-1)) renglones.pop();
          if (renglones.length <= 1) return;
          e.preventDefault();
          const [f, c] = posicion.split('-').map(Number);
          renglones.forEach((renglon, n) => {
            const casilla = document.querySelector<HTMLInputElement>(`input[data-casilla="${f! + n}-${c}"]`);
            if (!casilla || !renglon) return;
            // El valor se pone como si se hubiera escrito, para que React lo vea, y al salir se guarda.
            const fijar = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            fijar?.call(casilla, renglon.split('\t')[0]);
            casilla.dispatchEvent(new Event('input', { bubbles: true }));
            casilla.focus();
            casilla.blur();
          });
        }}
        className={cn(
          'tnum h-9 w-full min-w-[6.5rem] rounded-md border px-2 font-mono text-caption text-ink outline-none transition-colors duration-150',
          'placeholder:text-ink-muted focus:border-ink focus:bg-surface focus:ring-[3px] focus:ring-accent-soft',
          estado === 'error' ? 'border-danger-fill bg-[var(--danger-tint)]' : CLASE[papeles],
        )}
      />
      {estado === 'guardada' ? (
        <Check className="pointer-events-none absolute right-1.5 top-1/2 size-3.5 -translate-y-1/2 text-ink" strokeWidth={3} aria-label="Guardada" />
      ) : null}
      {estado === 'error' ? <span className="absolute left-0 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-danger-fill px-1.5 py-0.5 text-micro text-white">No es una fecha</span> : null}
    </span>
  );
}
