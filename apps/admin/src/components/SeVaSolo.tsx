import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * Cuánto dura un aviso en pantalla (decisión del 03/12/2026): todos se quitan
 * solos para que no se amontonen. Lo que sigue pendiente se ve en su sitio
 * —Carreras, Reservas, Sistema— y el aviso vuelve si la situación empeora o
 * se repite.
 */
export const DURACION_DE_AVISO_MS = 4000;

/**
 * Envuelve un aviso y lo cierra solo a los 4 segundos. Mientras el ratón está
 * encima no corre el tiempo: así se alcanza a leer y a tocar su botón.
 */
export function SeVaSolo({
  alCerrar,
  children,
  className,
}: {
  alCerrar: () => void;
  children: ReactNode;
  className?: string;
}) {
  const [encima, setEncima] = useState(false);
  // El último `alCerrar`: cambia en cada render y no debe reiniciar el tiempo.
  const cerrar = useRef(alCerrar);
  cerrar.current = alCerrar;

  useEffect(() => {
    if (encima) return;
    const temporizador = window.setTimeout(() => cerrar.current(), DURACION_DE_AVISO_MS);
    return () => window.clearTimeout(temporizador);
  }, [encima]);

  return (
    <div className={className} onMouseEnter={() => setEncima(true)} onMouseLeave={() => setEncima(false)}>
      {children}
    </div>
  );
}
