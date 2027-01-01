import { useRef, useState } from 'react';
import { ChevronRight, MapPin, Phone, Share, TriangleAlert } from 'lucide-react';
import {
  HORAS_DE_SUSPENSION_DEL_CLIENTE,
  MAX_CANCELACIONES_DEL_CLIENTE,
  MOTIVOS_DEL_CLIENTE,
  type AntesDeCancelar,
  type CuentaDelCliente,
  type EtapaDelViaje,
  type ViajeDelCliente,
} from '@tax/shared';
import { useAvisos } from '../api/avisos';
import { pedir } from '../api/red';
import { MapaDelViaje } from '../mapa/MapaAlVuelo';
import { Cabecera, Carro, Falla, Hoja, Renglon, delTaxi } from '../piezas/piezas';

export const COLOR: Record<EtapaDelViaje, string> = {
  buscando: 'naranja',
  en_camino: 'azul',
  llego: 'morado',
  en_carrera: 'petroleo',
  terminado: 'tinta',
  sin_taxi: 'gris',
  cancelado: 'gris',
};

export const enMinutos = (m: number) => `Llega en ${m <= 1 ? 'un minuto' : `unos ${m} minutos`}`;

export async function compartir(v: ViajeDelCliente): Promise<'copiado' | null> {
  const url = `${window.location.origin}/v/${v.enlace}`;
  const carro = [v.taxi?.movil ? `móvil ${v.taxi.movil}` : null, v.taxi?.placa ? `placa ${v.taxi.placa}` : null].filter(Boolean).join(', ');
  const text = `Voy en un taxi SOGATAXI${carro ? `, ${carro}` : ''}. Mire por dónde va:`;
  if (navigator.share) {
    // Cerrar la ventana de compartir también llega como error: no es una falla.
    await navigator.share({ text, url }).catch(() => undefined);
    return null;
  }
  await navigator.clipboard.writeText(`${text} ${url}`);
  return 'copiado';
}

/** Desde la tercera se le avisa cuántas lleva; en la última, qué le pasa si sigue (27/12/2026). */
function advertencia(a: AntesDeCancelar | null): string | null {
  if (!a?.cuenta) return null;
  const conEsta = a.lleva + 1;
  if (conEsta >= MAX_CANCELACIONES_DEL_CLIENTE) {
    return `Ya canceló ${a.lleva} taxis seguidos. Si cancela este, no podrá pedir por la aplicación durante ${HORAS_DE_SUSPENSION_DEL_CLIENTE} horas.`;
  }
  if (conEsta < 3) return null;
  return `Ya canceló ${a.lleva} taxis seguidos. Al llegar a ${MAX_CANCELACIONES_DEL_CLIENTE}, no podrá pedir por la aplicación durante ${HORAS_DE_SUSPENSION_DEL_CLIENTE} horas.`;
}

/** El taxi pedido, desde que se busca hasta que termina. */
export function Viaje({
  viaje: v,
  cuenta,
  sinRed,
  onMenu,
  onVolver,
  onCancelar,
}: {
  viaje: ViajeDelCliente;
  cuenta: CuentaDelCliente;
  sinRed: boolean;
  onMenu?: () => void;
  onVolver?: () => void;
  onCancelar: (motivo: string) => Promise<string | null>;
}) {
  const avisos = useAvisos();
  const [cancelando, setCancelando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [falla, setFalla] = useState('');
  const [copiado, setCopiado] = useState(false);
  const [antes, setAntes] = useState<AntesDeCancelar | null>(null);
  // Si ya tenía taxi y volvió a buscar, el conductor no pudo llegar.
  const tuvoTaxi = useRef(false);
  if (v.etapa === 'en_camino' || v.etapa === 'llego') tuvoTaxi.current = true;

  const { titulo, detalle } = {
    buscando: tuvoTaxi.current
      ? { titulo: 'Buscando otro taxi…', detalle: 'El conductor no pudo llegar' }
      : { titulo: 'Buscando su taxi…', detalle: 'Les estamos avisando a los conductores' },
    en_camino: { titulo: 'Su taxi va en camino', detalle: v.minutos !== null ? enMinutos(v.minutos) : 'Ya va hacia usted' },
    llego: { titulo: 'Su taxi ya llegó', detalle: 'Lo está esperando' },
    en_carrera: { titulo: 'Va en su taxi', detalle: 'Buen viaje' },
    terminado: { titulo: 'Viaje terminado', detalle: '' },
    sin_taxi: { titulo: 'No encontramos taxi', detalle: '' },
    cancelado: { titulo: 'Viaje cancelado', detalle: '' },
  }[v.etapa];

  const preguntar = () => {
    setAntes(null);
    setCancelando(true);
    // Si no se alcanza a saber, se cancela sin advertencia: nunca frena la cancelación.
    void pedir<AntesDeCancelar>(`/v1/cliente/viajes/${v.id}/cancelacion`).then(setAntes, () => undefined);
  };
  const cancelar = async (motivo: string) => {
    setEnviando(true);
    setFalla('');
    const error = await onCancelar(motivo);
    setEnviando(false);
    if (error) setFalla(error);
    else setCancelando(false);
  };
  const llamar = cuenta.oficina.telefono && (
    <a className="boton" href={`tel:${cuenta.oficina.telefono}`}>
      <Phone size={22} />
      Llamar a la oficina
    </a>
  );
  const boton = (clase = 'boton') => (
    <button type="button" className={clase} onClick={() => void compartir(v).then((r) => setCopiado(r === 'copiado'), () => undefined)}>
      <Share size={22} />
      {copiado ? 'Enlace copiado' : 'Compartir mi viaje'}
    </button>
  );
  const cancelable = v.etapa === 'buscando' || v.etapa === 'en_camino' || v.etapa === 'llego';

  return (
    <div className="pantalla">
      <Cabecera titulo={onVolver ? 'Su taxi' : undefined} onVolver={onVolver} onMenu={onMenu} />
      <div className={`etapa ${COLOR[v.etapa]}`} role="status">
        <b>{titulo}</b>
        {sinRed ? 'Sin conexión. Seguimos intentando…' : detalle}
      </div>
      <div className="sobre-etapa">
        <MapaDelViaje
          recogida={v.etapa === 'en_carrera' ? null : v.punto}
          posicion={v.taxi?.posicion ?? null}
          buscando={v.etapa === 'buscando'}
        />
      </div>
      <div className="hoja">
        {v.muestra && DE_MUESTRA}
        {v.etapa === 'buscando' && (
          <>
            <div className="campo quieto">
              <MapPin size={24} />
              <span className="renglon-texto">
                <small>Lo recogemos en</small>
                <b>{v.recogida}</b>
              </span>
            </div>
            <p className="suave">
              {avisos === 'activos' && !v.muestra
                ? 'Puede cerrar la aplicación: le avisamos cuando un conductor acepte.'
                : 'Deje abierta la aplicación para ver cuándo acepta un conductor.'}
            </p>
          </>
        )}
        {v.taxi && <Carro taxi={v.taxi} />}
        {v.etapa === 'llego' && <p className="suave">Revise el móvil y la placa antes de subir.</p>}
        {v.etapa === 'en_camino' && (
          <div className="dos">
            {llamar}
            {boton()}
          </div>
        )}
        {v.etapa === 'llego' && llamar}
        {v.etapa === 'en_carrera' && (
          <>
            {boton('boton principal')}
            <a className="boton rojo" href="tel:123">
              <TriangleAlert size={22} />
              Emergencia: llamar al 123
            </a>
          </>
        )}
        {cancelable && (
          <button type="button" className="boton rojo bajo" onClick={preguntar}>
            Cancelar
          </button>
        )}
      </div>
      {cancelando && cancelable && (
        <Hoja titulo="¿Cancelar el taxi?" onCerrar={() => !enviando && setCancelando(false)}>
          <p className="suave">
            {v.etapa === 'buscando'
              ? 'Todavía le estamos buscando conductor.'
              : v.etapa === 'llego'
                ? `El conductor ${delTaxi(v.taxi)} ya está en el lugar.`
                : `El conductor ${delTaxi(v.taxi)} ya va hacia usted.`}
          </p>
          {advertencia(antes) && (
            <p className="advertencia" role="alert">
              {advertencia(antes)}
            </p>
          )}
          <Falla>{falla}</Falla>
          <p>
            <b>Toque el motivo para cancelar:</b>
          </p>
          <div className="lista borde">
            {MOTIVOS_DEL_CLIENTE.map((m) => (
              <Renglon key={m} titulo={m} fin={<ChevronRight size={22} />} onClick={() => !enviando && void cancelar(m)} />
            ))}
          </div>
          <button type="button" className="boton principal" disabled={enviando} onClick={() => setCancelando(false)}>
            {enviando ? 'Cancelando…' : 'No, seguir esperando'}
          </button>
        </Hoja>
      )}
    </div>
  );
}

const DE_MUESTRA = (
  <p>
    <b>Viaje de muestra: no se envía ningún taxi.</b>
  </p>
);

/** Pidió varios: cada taxi por su lado. */
export function Varios({ viajes, sinRed, onAbrir, onMenu }: { viajes: ViajeDelCliente[]; sinRed: boolean; onAbrir: (id: string) => void; onMenu: () => void }) {
  const nombre: Record<EtapaDelViaje, string> = {
    buscando: 'buscando',
    en_camino: 'en camino',
    llego: 'ya llegó',
    en_carrera: 'en carrera',
    terminado: 'terminó',
    sin_taxi: 'no encontramos',
    cancelado: 'cancelado',
  };
  return (
    <div className="pantalla">
      <Cabecera titulo="Sus taxis" onMenu={onMenu} />
      <div className="cuerpo">
        <p className="suave">{viajes[0]!.recogida}</p>
        {viajes[0]!.muestra && DE_MUESTRA}
        {sinRed && <Falla>Sin conexión. Seguimos intentando…</Falla>}
        {viajes.map((v, i) => {
          const abierto = v.etapa !== 'terminado' && v.etapa !== 'sin_taxi' && v.etapa !== 'cancelado';
          const taxi = v.taxi;
          return (
            <div key={v.id} className="lista con-etapa">
              <div className={`mini ${COLOR[v.etapa]}`}>
                Taxi {i + 1}: {nombre[v.etapa]}
              </div>
              <Renglon
                titulo={taxi ? (taxi.movil ? `Móvil ${taxi.movil}` : (taxi.placa ?? 'Taxi')) : v.etapa === 'buscando' ? 'Buscando conductor…' : 'Sin taxi'}
                detalle={
                  taxi
                    ? [taxi.movil ? taxi.placa : null, v.minutos !== null ? enMinutos(v.minutos) : taxi.conductor].filter(Boolean).join(' · ')
                    : v.etapa === 'buscando'
                      ? 'Aquí verá cuál le toca'
                      : null
                }
                fin={abierto ? <ChevronRight size={22} /> : undefined}
                onClick={abierto ? () => onAbrir(v.id) : undefined}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
