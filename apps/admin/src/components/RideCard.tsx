import { motion } from 'motion/react';
import { Clock, CreditCard, MapPin, User } from 'lucide-react';
import { movilDe } from '../map/taxis';
import type { Driver, Ride } from '@tax/shared';
import { RIDE_STATUS_LABEL, RIDE_STATUS_TONE, formatRelative, resumenDeExigencias } from '@tax/shared';
import { StatusPill, cn, spring, staggerItem } from '@tax/ui';

export function RideCard({
  ride,
  driver,
  selected,
  pulse,
  onClick,
}: {
  ride: Ride;
  driver?: Driver;
  selected?: boolean;
  pulse?: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      layout
      // Sin `layoutId` (24/12/2026): la librería nunca suelta la última tarjeta
      // de cada uno, y con ella quedaban vivas las listas de carreras y taxis de
      // ese momento. El panel crecía 30 MB por minuto en hora pico.
      variants={staggerItem}
      transition={spring.gentle}
      whileHover={{ y: -1 }}
      whileTap={{ scale: 0.99 }}
      onClick={onClick}
      className={cn(
        'w-full rounded-md border bg-surface p-2.5 text-left',
        'transition-[border-color,box-shadow] duration-150 ease-[var(--ease-standard)]',
        selected ? 'border-accent shadow-sm ring-[3px] ring-accent-soft' : 'border-line hover:border-line-strong',
        pulse && 'animate-flash',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-caption font-medium text-ink-secondary">{ride.code}</span>
        <StatusPill tone={RIDE_STATUS_TONE[ride.status]} live={ride.status === 'NOTIFIED'}>
          {RIDE_STATUS_LABEL[ride.status]}
        </StatusPill>
      </div>

      <p className="mt-1.5 flex items-start gap-1.5 text-base leading-snug text-ink">
        <MapPin className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
        <span className="line-clamp-2">{ride.pickup.text}</span>
      </p>

      {/* Quién es, sin abrir la carrera: el nombre y el final del celular. */}
      <p className="mt-1 flex items-center gap-1.5 truncate text-caption text-ink-secondary">
        <User className="size-3 shrink-0 text-ink-muted" />
        <span className="truncate">{ride.customerName}</span>
        <span className="tnum shrink-0 font-mono text-micro text-ink-muted">…{ride.customerPhone.slice(-4)}</span>
      </p>

      {/* El taxi como lo conoce la oficina: por el móvil, con su placa. */}
      {driver ? (
        <p className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {movilDe(driver) ? (
            <span className="tnum rounded bg-ink px-1.5 text-caption font-semibold text-on-ink">Móvil {movilDe(driver)}</span>
          ) : null}
          <span className="tnum rounded-sm border border-ink bg-[var(--plate)] px-1 font-mono text-micro text-ink">
            {driver.vehicle.plate}
          </span>
        </p>
      ) : null}

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-ink-muted">
        <span className="inline-flex items-center gap-1">
          <Clock className="size-3" />
          <time>{formatRelative(ride.createdAt)}</time>
        </span>
        {/* Solo el electrónico se marca: el efectivo es lo de siempre, y
            marcarlo en todas las tarjetas sería ruido. */}
        {resumenDeExigencias(ride) ? (
          <span className="inline-flex items-center gap-1 font-medium text-brand-ink">
            <CreditCard className="size-3" />
            {resumenDeExigencias(ride)}
          </span>
        ) : null}
      </div>
    </motion.button>
  );
}
