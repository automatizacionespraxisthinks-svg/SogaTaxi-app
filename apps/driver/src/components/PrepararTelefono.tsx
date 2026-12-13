import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import type { PushState } from '../api/push';
import { esIOS, instalada, pedirInstalacion } from '../api/instalacion';
import { useEstadoInstalacion } from './Instalar';

/**
 * «Prepara el teléfono» (02/12/2026): lo que hay que permitir, a la vista
 * desde que el conductor entra y no cuando ya perdió una carrera.
 *
 * Es la misma tarjeta que tiene la aplicación de Android. Cada permiso se
 * pide con un botón que el conductor toca, no con una ventana que salta
 * sola al abrir: si en el navegador toca «No permitir», la página no puede
 * volver a preguntar y solo quedan los ajustes del teléfono.
 *
 * La ubicación es la única que no deja abrir turno: sin ella el despacho no
 * le ofrece nada. Los avisos y la instalación se piden, pero no bloquean.
 */

export type PermisoDeUbicacion = 'concedido' | 'por-pedir' | 'negado' | 'desconocido';

/**
 * Cómo está el permiso de ubicación sin tener que leer el GPS. Donde el
 * navegador no lo sabe decir (`desconocido`) no se bloquea nada.
 */
export function usePermisoDeUbicacion(): { permiso: PermisoDeUbicacion; pedir: () => void; pidiendo: boolean } {
  const [permiso, setPermiso] = useState<PermisoDeUbicacion>('desconocido');
  const [pidiendo, setPidiendo] = useState(false);
  /** El conductor ya lo permitió en esta sesión, diga lo que diga el navegador. */
  const [dadoAqui, setDadoAqui] = useState(false);

  /*
   * Un solo objeto de permiso para toda la vida de la pantalla (03/12/2026).
   * Antes cada `visibilitychange` hacía otra consulta y le ponía su propia
   * escucha de cambio a un objeto nuevo: se iban acumulando, cada una
   * repetía la consulta y ninguna se quitaba al desmontar.
   */
  const estadoDelPermiso = useRef<PermissionStatus | null>(null);
  const desmontado = useRef(false);

  const leer = useCallback((estado: PermissionStatus) => {
    if (desmontado.current) return;
    setPermiso(estado.state === 'granted' ? 'concedido' : estado.state === 'denied' ? 'negado' : 'por-pedir');
  }, []);

  const consultar = useCallback(async () => {
    if (!('geolocation' in navigator)) return setPermiso('negado');
    // Ya se tiene: su `state` está al día, no hace falta preguntar otra vez.
    if (estadoDelPermiso.current) return leer(estadoDelPermiso.current);
    try {
      const estado = await navigator.permissions.query({ name: 'geolocation' });
      if (desmontado.current) return;
      estadoDelPermiso.current = estado;
      leer(estado);
    } catch {
      if (!desmontado.current) setPermiso('desconocido');
    }
  }, [leer]);

  useEffect(() => {
    desmontado.current = false;
    // Cambiarlo en los ajustes no recarga la página: se escucha el cambio,
    // una sola vez, en el único objeto de permiso.
    const alCambiar = () => {
      if (estadoDelPermiso.current) leer(estadoDelPermiso.current);
    };
    let escuchando: PermissionStatus | null = null;
    let vivo = true;
    void consultar().then(() => {
      // Si se desmontó mientras preguntaba, no queda ninguna escucha colgada.
      if (!vivo) return;
      escuchando = estadoDelPermiso.current;
      escuchando?.addEventListener('change', alCambiar);
    });
    // Al volver de Ajustes se mira otra vez (iPhone no siempre avisa el cambio).
    const alVolver = () => {
      if (document.visibilityState === 'visible') void consultar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      vivo = false;
      desmontado.current = true;
      escuchando?.removeEventListener('change', alCambiar);
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [consultar, leer]);

  const pedir = useCallback(() => {
    if (!('geolocation' in navigator)) return;
    setPidiendo(true);
    navigator.geolocation.getCurrentPosition(
      () => {
        setPidiendo(false);
        setDadoAqui(true);
        void consultar();
      },
      (error) => {
        setPidiendo(false);
        // Sin señal o lento no es «negado»: el permiso sí quedó dado.
        if (error.code !== error.PERMISSION_DENIED) setDadoAqui(true);
        else setDadoAqui(false);
        void consultar();
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  }, [consultar]);

  // iPhone puede seguir diciendo «por pedir» después de permitirla.
  const efectivo: PermisoDeUbicacion = permiso === 'negado' ? 'negado' : dadoAqui ? 'concedido' : permiso;
  return { permiso: efectivo, pedir, pidiendo };
}

interface Paso {
  nombre: string;
  listo: boolean;
  detalle: ReactNode;
  accion?: { texto: string; alPulsar: () => void; ocupado?: boolean };
}

export function PrepararTelefono({
  ubicacion,
  onPedirUbicacion,
  pidiendoUbicacion,
  push,
  onEnablePush,
}: {
  ubicacion: PermisoDeUbicacion;
  onPedirUbicacion: () => void;
  pidiendoUbicacion: boolean;
  push: PushState;
  onEnablePush: () => void;
}) {
  const instalacion = useEstadoInstalacion();
  const pasos: Paso[] = [];

  pasos.push({
    nombre: 'Ubicación',
    listo: ubicacion === 'concedido' || ubicacion === 'desconocido',
    detalle:
      ubicacion === 'negado'
        ? esIOS()
          ? 'Está bloqueada. Abre Ajustes › Privacidad y seguridad › Localización, busca «Conductor» (de SOGATAXI) o «Sitios web de Safari» y elige «Al usar la app».'
          : instalada()
            ? 'Está bloqueada. Mantén presionado el ícono «Conductor» de SOGATAXI › Información de la app › Permisos › Ubicación › Permitir.'
            : 'Está bloqueada. Toca el candado junto a la dirección de la página › Permisos › Ubicación › Permitir.'
        : 'Para ofrecerte las carreras que te quedan cerca.',
    accion:
      ubicacion === 'por-pedir'
        ? { texto: 'Permitir', alPulsar: onPedirUbicacion, ocupado: pidiendoUbicacion }
        : ubicacion === 'negado'
          ? { texto: 'Ya la activé', alPulsar: onPedirUbicacion, ocupado: pidiendoUbicacion }
          : undefined,
  });

  if (push !== 'no-soportado') {
    pasos.push({
      nombre: 'Avisos',
      // Fuera de turno basta el permiso: la suscripción se registra al abrir
      // el turno (03/12/2026, `permitido` es permiso sin suscripción todavía).
      listo: push === 'activo' || push === 'permitido',
      detalle:
        push === 'denegado'
          ? esIOS() && instalada()
            ? 'Están bloqueados. Actívalos en Ajustes › Notificaciones › Conductor.'
            : 'Están bloqueados. Actívalos en los ajustes del navegador para este sitio.'
          : push === 'requiere-instalar'
            ? 'En iPhone solo llegan con la aplicación instalada: haz primero el paso de instalar.'
            : push === 'error'
              ? 'No pudimos activarlos. Revisa la señal y vuelve a intentarlo.'
              : 'Para que suene con el teléfono bloqueado.',
      accion:
        push === 'sin-permiso'
          ? { texto: 'Permitir', alPulsar: onEnablePush }
          : push === 'error'
            ? { texto: 'Reintentar', alPulsar: onEnablePush }
            : undefined,
    });
  }

  if (instalacion !== 'no-aplica') {
    pasos.push({
      nombre: 'Instalar en la pantalla de inicio',
      listo: instalacion === 'instalada',
      detalle:
        instalacion === 'manual-ios'
          ? 'Toca Compartir, abajo en Safari › «Añadir a pantalla de inicio», y ábrela desde el ícono. Adentro tendrás que escribir tu código una vez más.'
          : 'Para recibir las carreras aunque la cierres.',
      accion:
        instalacion === 'puede-instalarse'
          ? { texto: 'Instalar', alPulsar: () => void pedirInstalacion() }
          : undefined,
    });
  }

  const pendientes = pasos.filter((p) => !p.listo);
  const listos = pasos.filter((p) => p.listo);

  if (pendientes.length === 0) {
    return (
      <p className="flex items-center justify-center gap-1.5 text-caption text-ink-muted">
        <Check className="size-4" />
        Teléfono listo para recibir carreras.
      </p>
    );
  }

  return (
    <div className="rounded-lg border border-transparent bg-surface px-4 py-3 text-left shadow-sm">
      <div className="flex items-center gap-3">
        <div className="flex-1">
          <p className="text-lg font-semibold text-ink">Prepara el teléfono</p>
          <p className="text-caption text-ink-secondary">
            {pendientes.length === 1
              ? 'Falta un paso para no perder carreras.'
              : `Faltan ${pendientes.length} pasos para no perder carreras.`}
          </p>
        </div>
        <span className="tone-neutral shrink-0 rounded-full bg-[var(--tone-bg)] px-3 py-1 text-caption font-semibold text-ink">
          {listos.length} de {pasos.length}
        </span>
      </div>

      <div className="tone-neutral mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--tone-bg)]">
        <div className="h-full rounded-full bg-ink" style={{ width: `${(listos.length / pasos.length) * 100}%` }} />
      </div>

      <ul className="mt-1 divide-y divide-[var(--tone-line)] tone-neutral">
        {pendientes.map((paso, indice) => (
          <li key={paso.nombre} className="flex items-center gap-3 py-3">
            <span className="tone-critical flex size-7 shrink-0 items-center justify-center rounded-full border border-[var(--tone-line)] bg-[var(--tone-bg)] text-caption font-bold text-[var(--tone-ink)]">
              {indice + 1}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-base font-semibold text-ink">{paso.nombre}</p>
              <p className="text-caption text-ink-secondary">{paso.detalle}</p>
            </div>
            {paso.accion ? (
              <button
                type="button"
                disabled={paso.accion.ocupado}
                onClick={paso.accion.alPulsar}
                className="h-10 shrink-0 rounded-full bg-brand px-4 text-base font-bold text-on-brand disabled:opacity-60"
              >
                {paso.accion.ocupado ? 'Un momento…' : paso.accion.texto}
              </button>
            ) : null}
          </li>
        ))}
      </ul>

      {listos.length > 0 ? (
        <ul className="tone-neutral space-y-1 border-t border-[var(--tone-line)] pt-2.5">
          {listos.map((paso) => (
            <li key={paso.nombre} className="flex items-center gap-2 text-caption text-ink-secondary">
              <Check className="size-4 shrink-0" />
              {paso.nombre}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
