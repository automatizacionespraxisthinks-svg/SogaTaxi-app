import { useEffect, useRef, useState } from 'react';
import { Briefcase, Clock, House, Locate, MapPin, Search, Star } from 'lucide-react';
import type { LugarEncontrado } from '@tax/shared';
import { pedir, textoDelError } from '../api/red';
import { deLugar, type Lugar, type Recogida } from '../piezas/estado';
import { Cabecera, Falla, Renglon } from '../piezas/piezas';

export const iconoDelLugar = (nombre: string) =>
  nombre === 'Casa' ? <House size={24} /> : nombre === 'Trabajo' ? <Briefcase size={24} /> : <Star size={24} />;

/** Escribir la dirección: el mismo buscador de la oficina, con sitios, barrios y nomenclatura. */
export function Escribir({
  lugares,
  recientes,
  indicacion,
  onEscoger,
  onUbicarme,
  onEnElMapa,
  onVolver,
}: {
  lugares: Lugar[];
  recientes: Lugar[];
  indicacion?: string;
  onEscoger: (r: Recogida) => void;
  onUbicarme: () => void;
  onEnElMapa: () => void;
  onVolver: () => void;
}) {
  const [texto, setTexto] = useState('');
  const [hallados, setHallados] = useState<LugarEncontrado[] | null>(null);
  const [buscando, setBuscando] = useState(false);
  const [falla, setFalla] = useState('');
  const turno = useRef(0);
  const limpio = texto.trim();

  useEffect(() => {
    const mio = ++turno.current;
    setFalla('');
    if (limpio.length < 3) {
      setHallados(null);
      setBuscando(false);
      return;
    }
    setBuscando(true);
    const reloj = window.setTimeout(() => {
      pedir<{ lugares: LugarEncontrado[] }>('/v1/cliente/buscar', { body: { texto: limpio } })
        .then((r) => mio === turno.current && setHallados(r.lugares))
        .catch((e: unknown) => mio === turno.current && setFalla(textoDelError(e)))
        .finally(() => mio === turno.current && setBuscando(false));
    }, 700);
    return () => window.clearTimeout(reloj);
  }, [limpio]);

  const escoger = (l: LugarEncontrado) =>
    onEscoger({
      direccion: l.nombre,
      barrio: l.detalle?.startsWith('Barrio ') ? l.detalle.slice(7) : null,
      punto: l.punto,
      fuera: null,
      conNombre: l.aproximado ? undefined : l.punto,
      aproximado: l.aproximado,
      escrita: l.aproximado && !l.nombre.startsWith('Barrio ') ? l.punto : undefined,
      indicacion,
    });

  return (
    <div className="pantalla">
      <Cabecera titulo="Escriba la dirección" onVolver={onVolver} />
      <div className="cuerpo">
        <label className="campo marcado buscador">
          <Search size={24} />
          <input
            autoFocus
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            placeholder="Dirección, barrio o sitio"
            aria-label="Dirección, barrio o sitio"
            autoComplete="off"
            enterKeyHint="search"
            maxLength={120}
          />
        </label>
        <div className="lista">
          <Renglon icono={<Locate size={24} />} titulo="Usar mi ubicación actual" onClick={onUbicarme} />
          <Renglon icono={<MapPin size={24} />} titulo="Escoger en el mapa" onClick={onEnElMapa} />
        </div>
        <Falla>{falla}</Falla>
        {(buscando || hallados) && <b>Resultados</b>}
        {buscando && <p className="suave">Buscando…</p>}
        {!buscando && hallados?.length === 0 && (
          <p className="suave">No encontramos «{limpio}». Escríbala de otra forma, por ejemplo «Carrera 11 # 14-20», o escoja el punto en el mapa.</p>
        )}
        {!buscando && hallados && hallados.length > 0 && (
          <div className="lista">
            {hallados.map((l, i) => (
              <Renglon key={i} icono={<MapPin size={24} />} titulo={l.nombre} detalle={l.detalle} onClick={() => escoger(l)} />
            ))}
          </div>
        )}
        {lugares.length + recientes.length > 0 && (
          <>
            <b>Sus lugares</b>
            <div className="lista">
              {lugares.map((l) => (
                <Renglon key={l.nombre} icono={iconoDelLugar(l.nombre)} titulo={l.nombre} detalle={l.direccion} onClick={() => onEscoger(deLugar(l))} />
              ))}
              {recientes.map((l, i) => (
                <Renglon
                  key={i}
                  icono={<Clock size={24} />}
                  titulo={l.direccion}
                  detalle={l.barrio && !l.direccion.includes(l.barrio) ? `Barrio ${l.barrio}` : null}
                  onClick={() => onEscoger(deLugar(l))}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
