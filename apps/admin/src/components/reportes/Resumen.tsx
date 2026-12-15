import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { TableroInforme } from '@tax/shared';
import { CAPACIDAD_LABEL, METAS, type Capacidad } from '@tax/shared';
import { cn } from '@tax/ui';

/**
 * Lo primero de Reportes (29/11/2026): cuatro cifras, cada una comparada con
 * el periodo anterior, y «Para revisar», que dice en palabras lo que se salió
 * de lo normal. Antes había que leer dieciséis cifras y nueve gráficas para
 * encontrar el problema.
 */

type Pestana = 'tiempos' | 'demanda' | 'conductores' | 'cancelaciones' | 'pagos';

const segundos = (s: number) => (s < 120 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);
const porcentaje = (parte: number, total: number) => (total > 0 ? Math.round((parte / total) * 100) : 0);

/** «+12 %», «−3», «igual»: cuánto cambió frente al periodo anterior. */
function cambio(actual: number, anterior: number | undefined, forma: 'porcentaje' | 'puntos' | 'unidades' | 'segundos'): string | null {
  if (anterior === undefined) return null;
  const d = actual - anterior;
  if (forma === 'porcentaje') {
    if (anterior === 0) return actual === 0 ? 'igual' : 'antes no hubo';
    const p = Math.round((d / anterior) * 100);
    return p === 0 ? 'igual' : `${p > 0 ? '+' : '−'}${Math.abs(p)} %`;
  }
  if (Math.round(d) === 0) return 'igual';
  if (forma === 'segundos') return `${Math.abs(Math.round(d))} s ${d < 0 ? 'más rápido' : 'más lento'}`;
  return `${d > 0 ? '+' : '−'}${Math.abs(Math.round(d))}${forma === 'puntos' ? ' puntos' : ''}`;
}

function Cifra({
  titulo,
  valor,
  unidad,
  delta,
  detalle,
  alerta,
}: {
  titulo: string;
  valor: ReactNode;
  unidad?: string;
  delta: string | null;
  detalle?: string;
  alerta?: boolean;
}) {
  return (
    <div className={cn('rounded-lg border px-4 py-3 shadow-sm', alerta ? 'tone-critical border-[var(--tone-line)] bg-[var(--tone-bg)]' : 'border-line bg-surface')}>
      <p className={cn('text-caption', alerta ? 'text-[var(--tone-ink)]' : 'text-ink-muted')}>{titulo}</p>
      <p className={cn('tnum text-[1.75rem] font-semibold leading-tight', alerta ? 'text-[var(--tone-ink)]' : 'text-ink')}>
        {valor}
        {unidad ? <span className="ml-1 text-base font-medium">{unidad}</span> : null}
      </p>
      <p className="mt-1 text-caption text-ink-secondary">
        {delta ? (
          <span className={cn('mr-1.5 rounded-full px-2 py-0.5', alerta ? 'bg-surface text-[var(--tone-ink)]' : 'bg-surface-sunk text-ink')}>
            {delta}
            {delta === 'igual' || delta === 'antes no hubo' ? '' : ' que el periodo anterior'}
          </span>
        ) : null}
        {detalle}
      </p>
    </div>
  );
}

export function CifrasPrincipales({ actual, anterior }: { actual: TableroInforme; anterior?: TableroInforme }) {
  const c = actual.cifras;
  const a = anterior?.cifras;
  const terminadas = porcentaje(c.finalizadas, c.creadas);
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Cifra titulo="Carreras" valor={c.creadas.toLocaleString('es-CO')} delta={cambio(c.creadas, a?.creadas, 'porcentaje')} />
      <Cifra
        titulo="Terminadas"
        valor={terminadas}
        unidad="%"
        delta={a && a.creadas > 0 && c.creadas > 0 ? cambio(terminadas, porcentaje(a.finalizadas, a.creadas), 'puntos') : null}
        detalle={`${c.finalizadas.toLocaleString('es-CO')} carreras`}
      />
      <Cifra
        titulo="Conseguir taxi"
        valor={c.asignacionP50 != null ? segundos(c.asignacionP50) : '—'}
        delta={c.asignacionP50 != null && a?.asignacionP50 != null ? cambio(c.asignacionP50, a.asignacionP50, 'segundos') : null}
        detalle={`meta ${METAS.asignacionSegundos} s`}
        alerta={c.asignacionP50 != null && c.asignacionP50 > METAS.asignacionSegundos}
      />
      <Cifra
        titulo="Sin taxi"
        valor={c.sinAsignar.toLocaleString('es-CO')}
        delta={cambio(c.sinAsignar, a?.sinAsignar, 'unidades')}
        detalle={c.creadas ? `${porcentaje(c.sinAsignar, c.creadas)} % de las carreras` : undefined}
        alerta={c.sinAsignar > 0}
      />
    </div>
  );
}

interface Punto {
  tono: 'rojo' | 'dorado' | 'negro';
  titulo: string;
  detalle?: string;
  ir?: Pestana;
}

const DIAS: Record<string, string> = { '0': 'domingo', '1': 'lunes', '2': 'martes', '3': 'miércoles', '4': 'jueves', '5': 'viernes', '6': 'sábado' };
const hora = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'a. m.' : 'p. m.'}`;

/** Lo que se salió de lo normal en el periodo, dicho en palabras. */
function puntosPorRevisar(t: TableroInforme): Punto[] {
  const puntos: Punto[] = [];
  const c = t.cifras;

  // 1. A qué horas se quedaron carreras sin taxi.
  const porHora = t.sinTaxiPorHora ?? [];
  if (c.sinAsignar > 0 && porHora.length === 24) {
    // La franja de dos horas seguidas con más carreras sin taxi.
    let mejor = { h: 0, n: 0 };
    for (let h = 0; h < 24; h++) {
      const n = porHora[h]! + porHora[(h + 1) % 24]!;
      if (n > mejor.n) mejor = { h, n };
    }
    if (mejor.n >= 2 && mejor.n / c.sinAsignar >= 0.3) {
      puntos.push({
        tono: 'rojo',
        titulo: `${mejor.n} de las ${c.sinAsignar} carreras sin taxi fueron entre ${hora(mejor.h)} y ${hora((mejor.h + 2) % 24)}`,
        detalle: 'A esa hora hace falta más flota en turno, o ampliar la distancia de búsqueda.',
        ir: 'demanda',
      });
    } else {
      const peor = [...t.porDia].sort((x, y) => y.sinAsignar - x.sinAsignar)[0];
      puntos.push({
        tono: 'rojo',
        titulo: `${c.sinAsignar} ${c.sinAsignar === 1 ? 'carrera se quedó' : 'carreras se quedaron'} sin taxi`,
        detalle: peor && peor.sinAsignar > 0 ? `El día con más fue el ${DIAS[String(new Date(`${peor.dia}T12:00:00Z`).getUTCDay())]} ${peor.dia.slice(8)}: ${peor.sinAsignar}.` : undefined,
        ir: 'demanda',
      });
    }
  }

  // 2. La zona con peor cobertura.
  const zona = [...t.porZona].filter((z) => (z.sinTaxi ?? 0) >= 2 && z.carreras >= 5).sort((x, y) => (y.sinTaxi ?? 0) / y.carreras - (x.sinTaxi ?? 0) / x.carreras)[0];
  if (zona && (zona.sinTaxi ?? 0) / zona.carreras >= 0.1) {
    puntos.push({ tono: 'rojo', titulo: `${zona.zona}: ${zona.sinTaxi} de ${zona.carreras} carreras sin taxi`, detalle: 'Es la zona con peor cobertura del periodo.', ir: 'demanda' });
  }

  // 3. Lo que tarda el 5 % más lento.
  if (c.asignacionP95 != null && c.asignacionP95 > METAS.asignacionSegundos * 2) {
    puntos.push({
      tono: 'dorado',
      titulo: `Una de cada veinte carreras tardó más de ${segundos(c.asignacionP95)} en conseguir taxi`,
      detalle: `La mitad lo consigue en ${c.asignacionP50 != null ? segundos(c.asignacionP50) : '—'}; la meta es ${METAS.asignacionSegundos} s.`,
      ir: 'tiempos',
    });
  }

  // 4. Conductores que cancelan mucho.
  const cancelan = t.conductores.filter((d) => d.canceladasPorEl >= 3);
  if (cancelan.length > 0) {
    const total = cancelan.reduce((s, d) => s + d.canceladasPorEl, 0);
    puntos.push({
      tono: 'dorado',
      titulo: `${cancelan.length} ${cancelan.length === 1 ? 'conductor canceló' : 'conductores cancelaron'} 3 o más carreras después de aceptarlas`,
      detalle: `Entre todos, ${total} carreras.`,
      ir: 'cancelaciones',
    });
  }

  // 5. Lo que resuelve el asistente solo.
  if (c.sinIntervencion != null && c.creadas >= 10 && c.sinIntervencion < METAS.sinIntervencion) {
    puntos.push({
      tono: 'dorado',
      titulo: `El ${Math.round(c.sinIntervencion * 100)} % de las carreras se resolvió sin que la oficina interviniera`,
      detalle: `La meta es ${Math.round(METAS.sinIntervencion * 100)} %.`,
      ir: 'tiempos',
    });
  }

  // 6. Cómo se paga.
  const medios = t.porMedioDePago ?? [];
  const electronicas = medios.filter((m) => m.medio !== 'efectivo').reduce((s, m) => s + m.carreras, 0);
  if (electronicas > 0 && c.creadas > 0) {
    const mayor = medios.filter((m) => m.medio !== 'efectivo')[0]!;
    const sinTaxi = medios.filter((m) => m.medio !== 'efectivo').reduce((s, m) => s + m.sinTaxi, 0);
    puntos.push({
      tono: sinTaxi > 0 ? 'dorado' : 'negro',
      titulo: `El ${porcentaje(electronicas, c.creadas)} % de las carreras se pidió con pago distinto a efectivo`,
      detalle: `La mayoría con ${CAPACIDAD_LABEL[mayor.medio as Capacidad] ?? 'pago electrónico'}${sinTaxi > 0 ? ` · ${sinTaxi} se quedaron sin taxi` : ''}.`,
      ir: 'pagos',
    });
  }
  return puntos;
}

export function ParaRevisar({ tablero, onIr }: { tablero: TableroInforme; onIr: (pestana: Pestana) => void }) {
  const puntos = puntosPorRevisar(tablero);
  return (
    <section className="rounded-lg border border-line bg-surface shadow-sm">
      <h2 className="flex items-baseline justify-between gap-3 border-b border-line px-4 py-2.5 text-base font-semibold text-ink">
        Para revisar
        <span className="text-caption font-normal text-ink-muted">lo que se salió de lo normal en el periodo</span>
      </h2>
      {puntos.length === 0 ? (
        <p className="px-4 py-4 text-base text-ink-secondary">Nada fuera de lo normal: sin carreras sin taxi ni tiempos por encima de la meta.</p>
      ) : (
        <ul>
          {puntos.map((p, i) => (
            <li key={i} className="border-b border-line last:border-b-0">
              <button
                type="button"
                disabled={!p.ir}
                onClick={() => p.ir && onIr(p.ir)}
                className="grid w-full grid-cols-[0.75rem_minmax(0,1fr)_1rem] items-start gap-3 px-4 py-2.5 text-left hover:bg-surface-sunk"
              >
                <span className={cn('mt-1.5 size-2.5 rounded-full', p.tono === 'rojo' ? 'bg-danger-fill' : p.tono === 'dorado' ? 'bg-brand-strong' : 'bg-ink')} />
                <span className="min-w-0">
                  <span className="block text-base text-ink">{p.titulo}</span>
                  {p.detalle ? <span className="block text-caption text-ink-muted">{p.detalle}</span> : null}
                </span>
                {p.ir ? <ChevronRight className="mt-1 size-4 text-ink-muted" /> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const NOMBRE_DEL_MEDIO: Record<string, string> = { efectivo: 'Efectivo', electronico: 'Pago electrónico (sin especificar)' };
const NOMBRE_DEL_SERVICIO: Record<string, string> = { normal: 'Carrera corriente' };

function Barras({
  titulo,
  ayuda,
  filas,
}: {
  titulo: string;
  ayuda: string;
  filas: { nombre: string; carreras: number; finalizadas: number; sinTaxi: number }[];
}) {
  const total = filas.reduce((s, f) => s + f.carreras, 0);
  const maximo = Math.max(1, ...filas.map((f) => f.carreras));
  return (
    <section className="rounded-lg border border-line bg-surface shadow-sm">
      <h2 className="border-b border-line px-4 py-2.5 text-base font-semibold text-ink">
        {titulo}
        <span className="mt-0.5 block text-caption font-normal text-ink-muted">{ayuda}</span>
      </h2>
      {filas.length === 0 ? (
        <p className="px-4 py-4 text-base text-ink-muted">Sin carreras en el periodo.</p>
      ) : (
        <div className="overflow-x-auto">
        <table className="w-full min-w-[30rem] text-left text-base">
          <thead className="text-micro uppercase tracking-[0.05em] text-ink-muted">
            <tr>
              <th className="px-4 py-2 font-medium" />
              <th className="w-1/2 px-2 py-2 font-medium">Carreras</th>
              <th className="px-2 py-2 text-right font-medium">Del total</th>
              <th className="px-2 py-2 text-right font-medium">Terminadas</th>
              <th className="px-4 py-2 text-right font-medium">Sin taxi</th>
            </tr>
          </thead>
          <tbody>
            {filas.map((f) => (
              <tr key={f.nombre} className="border-t border-line">
                <td className="whitespace-nowrap px-4 py-2 text-ink">{f.nombre}</td>
                <td className="px-2 py-2">
                  <span className="flex items-center gap-2">
                    <span className="h-2 flex-1 rounded-full bg-surface-sunk">
                      <span className="block h-2 rounded-full bg-brand-strong" style={{ width: `${Math.max(1, Math.round((f.carreras / maximo) * 100))}%` }} />
                    </span>
                    <span className="tnum w-12 text-right text-ink">{f.carreras.toLocaleString('es-CO')}</span>
                  </span>
                </td>
                <td className="tnum px-2 py-2 text-right text-ink-secondary">{porcentaje(f.carreras, total)} %</td>
                <td className="tnum px-2 py-2 text-right text-ink-secondary">{porcentaje(f.finalizadas, f.carreras)} %</td>
                <td className={cn('tnum px-4 py-2 text-right', f.sinTaxi > 0 ? 'font-semibold text-danger' : 'text-ink-muted')}>{f.sinTaxi}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </section>
  );
}

/** Cómo se pagaron las carreras y qué servicios se pidieron. */
export function PagosYServicios({ tablero }: { tablero: TableroInforme }) {
  if (!tablero.porMedioDePago || !tablero.porServicio) {
    return <p className="text-base text-ink-muted">Estas cifras llegan con la versión nueva del servidor.</p>;
  }
  return (
    <div className="grid gap-3 xl:grid-cols-2">
      <Barras
        titulo="Por medio de pago"
        ayuda="Con qué dijo el cliente que pagaba. Una carrera con Nequi solo se le ofrece a quien recibe Nequi."
        filas={tablero.porMedioDePago.map((m) => ({ nombre: NOMBRE_DEL_MEDIO[m.medio] ?? CAPACIDAD_LABEL[m.medio as Capacidad] ?? m.medio, ...m }))}
      />
      <Barras
        titulo="Por servicio"
        ayuda="Mascotas, licorera y cables de inicio solo se le ofrecen a quien presta ese servicio."
        filas={tablero.porServicio.map((s) => ({ nombre: NOMBRE_DEL_SERVICIO[s.servicio] ?? CAPACIDAD_LABEL[s.servicio as Capacidad] ?? s.servicio, ...s }))}
      />
    </div>
  );
}
