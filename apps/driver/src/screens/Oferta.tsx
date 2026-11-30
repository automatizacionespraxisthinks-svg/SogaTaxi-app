import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Check, MapPin, Users, X } from 'lucide-react';
import { formatDistance } from '@tax/shared';
import { ProgressRing, StatusPill, cn, transition } from '@tax/ui';
import { BotonDeEtapa } from '../components/BotonDeEtapa';
import { ActionBar, AddressBlock, Screen } from '../components/Chrome';
import { MedioDePago } from '../components/MedioDePago';
import { sonarOferta } from '../api/sonido';
import type { OfferedRide } from '../state/session';

/**
 * Oferta entrante.
 *
 * Es la pantalla más exigente: llega sin aviso, el conductor puede estar en
 * movimiento y la ventana es de segundos. Por eso:
 *  - un solo dato grande (la dirección) y un solo botón principal, en el
 *    ámbar de «Buscando taxi» del panel;
 *  - sin destino: casi nunca se sabe al pedir, y se confundía con la
 *    dirección de recogida;
 *  - el aro de cuenta atrás cambia a crítico en los últimos 10 s;
 *  - vibra al aparecer, para que se note sin mirar.
 */
export function Oferta({
  offer,
  onAccept,
  onReject,
  onExpire,
}: {
  offer: OfferedRide;
  onAccept: () => void;
  onReject: () => void;
  onExpire: () => void;
}) {
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.round((offer.expiresAt - Date.now()) / 1000)),
  );
  /*
   * El aro se mide contra el plazo que quedaba al llegar la oferta, y vuelve
   * a llenarse cuando la oleada siguiente lo alarga. Antes era un 45 fijo,
   * que no cuadraba con oleadas de 30 o de 90 segundos.
   */
  const [total, setTotal] = useState(() => Math.max(1, remaining));
  useEffect(() => {
    setTotal(Math.max(1, Math.round((offer.expiresAt - Date.now()) / 1000)));
  }, [offer.expiresAt]);

  useEffect(() => {
    // Vibration API: patrón corto-largo, distinto de una notificación normal.
    // Y el timbre: con la aplicación abierta antes no sonaba nada.
    // Al ritmo del sonido de SogaTaxi: «pi-pi» de bocina y la campanita.
    navigator.vibrate?.([160, 100, 300, 400, 700]);
    // Se calla al contestar, al vencer o si la oficina la retira.
    return sonarOferta();
  }, [offer.code]);

  useEffect(() => {
    const id = window.setInterval(() => {
      const next = Math.max(0, Math.round((offer.expiresAt - Date.now()) / 1000));
      setRemaining(next);
      if (next === 0) {
        window.clearInterval(id);
        onExpire();
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [offer.expiresAt, onExpire]);

  const urgent = remaining <= 10;

  return (
    <>
      <Screen className="gap-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <StatusPill tone={offer.urgente ? 'critical' : 'searching'} size="md" live>
              {offer.urgente
                ? '🚨 Urgente · el cliente lleva rato esperando'
                : `${offer.wave === 4 ? 'Ronda final' : `Ronda ${offer.wave}`} · nueva carrera`}
            </StatusPill>
            <p className="mt-2 font-mono text-caption text-ink-muted">{offer.code}</p>
          </div>

          <ProgressRing
            progress={remaining / total}
            size={64}
            stroke={5}
            tone={urgent ? 'critical' : 'searching'}
          >
            <motion.span
              key={remaining}
              initial={{ opacity: 0.4, scale: urgent ? 1.2 : 1 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={transition.fast}
              className={cn(
                'tnum text-lg font-semibold',
                urgent ? 'text-[var(--t-critical-ink)]' : 'text-ink',
              )}
            >
              {remaining}
            </motion.span>
          </ProgressRing>
        </div>

        <AddressBlock
          label="Recoger en"
          text={offer.pickupText}
          reference={offer.pickupReference}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Chip icon={<MapPin className="size-3.5" />}>
            {formatDistance(offer.distanceKm)} · {offer.etaMinutes} min
          </Chip>
          <Chip icon={<Users className="size-3.5" />}>
            {offer.passengers} {offer.passengers === 1 ? 'pasajero' : 'pasajeros'}
          </Chip>
          {/* La oferta del socket no trae la zona: sin ella, un chip vacío. */}
          {offer.zoneName ? <Chip>{offer.zoneName}</Chip> : null}
        </div>

        <MedioDePago electronico={offer.pagoElectronico} medio={offer.medioPago} servicio={offer.servicio} />

        {offer.notes ? (
          <p className="rounded-md border border-line px-3 py-2.5 text-lg leading-snug text-ink-secondary">
            {offer.notes}
          </p>
        ) : null}

        <p className="text-caption text-ink-muted">
          El teléfono del cliente aparece solo cuando aceptas.
        </p>
      </Screen>

      <ActionBar>
        <BotonDeEtapa estado="NOTIFIED" icon={<Check className="size-6" />} onClick={onAccept}>
          Aceptar carrera
        </BotonDeEtapa>
        <button
          type="button"
          onClick={onReject}
          className="flex h-10 w-full items-center justify-center gap-1.5 text-base font-medium text-ink-muted underline-offset-2 active:underline"
        >
          <X className="size-4" />
          Rechazar
        </button>
      </ActionBar>
    </>
  );
}

function Chip({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-caption text-ink-secondary">
      {icon}
      {children}
    </span>
  );
}
