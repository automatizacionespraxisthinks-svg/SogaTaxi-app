import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import type { Permiso } from '@tax/shared';
import { ToastProvider, routeTransition } from '@tax/ui';
import { AppShell } from './app/AppShell';
import { AuthGate } from './app/AuthGate';
import { startLive } from './live/store';
import { usePuede, useSesion } from './api/queries';
import { cuandoFaltePermiso } from './api/client';
import { Operacion } from './pages/Operacion';
import { Carreras } from './pages/Carreras';
import { NuevaCarrera } from './pages/NuevaCarrera';
import { Conductores, Vehiculos } from './pages/Flota';
import { FichaConductor } from './pages/FichaConductor';
import { FichaVehiculo } from './pages/FichaVehiculo';
import { Zonas } from './pages/Zonas';
import { Documentos } from './pages/Documentos';
import { Reportes } from './pages/Reportes';
import { Operadoras } from './pages/Operadoras';
import { Mensajes } from './pages/Mensajes';
import { Sistema } from './pages/Sistema';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      // Un 401 o un 403 no se reintentan: no van a mejorar solos y cada
      // reintento retrasa el mensaje que el operador necesita ver.
      retry: (failureCount, error) => {
        const status = (error as { status?: number }).status;
        if (status === 401 || status === 403) return false;
        return failureCount < 2;
      },
    },
  },
});

// Un 403 `FORBIDDEN` puede ser un rol cambiado: se vuelve a pedir la sesión
// para que el menú y los botones muestren los permisos de ahora (03/12/2026).
cuandoFaltePermiso(() => void queryClient.invalidateQueries({ queryKey: ['sesion'] }));

/**
 * Las rutas se cruzan dentro del marco: la barra lateral y la superior no se
 * vuelven a montar, así la navegación no parpadea ni pierde el scroll lateral.
 */
function AnimatedRoutes() {
  const location = useLocation();
  /*
   * La transición es por sección, no por dirección: `/carreras` y
   * `/carreras/<id>` son la misma página con una ficha abierta. Con la
   * dirección entera como clave, abrir una carrera desmontaba la página y el
   * filtro volvía a «Activas» por debajo de la ficha.
   */
  const seccion = `/${location.pathname.split('/')[1] ?? ''}`;

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={seccion}
        variants={routeTransition}
        initial="hidden"
        animate="visible"
        exit="exit"
        className="h-full"
      >
        <Routes location={location}>
          <Route path="/" element={<Operacion />} />
          <Route path="/carreras" element={<Carreras />} />
          <Route path="/carreras/:rideId" element={<Carreras />} />
          <Route
            path="/nueva"
            element={
              <ConPermiso permiso="carreras.crear">
                <NuevaCarrera />
              </ConPermiso>
            }
          />
          {/* Cada sección con su permiso de «ver» (03/12/2026). */}
          {/* Flota se partió en Conductores y Vehículos (05/12/2026). */}
          <Route path="/conductores" element={<ConPermiso permiso="flota.ver"><Conductores /></ConPermiso>} />
          <Route
            path="/conductores/:driverId"
            element={<ConPermiso permiso="flota.ver"><FichaConductor /></ConPermiso>}
          />
          <Route path="/vehiculos" element={<ConPermiso permiso="flota.ver"><Vehiculos /></ConPermiso>} />
          <Route
            path="/vehiculos/:vehicleId"
            element={<ConPermiso permiso="flota.ver"><FichaVehiculo /></ConPermiso>}
          />
          {/* Los enlaces guardados de Flota siguen llegando. */}
          <Route path="/flota" element={<DeFlota />} />
          <Route path="/flota/conductor/:id" element={<DeFlota />} />
          <Route path="/flota/vehiculo/:id" element={<DeFlota />} />
          <Route path="/zonas" element={<ConPermiso permiso="zonas.ver"><Zonas /></ConPermiso>} />
          <Route path="/documentos" element={<ConPermiso permiso="documentos.ver"><Documentos /></ConPermiso>} />
          {/* «Avisos» pasó a ser «Documentos» (29/11/2026): los enlaces guardados siguen llegando. */}
          <Route path="/avisos" element={<Navigate to="/documentos" replace />} />
          <Route
            path="/reportes"
            element={
              <ConPermiso permiso="reportes.ver">
                <Reportes />
              </ConPermiso>
            }
          />
          <Route
            path="/mensajes"
            element={
              <ConPermiso permiso="mensajes.conductores">
                <Mensajes />
              </ConPermiso>
            }
          />
          <Route
            path="/operadoras"
            element={
              <ConPermiso permiso="operadoras.ver">
                <Operadoras />
              </ConPermiso>
            }
          />
          <Route path="/sistema" element={<Sistema />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </motion.div>
    </AnimatePresence>
  );
}

/**
 * Una página entera que pide un permiso: sin él, a Operación. Es para quien
 * llega por un enlace guardado; la barra lateral ya no la enseña.
 */
function ConPermiso({ permiso, children }: { permiso: Permiso; children: ReactNode }) {
  const sesion = useSesion();
  const puede = usePuede();
  if (sesion.isLoading) return null;
  return puede(permiso) ? children : <Navigate to="/" replace />;
}

/**
 * Una dirección vieja de Flota (antes del 05/12/2026) a la de ahora:
 * `/flota?vista=vehiculos` → `/vehiculos`, `/flota/conductor/:id` →
 * `/conductores/:id`, y así. Los demás filtros de la lista se conservan.
 */
function DeFlota() {
  const { pathname, search } = useLocation();
  const { id } = useParams();
  const params = new URLSearchParams(search);
  const vista = params.get('vista');
  params.delete('vista');
  let destino: string;
  if (pathname.startsWith('/flota/conductor/')) destino = `/conductores/${id}`;
  else if (pathname.startsWith('/flota/vehiculo/')) destino = `/vehiculos/${id}`;
  else if (vista === 'vehiculos') destino = '/vehiculos';
  else {
    if (vista === 'campos') params.set('vista', 'campos');
    destino = '/conductores';
  }
  const resto = params.toString();
  return <Navigate to={`${destino}${resto ? `?${resto}` : ''}`} replace />;
}

/** El estado en vivo arranca solo cuando hay sesión: sin ella, todo da 401. */
function LiveWorkspace({ userName }: { userName: string }) {
  useEffect(() => startLive(), []);

  return (
    <BrowserRouter>
      <AppShell userName={userName}>
        <AnimatedRoutes />
      </AppShell>
    </BrowserRouter>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      {/* `reducedMotion="user"` honra la preferencia del sistema en toda la app. */}
      <MotionConfig reducedMotion="user">
        <ToastProvider>
          <AuthGate>{(user) => <LiveWorkspace userName={user.name} />}</AuthGate>
        </ToastProvider>
      </MotionConfig>
    </QueryClientProvider>
  );
}
