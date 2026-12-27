import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { ErrorBoundary } from '@tax/ui';
import { App } from './App';
import { Compartido } from './pantallas/Compartido';

// El enlace de «Compartir mi viaje» se abre sin registro y sin el resto de la aplicación.
const enlace = /^\/v\/([\w-]+)\/?$/.exec(window.location.pathname)?.[1];

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <ErrorBoundary description="Toque «Recargar» para seguir. Si pidió un taxi, sigue pedido.">
      {enlace ? <Compartido enlace={enlace} /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
