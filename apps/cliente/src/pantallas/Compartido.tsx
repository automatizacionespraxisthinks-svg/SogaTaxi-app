import { useEffect, useState } from 'react';
import { etapaViva, type EtapaDelViaje, type ViajeCompartido } from '@tax/shared';
import { ErrorDeRed, pedir } from '../api/red';
import { MapaDelViaje } from '../mapa/MapaAlVuelo';
import { Cabecera, Carro } from '../piezas/piezas';
import { COLOR } from './Viaje';

const TITULO: Record<EtapaDelViaje, [string, string]> = {
  buscando: ['Buscando taxi', 'Todavía no tiene conductor'],
  en_camino: ['El taxi va en camino', 'Va a recoger al pasajero'],
  llego: ['El taxi ya llegó', 'Está esperando al pasajero'],
  en_carrera: ['Va en el taxi', 'El viaje está en curso'],
  terminado: ['El viaje ya terminó', ''],
  sin_taxi: ['El viaje no se hizo', ''],
  cancelado: ['El viaje se canceló', ''],
};

/** Lo que abre la persona que recibió el enlace: el taxi en el mapa, sin registrarse. */
export function Compartido({ enlace }: { enlace: string }) {
  const [viaje, setViaje] = useState<ViajeCompartido | null>(null);
  const [vencido, setVencido] = useState(false);
  const [sinRed, setSinRed] = useState(false);
  const seguir = !vencido && (!viaje || etapaViva(viaje.etapa));

  useEffect(() => {
    if (!seguir) return;
    let vivo = true;
    const mirar = () => {
      if (document.visibilityState !== 'visible') return;
      pedir<ViajeCompartido>(`/v1/cliente/compartido/${enlace}`)
        .then((v) => {
          if (!vivo) return;
          setViaje(v);
          setSinRed(false);
        })
        .catch((e: unknown) => {
          if (!vivo) return;
          if (e instanceof ErrorDeRed && e.status === 404) setVencido(true);
          else setSinRed(true);
        });
    };
    mirar();
    const reloj = window.setInterval(mirar, 5000);
    document.addEventListener('visibilitychange', mirar);
    return () => {
      vivo = false;
      window.clearInterval(reloj);
      document.removeEventListener('visibilitychange', mirar);
    };
  }, [enlace, seguir]);

  // Sin salida, quien lo abría en la aplicación se quedaba aquí y no podía pedir (27/12/2026).
  const salida = !seguir && (
    <a className="boton principal" href="/">
      Pedir un taxi
    </a>
  );

  if (vencido || !viaje) {
    return (
      <div className="pantalla">
        <Cabecera />
        <div className="cuerpo al-medio">
          <h2 className="grande">{vencido ? 'Este enlace ya no está disponible' : sinRed ? 'Sin conexión' : 'Abriendo el viaje…'}</h2>
          {vencido && <p className="suave">El viaje terminó hace un rato.</p>}
          {sinRed && !vencido && <p className="suave">Seguimos intentando…</p>}
        </div>
        {salida && <div className="pie">{salida}</div>}
      </div>
    );
  }
  const [titulo, detalle] = TITULO[viaje.etapa];
  return (
    <div className="pantalla">
      <Cabecera />
      <div className={`etapa ${COLOR[viaje.etapa]}`} role="status">
        <b>{titulo}</b>
        {sinRed ? 'Sin conexión. Seguimos intentando…' : detalle}
      </div>
      <div className="sobre-etapa">
        <MapaDelViaje recogida={null} posicion={viaje.taxi?.posicion ?? null} />
      </div>
      {(viaje.taxi || salida) && (
        <div className="hoja">
          {viaje.taxi && <Carro taxi={viaje.taxi} de="Conductor" />}
          {viaje.taxi && etapaViva(viaje.etapa) && !viaje.taxi.posicion && <p className="suave">Esperando la ubicación del taxi.</p>}
          {salida}
        </div>
      )}
    </div>
  );
}
