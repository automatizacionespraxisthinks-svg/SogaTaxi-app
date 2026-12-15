import { useEffect, type ReactNode } from 'react';
import { MapPin, Pencil } from 'lucide-react';
import { MapaParaEscoger } from '../mapa/Mapa';
import type { EstadoDeRecogida } from '../piezas/estado';
import { Cabecera, Falla } from '../piezas/piezas';

/** El mapa con el pin y la dirección. Es el inicio, y también cómo se guarda «Casa» o «Trabajo». */
export function Escoger({
  recogida,
  pregunta,
  letrero,
  boton,
  chips,
  aviso,
  titulo,
  onVolver,
  onMenu,
  onEscribir,
  onListo,
}: {
  recogida: EstadoDeRecogida;
  pregunta: string;
  letrero: string;
  boton: string;
  chips?: ReactNode;
  aviso?: string | null;
  titulo?: string;
  onVolver?: () => void;
  onMenu?: () => void;
  onEscribir: () => void;
  onListo: () => void;
}) {
  const { valor, mover, ubicarme, gps } = recogida;
  const vacio = valor === null;
  useEffect(() => {
    if (vacio) ubicarme();
    // Solo al abrir: después manda lo que escoja la persona.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const texto = valor
    ? valor.cargando
      ? 'Buscando la dirección…'
      : valor.direccion
    : gps === 'buscando'
      ? 'Buscando su ubicación…'
      : 'Escriba la dirección o mueva el mapa';
  const ayuda = valor?.fuera
    ? `Ese punto queda en ${valor.fuera}. Hasta allá no prestamos el servicio.`
    : valor?.aproximado
      ? 'Mueva el mapa hasta el punto exacto.'
      : null;

  return (
    <div className="pantalla">
      <Cabecera titulo={titulo} onVolver={onVolver} onMenu={onMenu} />
      <MapaParaEscoger punto={valor?.punto ?? null} letrero={letrero} onMover={mover} onUbicarme={ubicarme} ubicando={gps === 'buscando'} />
      <div className="hoja">
        <h2 className="grande">{pregunta}</h2>
        <button type="button" className="campo marcado" onClick={onEscribir}>
          <MapPin size={24} />
          <span className="renglon-texto">
            <b>{texto}</b>
            {valor?.barrio && !valor.direccion.includes(valor.barrio) && <small>Barrio {valor.barrio}</small>}
          </span>
          <Pencil size={22} />
        </button>
        {ayuda && <Falla>{ayuda}</Falla>}
        {!ayuda && gps === 'impreciso' && <p className="suave">Su ubicación no es exacta. Revise el punto en el mapa.</p>}
        {!ayuda && !valor && gps === 'negado' && <p className="suave">No pudimos ver su ubicación. Puede escribir la dirección o mover el mapa.</p>}
        {aviso && <Falla>{aviso}</Falla>}
        {chips}
        <button type="button" className="boton principal" disabled={!valor || valor.cargando || Boolean(ayuda)} onClick={onListo}>
          {boton}
        </button>
      </div>
    </div>
  );
}
