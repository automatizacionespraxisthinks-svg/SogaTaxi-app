import { useEffect, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { History, MapPin, User } from 'lucide-react';
import { cn } from '@tax/ui';

/**
 * La lista que se abre bajo un campo para escoger con el teclado en vez de
 * digitar (01/01/2027): los nombres y los lugares de «Nueva carrera».
 *
 *  - ↓ y ↑ mueven, Enter escoge, Esc cierra la lista sin limpiar lo escrito.
 *  - Tab también escoge, pero solo si ya se movió con las flechas: pasar de
 *    campo sin más no cambia nada.
 */

export interface OpcionRapida {
  clave: string;
  icono: 'persona' | 'reciente' | 'lugar';
  texto: string;
  detalle: string;
}

const ICONOS = { persona: User, reciente: History, lugar: MapPin };

/**
 * Qué opción está marcada y las teclas. `inicial` es la que sale marcada al
 * abrirse (-1, ninguna): con una marcada, el Enter la escoge.
 */
export function useListaRapida({ cuantas, inicial, alEscoger }: { cuantas: number; inicial: number; alEscoger: (i: number, conTab: boolean) => void }) {
  const [abierta, setAbierta] = useState(false);
  const [movida, setMovida] = useState<{ i: number; conTeclas: boolean } | null>(null);
  const marcada = movida && movida.i < cuantas ? movida.i : inicial < cuantas ? inicial : -1;
  const visible = abierta && cuantas > 0;

  const abrir = () => {
    setAbierta(true);
    setMovida(null);
  };
  const cerrar = () => {
    setAbierta(false);
    setMovida(null);
  };
  const marcar = (i: number) => {
    if (i !== marcada) setMovida({ i, conTeclas: false });
  };
  const escoger = (i: number, conTab = false) => {
    cerrar();
    alEscoger(i, conTab);
  };

  const teclas = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && cuantas > 0) {
      e.preventDefault();
      setAbierta(true);
      const baja = e.key === 'ArrowDown';
      // Cerrada, la primera flecha solo la abre: se ve qué está marcado antes de moverse.
      const i = !visible ? Math.max(marcada, 0) : baja ? (marcada + 1) % cuantas : marcada <= 0 ? cuantas - 1 : marcada - 1;
      setMovida({ i, conTeclas: true });
    } else if (e.key === 'Enter' && !e.shiftKey && visible && marcada >= 0) {
      // Este Enter escoge; el de crear la carrera es el siguiente.
      e.preventDefault();
      escoger(marcada);
    } else if (e.key === 'Tab' && !e.shiftKey && visible && movida?.conTeclas && marcada >= 0) {
      escoger(marcada, true);
    } else if (e.key === 'Escape' && visible) {
      // Cierra la lista, no limpia el formulario.
      e.preventDefault();
      cerrar();
    }
  };

  return { visible, marcada, conTeclas: movida?.conTeclas ?? false, abrir, cerrar, marcar, escoger, teclas };
}

export function ListaRapida({
  id,
  etiqueta,
  opciones,
  lista,
  ayuda,
}: {
  id: string;
  etiqueta: string;
  opciones: OpcionRapida[];
  lista: ReturnType<typeof useListaRapida>;
  ayuda: ReactNode;
}) {
  // En una pantalla baja la lista se desplaza: la marcada con las flechas queda a la vista.
  const { visible, marcada, conTeclas } = lista;
  useEffect(() => {
    if (visible && conTeclas) document.getElementById(`${id}-${marcada}`)?.scrollIntoView({ block: 'nearest' });
  }, [id, visible, marcada, conTeclas]);

  if (!visible) return null;
  return (
    <div className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-md border border-line-strong bg-surface shadow-lg">
      <ul id={id} role="listbox" aria-label={etiqueta} className="max-h-80 overflow-auto py-1">
        {opciones.map((o, i) => {
          const Icono = ICONOS[o.icono];
          return (
            <li
              key={o.clave}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === lista.marcada}
              // `mousedown` y no `click`: se adelanta a la pérdida del foco.
              onMouseDown={(e) => {
                e.preventDefault();
                lista.escoger(i);
              }}
              // `mousemove` y no `mouseenter`: con el ratón quieto donde se abre
              // la lista, el Enter elegía la sugerencia de debajo en vez de lo escrito.
              onMouseMove={() => lista.marcar(i)}
              className={cn(
                'flex cursor-pointer items-center gap-3 px-4 py-2.5',
                i === lista.marcada ? 'bg-ink text-on-ink' : 'text-ink hover:bg-surface-sunk',
              )}
            >
              <Icono className="size-5 shrink-0 opacity-70" />
              <span className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
                <span className="block min-w-0 text-lg font-semibold sm:flex-1 sm:truncate">{o.texto}</span>
                <span className="block text-base opacity-70 sm:max-w-[45%] sm:shrink-0 sm:truncate">{o.detalle}</span>
              </span>
            </li>
          );
        })}
      </ul>
      <p className="border-t border-line bg-surface-sunk px-4 py-1.5 text-caption text-ink-secondary">{ayuda}</p>
    </div>
  );
}
