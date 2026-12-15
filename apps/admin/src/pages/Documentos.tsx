import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { FileSpreadsheet } from 'lucide-react';
import { Button, EmptyState, Tabs, cn } from '@tax/ui';
import { usePuede } from '../api/queries';
import { useAgenda } from '../api/documentos';
import { Recordatorios } from '../components/documentos/Recordatorios';
import { Rejilla } from '../components/documentos/Rejilla';
import { Excepciones, QueSeExige } from '../components/documentos/QueSeExige';
import { CargaExcel } from '../components/documentos/CargaExcel';

/**
 * Documentos (29/11/2026): el control de que cada conductor y cada carro
 * tenga sus papeles al día. Reemplaza a «Avisos».
 *
 * Arriba, cómo está la flota. Después, cuatro pestañas en el orden de lo que
 * hay que hacer: ver lo que vence pronto, llenar las fechas que faltan, ver
 * a quién se habilitó por excepción, y decidir qué se exige.
 */

type Pestana = 'recordatorios' | 'fechas' | 'excepciones' | 'exige';

export function Documentos() {
  const puede = usePuede();
  const gestionar = puede('conductores.gestionar');
  const configurar = puede('documentos.configurar');
  const habilitar = puede('documentos.excepcion');
  const [params, setParams] = useSearchParams();
  const pestana: Pestana = (['recordatorios', 'fechas', 'excepciones', 'exige'] as const).find((p) => p === params.get('ver')) ?? 'recordatorios';
  const [cargando, setCargando] = useState(false);
  const agenda = useAgenda();
  const r = agenda.data?.resumen;

  return (
    <div className="space-y-4 p-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Cifra numero={r?.alDia} texto="Conductores al día" detalle={r ? `de ${r.conductores} activos` : undefined} />
        <Cifra
          numero={r?.noPuedenTrabajar}
          texto={agenda.data?.reglas.bloqueo ? 'No pueden trabajar' : 'Quedarían sin trabajar'}
          detalle={agenda.data ? (agenda.data.reglas.bloqueo ? 'por un documento vencido' : 'si se activa el bloqueo') : undefined}
          tono={r && r.noPuedenTrabajar > 0 ? 'rojo' : undefined}
        />
        <Cifra numero={r?.vencenPronto} texto={`Vencen en ${agenda.data?.ventana ?? 30} días`} detalle="documentos por renovar" tono={r && r.vencenPronto > 0 ? 'dorado' : undefined} />
        <Cifra numero={r?.excepciones} texto="Habilitados por excepción" detalle="con fecha de fin" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={pestana}
          onChange={(p: Pestana) => setParams(p === 'recordatorios' ? {} : { ver: p }, { replace: true })}
          options={[
            { value: 'recordatorios', label: 'Recordatorios', count: r?.vencenPronto },
            { value: 'fechas', label: 'Llenar fechas' },
            { value: 'excepciones', label: 'Excepciones', count: r?.excepciones || undefined },
            { value: 'exige', label: 'Qué se exige' },
          ]}
        />
        {gestionar ? (
          <Button icon={<FileSpreadsheet className="size-4" />} onClick={() => setCargando(true)}>
            Cargar desde Excel
          </Button>
        ) : null}
      </div>

      {agenda.isError && !agenda.data ? (
        <EmptyState title="No se pudo cargar" description="Revise la conexión. Se vuelve a intentar sola." action={<Button onClick={() => void agenda.refetch()}>Reintentar</Button>} />
      ) : !agenda.data ? (
        <p className="text-base text-ink-muted">Revisando los documentos de la flota…</p>
      ) : pestana === 'recordatorios' ? (
        <Recordatorios agenda={agenda.data} editable={gestionar} />
      ) : pestana === 'fechas' ? (
        <Rejilla editable={gestionar} />
      ) : pestana === 'excepciones' ? (
        <Excepciones puedeRetirar={habilitar} />
      ) : (
        <QueSeExige agenda={agenda.data} editable={configurar} />
      )}

      <CargaExcel abierta={cargando} onCerrar={() => setCargando(false)} />
    </div>
  );
}

function Cifra({ numero, texto, detalle, tono }: { numero?: number; texto: string; detalle?: string; tono?: 'rojo' | 'dorado' }) {
  return (
    <div
      className={cn(
        'rounded-lg border px-4 py-3 shadow-sm',
        tono === 'rojo'
          ? 'tone-critical border-[var(--tone-line)] bg-[var(--tone-bg)]'
          : tono === 'dorado'
            ? 'border-[var(--brand-line)] bg-[var(--brand-tint)]'
            : 'border-line bg-surface',
      )}
    >
      <p className={cn('tnum text-[1.75rem] font-semibold leading-tight', tono === 'rojo' ? 'text-[var(--tone-ink)]' : tono === 'dorado' ? 'text-brand-ink' : 'text-ink')}>
        {numero === undefined ? '—' : numero.toLocaleString('es-CO')}
      </p>
      <p className={cn('text-base font-medium', tono === 'rojo' ? 'text-[var(--tone-ink)]' : 'text-ink')}>{texto}</p>
      {detalle ? <p className="text-caption text-ink-muted">{detalle}</p> : null}
    </div>
  );
}
