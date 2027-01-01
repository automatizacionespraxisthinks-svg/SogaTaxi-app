import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { ErrorBoundary } from '@tax/ui';
import { App } from './App';
import { adelantarMapa, mapaDibujado } from './mapa/MapaAlVuelo';
import { Compartido } from './pantallas/Compartido';

// El enlace de «Compartir mi viaje» se abre sin registro y sin el resto de la aplicación.
const enlace = /^\/v\/([\w-]+)\/?$/.exec(window.location.pathname)?.[1];

adelantarMapa();

/*
 * La copia para abrir al instante y recibir los avisos (`sw.ts`). La primera
 * vez espera a que el mapa se vea, o cinco segundos: guardarla baja lo mismo
 * otra vez y le quitaba la señal (31/12/2026).
 */
if ('serviceWorker' in navigator) {
  const cinco = new Promise((listo) => window.setTimeout(listo, 5000));
  void (navigator.serviceWorker.controller ? Promise.resolve() : Promise.race([mapaDibujado, cinco]))
    .then(() => navigator.serviceWorker.register(import.meta.env.DEV ? '/dev-sw.js?dev-sw' : '/sw.js', { scope: '/', type: import.meta.env.DEV ? 'module' : 'classic' }))
    .catch(() => undefined);
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <ErrorBoundary description="Toque «Recargar» para seguir. Si pidió un taxi, sigue pedido.">
      {enlace ? <Compartido enlace={enlace} /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
