import { useEffect, useState } from 'react';
import { Info, MapPin } from 'lucide-react';
import type { CambioDeDireccion } from '../state/session';
import { sonarCambio } from '../api/sonido';

/**
 * Aviso de que el cliente cambió la dirección o agregó una indicación
 * (30/11/2026). Va arriba de la carrera, en dorado —«para revisar»; el rojo
 * es solo para alertas—, y se queda hasta que el conductor toca «Entendido»:
 * si va manejando, puede no notar que el texto de abajo cambió.
 *
 * Los ya leídos se recuerdan por su id en el celular, para que no vuelvan a
 * salir al recargar. Si el almacenamiento falla, vuelve a salir: mejor dos
 * veces que ninguna.
 */

const CLAVE = 'tax:cambios-leidos';

function leidos(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(CLAVE) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

function marcarLeido(id: string): void {
  try {
    // Solo los últimos 30: no hace falta guardar la historia.
    const lista = [...leidos(), id].slice(-30);
    localStorage.setItem(CLAVE, JSON.stringify(lista));
  } catch {
    // Sin almacenamiento, el aviso vuelve a salir al recargar.
  }
}

/** Con la app de fondo, una notificación del sistema con el mismo texto. */
function notificarDeFondo(titulo: string, cuerpo: string): void {
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  void navigator.serviceWorker?.ready
    .then((registro) =>
      registro.showNotification(titulo, { body: cuerpo, tag: 'cambio-de-direccion', icon: '/icon-192.png' }),
    )
    .catch(() => undefined);
}

export function AvisoDeCambio({
  cambio,
  direccion,
  referencia,
}: {
  cambio?: CambioDeDireccion;
  /** La dirección y la referencia de ahora, como las ve abajo. */
  direccion: string;
  referencia?: string;
}) {
  const [cerrado, setCerrado] = useState<string | null>(null);
  const visible = cambio && cambio.id !== cerrado && !leidos().has(cambio.id) ? cambio : null;
  const esDireccion = visible?.tipo === 'direccion';
  const titulo = esDireccion ? 'El cliente cambió la dirección' : 'Nueva indicación del cliente';

  // Suena y vibra una vez por cada cambio nuevo.
  useEffect(() => {
    if (!visible) return;
    sonarCambio();
    navigator.vibrate?.([250, 120, 250]);
    notificarDeFondo(titulo, esDireccion ? direccion : visible.nuevo);
    // Solo al aparecer un cambio distinto, no en cada render.
  }, [visible?.id]);

  if (!visible) return null;

  const entendido = () => {
    marcarLeido(visible.id);
    setCerrado(visible.id);
  };

  return (
    <div role="alert" className="overflow-hidden rounded-lg border-2 border-brand-strong bg-[var(--brand-tint)] text-ink">
      <div className="px-4 pb-3 pt-3">
        <p className="flex items-center gap-2 text-lg font-bold leading-snug">
          {esDireccion ? <MapPin className="size-6 shrink-0" /> : <Info className="size-6 shrink-0" />}
          {titulo}
        </p>
        {esDireccion ? (
          <>
            <p className="mt-2 text-2xl font-bold leading-tight">{direccion}</p>
            {referencia ? <p className="mt-1 text-lg leading-snug text-ink-secondary">{referencia}</p> : null}
            {visible.antes ? (
              <p className="mt-2 text-base leading-snug text-ink-muted">
                Antes: <span className="line-through">{visible.antes}</span>
              </p>
            ) : null}
          </>
        ) : (
          <p className="mt-2 text-2xl font-bold leading-tight">{visible.nuevo}</p>
        )}
      </div>
      <button
        type="button"
        onClick={entendido}
        className="flex h-14 w-full items-center justify-center bg-brand text-xl font-bold text-on-brand active:bg-brand-strong"
      >
        Entendido
      </button>
    </div>
  );
}
