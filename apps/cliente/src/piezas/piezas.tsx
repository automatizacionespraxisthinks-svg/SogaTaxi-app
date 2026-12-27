import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronLeft, Menu } from 'lucide-react';
import type { CuentaDelCliente, TaxiDelViaje } from '@tax/shared';

export function Cabecera({ titulo, onVolver, onMenu }: { titulo?: string; onVolver?: () => void; onMenu?: () => void }) {
  return (
    <>
      <header className="cabecera">
        {onVolver ? (
          <button type="button" onClick={onVolver} aria-label="Volver">
            <ChevronLeft size={26} />
          </button>
        ) : (
          <img src="/icon-192.png" alt="" />
        )}
        <h1>{titulo ?? 'SOGATAXI'}</h1>
        {onMenu && (
          <button type="button" onClick={onMenu} aria-label="Menú">
            <Menu size={24} />
          </button>
        )}
      </header>
      <div className="franja" />
    </>
  );
}

export function Renglon({ icono, titulo, detalle, fin, onClick }: { icono?: ReactNode; titulo: ReactNode; detalle?: ReactNode; fin?: ReactNode; onClick?: () => void }) {
  const dentro = (
    <>
      {icono}
      <span className="renglon-texto">
        <b>{titulo}</b>
        {detalle && <small>{detalle}</small>}
      </span>
      {fin}
    </>
  );
  return onClick ? (
    <button type="button" className="renglon" onClick={onClick}>
      {dentro}
    </button>
  ) : (
    <div className="renglon">{dentro}</div>
  );
}

/** Chrome desde la 126; los tipos del navegador todavía no lo traen. */
interface VigiaDeCierre {
  onclose: (() => void) | null;
  destroy(): void;
}

export function Hoja({ titulo, onCerrar, children }: { titulo: string; onCerrar: () => void; children: ReactNode }) {
  const cerrar = useRef(onCerrar);
  cerrar.current = onCerrar;
  useEffect(() => {
    // El «atrás» de Android cierra la ventana (27/12/2026): antes se salía de
    // la aplicación con la pregunta abierta. También responde a Escape.
    const Vigia = (window as unknown as { CloseWatcher?: new () => VigiaDeCierre }).CloseWatcher;
    if (Vigia) {
      let vigia: VigiaDeCierre;
      const vigilar = () => {
        vigia = new Vigia();
        // Cada uno sirve una vez, y mientras cancela la ventana no se cierra: queda otro puesto.
        vigia.onclose = () => {
          vigilar();
          cerrar.current();
        };
      };
      vigilar();
      return () => vigia.destroy();
    }
    const tecla = (e: KeyboardEvent) => e.key === 'Escape' && cerrar.current();
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  }, []);
  return (
    <div className="velo" onClick={(e) => e.target === e.currentTarget && onCerrar()}>
      <div className="hoja" role="dialog" aria-modal="true" aria-label={titulo}>
        <h2 className="grande">{titulo}</h2>
        {children}
      </div>
    </div>
  );
}

export const Falla = ({ children }: { children: ReactNode }) =>
  children ? (
    <p className="falla" role="alert">
      {children}
    </p>
  ) : null;

/** El taxi como la gente lo reconoce: el móvil grande, la placa y el nombre del conductor. */
export function Carro({ taxi, de = 'Su conductor' }: { taxi: TaxiDelViaje; de?: string }) {
  return (
    <div className="carro">
      {taxi.movil && (
        <div className="movil">
          <small>Móvil</small>
          <b>{taxi.movil}</b>
        </div>
      )}
      <div>
        {taxi.placa && <span className="placa">{taxi.placa}</span>}
        {taxi.conductor && <b className="conductor">{taxi.conductor}</b>}
        <span className="suave">{de}</span>
      </div>
    </div>
  );
}

export const elTaxi = (t: TaxiDelViaje | null): string => (t?.movil ? `el móvil ${t.movil}` : t?.placa ? `el taxi ${t.placa}` : 'el taxi');
export const delTaxi = (t: TaxiDelViaje | null): string => `d${elTaxi(t)}`;

export function escribirALaOficina(cuenta: CuentaDelCliente, texto: string): string | null {
  return cuenta.oficina.whatsapp ? `https://wa.me/${cuenta.oficina.whatsapp}?text=${encodeURIComponent(texto)}` : null;
}

export const celularLegible = (c: string) => c.replace(/^\+57/, '').replace(/^(\d{3})(\d{3})(\d{4})$/, '$1 $2 $3');

const ZONA = { timeZone: 'America/Bogota' } as const;
export const hora = (iso: string) => new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true, ...ZONA });
const diaDe = (d: Date) => d.toLocaleDateString('en-CA', ZONA);
export function dia(iso: string): string {
  const d = new Date(iso);
  if (diaDe(d) === diaDe(new Date())) return 'Hoy';
  if (diaDe(d) === diaDe(new Date(Date.now() - 86_400_000))) return 'Ayer';
  const texto = d.toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', ...ZONA });
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}
