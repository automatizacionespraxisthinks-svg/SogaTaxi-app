import { useState } from 'react';
import { Button, useToast } from '@tax/ui';
import { actions } from '../live/store';

/**
 * «Relanzar» de una carrera sin taxi (03/12/2026). Antes el error se tragaba
 * —la operadora pulsaba y no pasaba nada— y se podía pulsar dos veces
 * mientras la API contestaba. Ahora espera con el botón ocupado y, si falla,
 * dice por qué. Si la carrera ya estaba buscando taxi, no es un error.
 *
 * Lo usan Operación (Requieren atención), Carreras y Nueva carrera.
 */
export function BotonRelanzar({
  rideId,
  code,
  size = 'sm',
  variant = 'primary',
  onRelanzada,
}: {
  rideId: string;
  code: string;
  size?: 'sm' | 'lg';
  variant?: 'primary' | 'secondary';
  /** Después de relanzar (o de saber que ya buscaba taxi). */
  onRelanzada?: () => void;
}) {
  const toast = useToast();
  const [relanzando, setRelanzando] = useState(false);
  return (
    <Button
      size={size}
      variant={variant}
      loading={relanzando}
      onClick={(e) => {
        // Dentro de una fila que se abre al pulsarla: el clic es solo del botón.
        e.stopPropagation();
        if (relanzando) return;
        setRelanzando(true);
        void actions
          .relaunch(rideId)
          .then((resultado) => {
            if (resultado === 'ya-buscaba') {
              toast.push({ tone: 'info', title: `${code} ya está buscando taxi` });
            }
            onRelanzada?.();
          })
          .catch((error: unknown) =>
            toast.push({
              tone: 'critical',
              title: `No se pudo relanzar ${code}`,
              description: error instanceof Error ? error.message : 'Inténtelo de nuevo.',
            }),
          )
          .finally(() => setRelanzando(false));
      }}
    >
      Relanzar
    </Button>
  );
}
