import { useState, useSyncExternalStore } from 'react';
import { Download } from 'lucide-react';
import { estadoInstalacion, pedirInstalacion, suscribirInstalacion } from '@conductor/api/instalacion';
import { Hoja, Renglon } from './piezas';

/** Tenerla como una aplicación más del celular. En Android es un botón; en iPhone, tres pasos. */
export function Instalar() {
  const estado = useSyncExternalStore(suscribirInstalacion, estadoInstalacion);
  const [pasos, setPasos] = useState(false);
  if (estado === 'instalada' || estado === 'no-aplica') return null;
  return (
    <>
      <div className="lista">
        <Renglon
          icono={<Download size={24} />}
          titulo="Instalar en su celular"
          detalle="Queda con su ícono, sin ocupar casi espacio"
          onClick={() => (estado === 'manual-ios' ? setPasos(true) : void pedirInstalacion())}
        />
      </div>
      {pasos && (
        <Hoja titulo="Instalar en su iPhone" onCerrar={() => setPasos(false)}>
          <ol className="pasos">
            <li>Abra esta página en Safari y toque el botón Compartir, el cuadro con la flecha hacia arriba.</li>
            <li>Escoja «Agregar a inicio».</li>
            <li>Abra SOGATAXI desde el ícono nuevo. Allí le pedirá su nombre y su celular una vez más.</li>
          </ol>
          <p className="suave">Instalada, además le avisa cuando el taxi va en camino y cuando llega.</p>
          <button type="button" className="boton principal" onClick={() => setPasos(false)}>
            Entendido
          </button>
        </Hoja>
      )}
    </>
  );
}
