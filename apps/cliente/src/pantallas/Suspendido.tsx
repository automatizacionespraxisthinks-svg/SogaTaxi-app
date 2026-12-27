import { Clock, Phone } from 'lucide-react';
import { HORAS_DE_SUSPENSION_DEL_CLIENTE, MAX_CANCELACIONES_DEL_CLIENTE, cuandoPuedePedir, type CuentaDelCliente } from '@tax/shared';
import { Cabecera, escribirALaOficina } from '../piezas/piezas';

/** Canceló muchos taxis seguidos (27/12/2026): cuándo puede volver a pedir, y cómo conseguir uno mientras tanto. */
export function Suspendido({ hasta, cuenta, onMenu }: { hasta: Date; cuenta: CuentaDelCliente; onMenu: () => void }) {
  const oficina = escribirALaOficina(cuenta, `Hola, soy ${cuenta.nombre}. Necesito un taxi.`);
  return (
    <div className="pantalla">
      <Cabecera onMenu={onMenu} />
      <div className="cuerpo al-medio">
        <span className="suave">
          <Clock size={64} />
        </span>
        <h2 className="grande">Podrá pedir {cuandoPuedePedir(hasta)}</h2>
        <p>
          Canceló {MAX_CANCELACIONES_DEL_CLIENTE} taxis seguidos, o no salió cuando llegaron. Por eso la aplicación no le deja pedir durante {HORAS_DE_SUSPENSION_DEL_CLIENTE} horas.
        </p>
        <p className="suave">Si necesita un taxi ahora, comuníquese con la oficina.</p>
      </div>
      <div className="pie">
        {cuenta.oficina.telefono && (
          <a className="boton principal" href={`tel:${cuenta.oficina.telefono}`}>
            <Phone size={22} />
            Llamar a la oficina
          </a>
        )}
        {oficina && (
          <a className="boton" href={oficina} target="_blank" rel="noreferrer">
            Escribir por WhatsApp
          </a>
        )}
      </div>
    </div>
  );
}
