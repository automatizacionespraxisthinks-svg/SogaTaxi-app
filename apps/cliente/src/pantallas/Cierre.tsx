import { Check, ChevronRight, CircleX, MessageSquare, SearchX } from 'lucide-react';
import { SERVICIO_LABEL, MEDIO_DE_PAGO_LABEL, type CuentaDelCliente, type ViajeDelCliente } from '@tax/shared';
import { Cabecera, Falla, Renglon, celularLegible, dia, elTaxi, escribirALaOficina, hora } from '../piezas/piezas';

function reporte(v: ViajeDelCliente, cuenta: CuentaDelCliente, que: string): string | null {
  const cuando = `${dia(v.pedidoEn).toLowerCase()} a las ${hora(v.pedidoEn)}`;
  const placa = v.taxi?.movil && v.taxi.placa ? ` (${v.taxi.placa})` : '';
  return escribirALaOficina(
    cuenta,
    `Hola, soy ${cuenta.nombre}, celular ${celularLegible(cuenta.celular)}. ${que} ${elTaxi(v.taxi)}${placa}. Lo pedí ${cuando}, en ${v.recogida}.`,
  );
}

/** Los datos del viaje y las dos razones por las que la gente escribe después. */
export function Detalle({ viaje: v, cuenta }: { viaje: ViajeDelCliente; cuenta: CuentaDelCliente }) {
  const olvido = v.taxi && reporte(v, cuenta, 'Se me quedó algo en');
  const problema = reporte(v, cuenta, v.taxi ? 'Tuve un problema con' : 'Tuve un problema al pedir');
  return (
    <>
      <div className="lista">
        <Renglon titulo={v.recogida} detalle={v.indicacion ? `Lo recogimos en · ${v.indicacion}` : 'Lugar de recogida'} />
        {v.taxi && <Renglon titulo={v.taxi.conductor ?? 'Conductor'} detalle={[v.taxi.movil ? `Móvil ${v.taxi.movil}` : null, v.taxi.placa].filter(Boolean).join(' · ')} />}
        <Renglon titulo={MEDIO_DE_PAGO_LABEL[v.medioPago]} detalle={v.servicio ? SERVICIO_LABEL[v.servicio] : 'Forma de pago'} />
      </div>
      {(olvido || problema) && (
        <div className="lista">
          {olvido && <Enlace href={olvido} titulo="Se me quedó algo en el taxi" />}
          {problema && <Enlace href={problema} titulo="Tuve un problema" />}
        </div>
      )}
    </>
  );
}

export const Enlace = ({ href, titulo, detalle }: { href: string; titulo: string; detalle?: string }) => (
  <a className="renglon" href={href} target="_blank" rel="noreferrer">
    <MessageSquare size={24} />
    <span className="renglon-texto">
      <b>{titulo}</b>
      {detalle && <small>{detalle}</small>}
    </span>
    <ChevronRight size={22} />
  </a>
);

/** Cómo terminó: con el viaje hecho, sin taxi o cancelado por la empresa. */
export function Cierre({
  viaje: v,
  cuenta,
  enviando,
  falla,
  onListo,
  onRepetir,
  onMenu,
}: {
  viaje: ViajeDelCliente;
  cuenta: CuentaDelCliente;
  enviando: boolean;
  falla: string;
  onListo: () => void;
  onRepetir: (efectivo: boolean) => void;
  onMenu: () => void;
}) {
  if (v.etapa === 'terminado') {
    return (
      <div className="pantalla">
        <Cabecera onMenu={onMenu} />
        <div className="cuerpo">
          <div className="centro">
            <span className="sello">
              <Check size={36} />
            </span>
            <h2 className="grande">Gracias por viajar con SOGATAXI</h2>
            <p className="suave">
              {dia(v.cerradoEn ?? v.pedidoEn)}, {hora(v.cerradoEn ?? v.pedidoEn)}
            </p>
          </div>
          <Detalle viaje={v} cuenta={cuenta} />
        </div>
        <div className="pie">
          <button type="button" className="boton principal" onClick={onListo}>
            Pedir otro taxi
          </button>
        </div>
      </div>
    );
  }

  const sinTaxi = v.etapa === 'sin_taxi';
  const oficina = escribirALaOficina(cuenta, `Hola, soy ${cuenta.nombre}. Necesito un taxi en ${v.recogida}.`);
  return (
    <div className="pantalla">
      <Cabecera onMenu={onMenu} />
      <div className="cuerpo al-medio">
        <span className={sinTaxi ? 'tono-naranja' : 'suave'}>{sinTaxi ? <SearchX size={64} /> : <CircleX size={64} />}</span>
        <h2 className="grande">{sinTaxi ? 'No encontramos un taxi disponible' : 'Su viaje fue cancelado'}</h2>
        <p>
          {sinTaxi
            ? 'Qué pena con usted. En este momento ningún conductor pudo tomar el servicio.'
            : `${v.canceladoPor === 'driver' ? 'El conductor canceló el servicio.' : 'La oficina canceló el servicio.'} Si todavía lo necesita, pídalo de nuevo.`}
        </p>
        <p className="suave">Lo recogemos en {v.recogida}</p>
        <Falla>{falla}</Falla>
      </div>
      <div className="pie">
        <button type="button" className="boton principal" disabled={enviando || !v.punto} onClick={() => onRepetir(false)}>
          {enviando ? 'Pidiendo…' : sinTaxi ? 'Buscar de nuevo' : 'Pedir de nuevo'}
        </button>
        {sinTaxi && v.medioPago !== 'efectivo' && (
          <button type="button" className="boton" disabled={enviando || !v.punto} onClick={() => onRepetir(true)}>
            Pagar en efectivo y buscar
          </button>
        )}
        {oficina && (
          <a className="boton" href={oficina} target="_blank" rel="noreferrer">
            Escribir a la oficina
          </a>
        )}
        <button type="button" className="boton plano" onClick={onListo}>
          Volver al inicio
        </button>
      </div>
    </div>
  );
}
