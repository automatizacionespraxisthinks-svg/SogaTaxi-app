import { useState } from 'react';
import { ChevronRight, MapPin, Minus, Pencil, Plus } from 'lucide-react';
import {
  MAX_CARRERAS_ACTIVAS,
  MEDIOS_DE_PAGO,
  MEDIO_DE_PAGO_LABEL,
  SERVICIOS,
  type PedidoDelCliente,
  type Servicio,
} from '@tax/shared';
import { leer } from '../api/almacen';
import type { Recogida } from '../piezas/estado';
import { Cabecera, Falla, Hoja } from '../piezas/piezas';

type Medio = (typeof MEDIOS_DE_PAGO)[number];

const DETALLE: Record<Servicio, string> = {
  mascotas: 'Viajo con una mascota',
  licorera: 'Domicilio de licorera',
  cables: 'Necesito cables de inicio para mi carro',
};

export function Confirmar({
  recogida,
  enviando,
  falla,
  onCambiar,
  onPedir,
  onVolver,
}: {
  recogida: Recogida;
  enviando: boolean;
  falla: string;
  onCambiar: () => void;
  onPedir: (p: PedidoDelCliente) => void;
  onVolver: () => void;
}) {
  const [indicacion, setIndicacion] = useState(recogida.indicacion ?? '');
  const [medio, setMedio] = useState<Medio>(() => {
    const ultimo = leer<string>('medio', 'efectivo');
    return (MEDIOS_DE_PAGO as readonly string[]).includes(ultimo) ? (ultimo as Medio) : 'efectivo';
  });
  const [cantidad, setCantidad] = useState(1);
  const [servicio, setServicio] = useState<Servicio | undefined>();
  const [mas, setMas] = useState(false);

  return (
    <div className="pantalla">
      <Cabecera titulo="Su taxi" onVolver={onVolver} />
      <div className="cuerpo">
        <button type="button" className="campo" onClick={onCambiar}>
          <MapPin size={24} />
          <span className="renglon-texto">
            <small>Lo recogemos en</small>
            <b>{recogida.direccion}</b>
          </span>
          <Pencil size={22} />
        </button>
        <label>
          <b>Indicación para el conductor</b> <span className="suave">(opcional)</span>
          <input
            className="campo"
            value={indicacion}
            onChange={(e) => setIndicacion(e.target.value)}
            placeholder="Portón verde, frente al parque"
            maxLength={160}
          />
        </label>
        <div role="group" aria-label="¿Cómo paga?">
          <b>¿Cómo paga?</b>
          <div className="fichas dos">
            {MEDIOS_DE_PAGO.map((m) => (
              <button key={m} type="button" aria-pressed={m === medio} onClick={() => setMedio(m)}>
                {MEDIO_DE_PAGO_LABEL[m]}
              </button>
            ))}
          </div>
        </div>
        <div className="campo">
          <b className="renglon-texto">¿Cuántos taxis?</b>
          <div className="contador">
            <button type="button" aria-label="Un taxi menos" disabled={cantidad <= 1} onClick={() => setCantidad(cantidad - 1)}>
              <Minus size={22} />
            </button>
            <b aria-live="polite">{cantidad}</b>
            <button type="button" aria-label="Un taxi más" disabled={cantidad >= MAX_CARRERAS_ACTIVAS} onClick={() => setCantidad(cantidad + 1)}>
              <Plus size={22} />
            </button>
          </div>
        </div>
        <button type="button" className="campo" onClick={() => setMas(true)}>
          <Plus size={24} />
          <span className="renglon-texto">
            <small>Servicio especial</small>
            <b>{servicio ? DETALLE[servicio] : 'Mascota, licorera, cables…'}</b>
          </span>
          <ChevronRight size={22} />
        </button>
        <Falla>{falla}</Falla>
      </div>
      <div className="pie">
        <button
          type="button"
          className="boton principal"
          disabled={enviando}
          onClick={() =>
            onPedir({
              direccion: recogida.direccion,
              punto: recogida.punto,
              indicacion: indicacion.trim() || undefined,
              medioPago: medio,
              servicio,
              cantidad,
            })
          }
        >
          {enviando ? 'Pidiendo…' : cantidad > 1 ? `Pedir ${cantidad} taxis` : 'Pedir taxi'}
        </button>
        <p className="suave centro chico">El valor se lo informa el conductor.</p>
      </div>
      {mas && (
        <Hoja titulo="¿Necesita algo especial?" onCerrar={() => setMas(false)}>
          <div className="fichas una">
            {[undefined, ...SERVICIOS].map((s) => (
              <button
                key={s ?? 'ninguno'}
                type="button"
                aria-pressed={s === servicio}
                onClick={() => {
                  setServicio(s);
                  setMas(false);
                }}
              >
                {s ? DETALLE[s] : 'No, un taxi normal'}
              </button>
            ))}
          </div>
          <p className="suave">No todos los conductores prestan estos servicios: la búsqueda puede demorar más.</p>
        </Hoja>
      )}
    </div>
  );
}
