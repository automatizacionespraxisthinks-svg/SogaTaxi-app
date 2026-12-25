import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Check, Search } from 'lucide-react';
import { Button, EmptyState, Input, Segmented, cn, useToast } from '@tax/ui';
import { ApiError } from '../../api/client';
import {
  guardarValor,
  leerFecha,
  useRefrescarDocumentos,
  useRejilla,
  type Entidad,
  type FilaDeRejilla,
} from '../../api/documentos';
import { paraBuscar, sinSeparar } from '../../api/texto';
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

const esperar = (ms: number) => new Promise((listo) => setTimeout(listo, ms));

/** Guarda y, si el servidor pide ir más despacio, espera y repite (15/12/2026). */
async function guardarConCalma(entrada: Parameters<typeof guardarValor>[0]) {
  for (let intento = 0; ; intento += 1) {
    try {
      return await guardarValor(entrada);
    } catch (causa) {
      if (!(causa instanceof ApiError && causa.status === 429) || intento >= 5) throw causa;
      await esperar(15_000);
    }
  }
}

export function Rejilla({ editable }: { editable: boolean }) {
  const [entidad, setEntidad] = useState<Entidad>('vehiculo');
  const [ver, setVer] = useState<'pendientes' | 'todos'>('pendientes');
  const [buscado, setBuscado] = useState('');
  const { data, isLoading, refetch } = useRejilla(entidad);
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  /** Cuántas van de una columna pegada: se guardan por turnos y se refresca una sola vez. */
  const [pegando, setPegando] = useState<{ van: number; total: number } | null>(null);
  // Una sola lectura después de varias fechas seguidas: cada una releía toda la flota.
  const reloj = useRef<number | undefined>(undefined);
  const refrescarPronto = () => {
    window.clearTimeout(reloj.current);
    reloj.current = window.setTimeout(() => void refrescar(), 1200);
  };
  // Sin permiso de ver Flota, el nombre no lleva a la ficha (03/12/2026).
  const verFicha = usePuede()('flota.ver');

  const filas = useMemo(() => {
    if (!data) return [];
    const aguja = sinSeparar(buscado);
    return data.filas.filter((f) => {
      const coincide =
        !aguja ||
        (f.movil ?? '').includes(aguja) ||
        sinSeparar(f.placa ?? '').includes(aguja) ||
        paraBuscar(f.nombre).replace(/[\s-]+/g, '').includes(aguja) ||
        paraBuscar(f.detalle).replace(/[\s-]+/g, '').includes(aguja);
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

  /**
   * Una columna pegada desde Excel (15/12/2026). Antes cada casilla se
   * guardaba por su lado y releía todo: con unas 60 fechas el servidor
   * empezaba a rechazarlas. Ahora van de a cuatro, se lee una vez al final, y
   * se dice cuántas no eran fechas y cuántos renglones no cabían.
   */
  const pegar = async (desde: number, clave: string, renglones: string[]) => {
    if (pegando) return;
    const visibles = filas.slice(0, TOPE);
    const porGuardar: { fila: FilaDeRejilla; fecha: string }[] = [];
    const malas: string[] = [];
    let sobran = 0;
    renglones.forEach((renglon, n) => {
      const texto = (renglon.split('\t')[0] ?? '').trim();
      if (!texto) return;
      const fila = visibles[desde + n];
      if (!fila) {
        sobran += 1;
        return;
      }
      const leida = leerFecha(texto);
      if (!leida) malas.push(fila.placa ?? fila.nombre);
      else if (leida !== (fila.docs[clave]?.venceEl ?? '')) porGuardar.push({ fila, fecha: leida });
    });
    let guardadas = 0;
    const fallidas: string[] = [];
    let siguiente = 0;
    setPegando({ van: 0, total: porGuardar.length });
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (siguiente < porGuardar.length) {
          const uno = porGuardar[siguiente]!;
          siguiente += 1;
          try {
            await guardarConCalma({ entidad, de: uno.fila.id, clave, venceEl: uno.fecha });
            guardadas += 1;
          } catch {
            fallidas.push(uno.fila.placa ?? uno.fila.nombre);
          }
          setPegando({ van: guardadas + fallidas.length, total: porGuardar.length });
        }
      }),
    );
    await refrescar();
    setPegando(null);
    const nombres = (lista: string[]) => `${lista.slice(0, 4).join(', ')}${lista.length > 4 ? '…' : ''}`;
    const problemas = [
      malas.length ? `${malas.length} no ${malas.length === 1 ? 'era' : 'eran'} una fecha (${nombres(malas)})` : null,
      fallidas.length ? `${fallidas.length} no se ${fallidas.length === 1 ? 'pudo' : 'pudieron'} guardar (${nombres(fallidas)})` : null,
      sobran ? `${sobran === 1 ? '1 renglón no cabía' : `${sobran} renglones no cabían`} en las filas a la vista` : null,
    ].filter(Boolean);
    toast.push({
      tone: problemas.length ? 'warning' : 'positive',
      title: `${guardadas} ${guardadas === 1 ? 'fecha guardada' : 'fechas guardadas'}`,
      description: problemas.length ? `${problemas.join(' · ')}.` : undefined,
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={entidad}
          onChange={(v: Entidad) => {
            if (!pegando) setEntidad(v);
          }}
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
      ) : !data ? (
        <EmptyState icon={<Search className="size-4" />} title="No se pudo cargar" description="Revise la conexión y vuelva a intentarlo." action={<Button onClick={() => void refetch()}>Reintentar</Button>} />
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
                            to={entidad === 'vehiculo' ? `/vehiculos/${f.id}` : `/conductores/${f.id}`}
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
                            refrescar={refrescarPronto}
                            ocupada={pegando !== null}
                            onPegar={(renglones) => void pegar(indice, t.clave, renglones)}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {pegando ? (
            <p className="text-base font-medium text-ink" role="status">
              Guardando las fechas pegadas: {pegando.van} de {pegando.total}…
            </p>
          ) : null}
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
  refrescar,
  ocupada,
  onPegar,
}: {
  entidad: Entidad;
  fila: FilaDeRejilla;
  clave: string;
  nombre: string;
  ventana: number;
  editable: boolean;
  posicion: string;
  /** Releer pronto, una sola vez aunque se guarden varias seguidas. */
  refrescar: () => void;
  /** Se está guardando una columna pegada: mientras tanto no se escribe. */
  ocupada: boolean;
  onPegar: (renglones: string[]) => void;
}) {
  const toast = useToast();
  const guardada = fila.docs[clave]?.venceEl ?? '';
  const [texto, setTexto] = useState(fechaCorta(guardada));
  const [estado, setEstado] = useState<'quieta' | 'guardando' | 'guardada' | 'error' | 'sin-guardar'>('quieta');
  const enfocada = useRef(false);
  /** Escape: la casilla vuelve a lo que tenía, y salir de ella no guarda. */
  const cancelada = useRef(false);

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
      refrescar();
    } catch (causa) {
      setEstado('sin-guardar');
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
        disabled={ocupada}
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
          if (cancelada.current) {
            cancelada.current = false;
            return;
          }
          void guardar(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            bajar();
          } else if (e.key === 'Escape') {
            cancelada.current = true;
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
          cancelada.current = true;
          e.currentTarget.blur();
          onPegar(renglones);
        }}
        className={cn(
          'tnum h-9 w-full min-w-[6.5rem] rounded-md border px-2 font-mono text-caption text-ink outline-none transition-colors duration-150',
          'placeholder:text-ink-muted focus:border-ink focus:bg-surface focus:ring-[3px] focus:ring-accent-soft',
          estado === 'error' || estado === 'sin-guardar' ? 'border-danger-fill bg-[var(--danger-tint)]' : CLASE[papeles],
        )}
      />
      {estado === 'guardada' ? (
        <Check className="pointer-events-none absolute right-1.5 top-1/2 size-3.5 -translate-y-1/2 text-ink" strokeWidth={3} aria-label="Guardada" />
      ) : null}
      {estado === 'error' || estado === 'sin-guardar' ? (
        <span className="absolute left-0 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-danger-fill px-1.5 py-0.5 text-micro text-white">
          {estado === 'error' ? 'No es una fecha' : 'No se guardó: intente de nuevo'}
        </span>
      ) : null}
    </span>
  );
}
