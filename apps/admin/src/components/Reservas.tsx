import { useEffect, useState } from 'react';
import { AlertTriangle, CalendarClock } from 'lucide-react';
import type { Ride } from '@tax/shared';
import {
  RESERVA_ANTICIPACION_MAXIMA,
  RESERVA_ANTICIPACION_MIN,
  RESERVA_ANTICIPACION_MINIMA,
  RESERVA_MAX_DIAS,
  diaLocal,
  lanzamientoDeReserva,
  resumenDeExigencias,
} from '@tax/shared';
import { Button, EmptyState, Input, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { usePuede } from '../api/queries';
import { camposDe, cuandoEs, elDiaALas, instanteDe, salidaDe } from '../api/reservas';

/**
 * Las reservas que esperan su hora (02/12/2026), de la más próxima a la más
 * lejana. Cada una dice para cuándo es y cuándo sale a buscar taxi sola, y
 * deja cambiarle la hora, lanzarla ya o cancelarla. Una a la que se le pasó
 * la hora sin lanzarse —la API estuvo caída— queda arriba, en rojo, para
 * que la oficina decida.
 */

type Accion = 'hora' | 'lanzar' | 'cancelar';

export function Reservas({
  reservas,
  cargando,
  fallo,
  onCambio,
  onAbrir,
}: {
  reservas: Ride[];
  cargando: boolean;
  /** No se pudo leer la lista: vacía no quiere decir que no haya. */
  fallo: boolean;
  /** Algo cambió: hay que volver a pedir la lista. */
  onCambio: () => void;
  onAbrir: (ride: Ride) => void;
}) {
  // El «sale en 25 min» se mueve solo.
  const [ahora, setAhora] = useState(() => new Date());
  useEffect(() => {
    const reloj = window.setInterval(() => setAhora(new Date()), 20_000);
    return () => window.clearInterval(reloj);
  }, []);

  if (reservas.length === 0 && fallo) {
    return (
      <EmptyState
        icon={<CalendarClock className="size-4" />}
        title="No se pudieron cargar las reservas"
        description="Revise la conexión: puede haber reservas que no se ven."
        action={<Button onClick={onCambio}>Reintentar</Button>}
      />
    );
  }
  if (reservas.length === 0) {
    return (
      <EmptyState
        icon={<CalendarClock className="size-4" />}
        title={cargando ? 'Cargando…' : 'No hay reservas pendientes'}
        description={cargando ? undefined : 'Se crean en «Nueva carrera», eligiendo «Reservar» en ¿Para cuándo?'}
      />
    );
  }

  return (
    <ul>
      {reservas.map((ride) => (
        <FilaDeReserva key={ride.id} ride={ride} ahora={ahora} onCambio={onCambio} onAbrir={() => onAbrir(ride)} />
      ))}
    </ul>
  );
}

function FilaDeReserva({ ride, ahora, onCambio, onAbrir }: { ride: Ride; ahora: Date; onCambio: () => void; onAbrir: () => void }) {
  const puede = usePuede();
  const toast = useToast();
  const [accion, setAccion] = useState<Accion | null>(null);
  const [ocupada, setOcupada] = useState(false);

  const para = ride.scheduledFor ?? ride.createdAt;
  const anticipacionActual = ride.scheduledLeadMinutes ?? RESERVA_ANTICIPACION_MIN;
  const salida = salidaDe(para, anticipacionActual, ahora);

  const [dia, setDia] = useState(() => camposDe(para).dia);
  const [hora, setHora] = useState(() => camposDe(para).hora);
  const [minutos, setMinutos] = useState(String(anticipacionActual));
  const [motivo, setMotivo] = useState('');

  const abrir = (cual: Accion) => {
    const campos = camposDe(para);
    setDia(campos.dia);
    setHora(campos.hora);
    setMinutos(String(anticipacionActual));
    setMotivo('');
    setAccion((actual) => (actual === cual ? null : cual));
  };

  const hacer = async (pedido: () => Promise<unknown>, hecho: string, descripcion?: string) => {
    setOcupada(true);
    try {
      await pedido();
      toast.push({ tone: 'positive', title: hecho, description: descripcion });
      setAccion(null);
      onCambio();
    } catch (causa) {
      toast.push({
        tone: 'critical',
        title: 'No se pudo',
        description: causa instanceof ApiError ? causa.message : 'Revise la conexión y vuelva a intentarlo.',
      });
      onCambio();
    } finally {
      setOcupada(false);
    }
  };

  const nuevaHora = instanteDe(dia, hora);
  const nuevosMinutos = Number(minutos);
  const minutosValidos =
    Number.isInteger(nuevosMinutos) && nuevosMinutos >= RESERVA_ANTICIPACION_MINIMA && nuevosMinutos <= RESERVA_ANTICIPACION_MAXIMA;
  const nuevaSalida = nuevaHora && minutosValidos ? lanzamientoDeReserva(nuevaHora, nuevosMinutos) : null;
  const horaMala = !nuevaHora
    ? 'Falta el día o la hora.'
    : !minutosValidos
      ? `Entre ${RESERVA_ANTICIPACION_MINIMA} y ${RESERVA_ANTICIPACION_MAXIMA} minutos antes.`
      : nuevaSalida!.getTime() < ahora.getTime() + 60_000
        ? 'Esa hora ya pasó o está muy cerca: use «Buscar taxi ya».'
        : null;

  const exige = resumenDeExigencias(ride);
  const detalle = [ride.pickup.reference ?? '', ride.dropoff?.text ? `→ ${ride.dropoff.text}` : '', exige, ride.notes ?? '']
    .filter(Boolean)
    .join(' · ');
  const telefono = ride.customerPhone.replace(/^\+57/, '').replace(/(\d{3})(\d{3})(\d{4})/, '$1 $2 $3');

  return (
    <li className={cn('border-b border-line last:border-0', salida.vencida && 'tone-critical bg-[var(--tone-bg)]')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <button type="button" onClick={onAbrir} className="flex min-w-0 flex-1 items-center gap-4 text-left">
          <span className="w-44 shrink-0">
            <span className="tnum block text-lg font-semibold text-ink">{cuandoEs(para, ahora)}</span>
            <span
              className={cn(
                'flex items-center gap-1 text-caption',
                salida.vencida ? 'font-semibold text-[var(--tone-ink)]' : salida.pronto ? 'font-semibold text-ink' : 'text-ink-muted',
              )}
            >
              {salida.vencida ? <AlertTriangle className="size-3.5 shrink-0" /> : null}
              {salida.texto}
            </span>
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-base text-ink">
              <span className="font-medium">{ride.customerName}</span> · {ride.pickup.text}
            </span>
            <span className="block truncate text-micro text-ink-muted">
              <span className="tnum font-mono">{telefono}</span> · <span className="font-mono">{ride.code}</span>
              {ride.createdByName ? ` · la reservó ${ride.createdByName.split(' ')[0]}` : ''}
              {detalle ? ` · ${detalle}` : ''}
            </span>
          </span>
        </button>
        <span className="flex shrink-0 flex-wrap gap-1.5">
          {puede('carreras.crear') ? (
            <Button size="sm" onClick={() => abrir('hora')} aria-expanded={accion === 'hora'}>
              Cambiar hora
            </Button>
          ) : null}
          {puede('carreras.despachar') ? (
            <Button size="sm" variant={salida.vencida ? 'primary' : undefined} onClick={() => abrir('lanzar')} aria-expanded={accion === 'lanzar'}>
              Buscar taxi ya
            </Button>
          ) : null}
          {puede('carreras.cancelar') ? (
            <Button size="sm" onClick={() => abrir('cancelar')} aria-expanded={accion === 'cancelar'}>
              Cancelar
            </Button>
          ) : null}
        </span>
      </div>

      {accion === 'hora' ? (
        <div className="flex flex-wrap items-end gap-2 border-t border-line bg-surface-sunk px-4 py-3">
          <label className="block">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">Día</span>
            <Input
              type="date"
              value={dia}
              min={diaLocal(ahora)}
              max={diaLocal(new Date(ahora.getTime() + RESERVA_MAX_DIAS * 86_400_000))}
              onChange={(e) => setDia(e.target.value)}
              aria-label="Día de la reserva"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">Hora de recogida</span>
            <Input type="time" value={hora} onChange={(e) => setHora(e.target.value)} aria-label="Hora de recogida" className="tnum" />
          </label>
          <label className="block w-36">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">Buscar taxi (min antes)</span>
            <Input
              type="number"
              min={RESERVA_ANTICIPACION_MINIMA}
              max={RESERVA_ANTICIPACION_MAXIMA}
              step={5}
              value={minutos}
              onChange={(e) => setMinutos(e.target.value)}
              aria-label="Minutos antes para buscar el taxi"
              className="tnum"
            />
          </label>
          <Button
            variant="primary"
            loading={ocupada}
            disabled={Boolean(horaMala)}
            onClick={() =>
              void hacer(
                () => api.patch(`/v1/admin/rides/${ride.id}/reserva`, { para: nuevaHora, anticipacionMin: nuevosMinutos }),
                'Hora de la reserva cambiada',
                nuevaHora && nuevaSalida ? `${cuandoEs(nuevaHora)} · sale a buscar taxi ${elDiaALas(nuevaSalida)}` : undefined,
              )
            }
          >
            Guardar hora
          </Button>
          <Button onClick={() => setAccion(null)}>No cambiar</Button>
          <p className={cn('w-full text-caption', horaMala ? 'font-medium text-[var(--t-critical-ink)]' : 'text-ink-muted')}>
            {horaMala ?? (nuevaSalida ? `Saldrá a buscar taxi sola ${elDiaALas(nuevaSalida, ahora)}` : '')}
          </p>
        </div>
      ) : null}

      {accion === 'lanzar' ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line bg-surface-sunk px-4 py-3">
          <p className="min-w-0 flex-1 text-base text-ink">
            Empieza a buscar taxi <strong>ahora mismo</strong>, sin esperar a su hora, y se le ofrece al más cercano.
          </p>
          <Button
            variant="primary"
            loading={ocupada}
            onClick={() => void hacer(() => api.post(`/v1/admin/rides/${ride.id}/reserva/lanzar`, {}), 'Buscando taxi', `${ride.customerName} · ${ride.pickup.text}`)}
          >
            Sí, buscar taxi ya
          </Button>
          <Button onClick={() => setAccion(null)}>Todavía no</Button>
        </div>
      ) : null}

      {accion === 'cancelar' ? (
        <div className="flex flex-wrap items-end gap-2 border-t border-line bg-surface-sunk px-4 py-3">
          <label className="block min-w-60 flex-1">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">¿Por qué se cancela?</span>
            <Input
              value={motivo}
              autoFocus
              maxLength={200}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="El cliente llamó a cancelar"
              aria-label="Motivo de la cancelación"
            />
          </label>
          <Button
            variant="danger"
            loading={ocupada}
            disabled={motivo.trim().length < 3}
            onClick={() => void hacer(() => api.post(`/v1/admin/rides/${ride.id}/cancel`, { reason: motivo.trim() }), 'Reserva cancelada', ride.customerName)}
          >
            Cancelar la reserva
          </Button>
          <Button onClick={() => setAccion(null)}>No cancelar</Button>
        </div>
      ) : null}
    </li>
  );
}
