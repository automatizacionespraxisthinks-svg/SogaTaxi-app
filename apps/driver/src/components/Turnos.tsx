import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ServicioDeHoy, TurnoDelConductor } from '@tax/shared';
import { Button, cn } from '@tax/ui';
import { ApiError, api } from '../api/client';

/**
 * Los turnos por barrio en la PWA (etapa 3, 11/12/2026): las pantallas 1 y 4
 * del conductor aprobadas en `dibujo-turnos.html`. Es lo que usa el iPhone;
 * Android tiene las mismas en su aplicación.
 *
 * Con una oficina sin turnos (`activos` en falso, o sin `turno` en `/me`) nada
 * de esto se muestra y la pantalla es la de siempre.
 */

const hora = (iso: string) => new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
const servicios = (n: number) => (n === 1 ? '1 servicio' : `${n} servicios`);

function mensajeDe(error: unknown, sinSenal: string): string {
  if (error instanceof ApiError && error.status > 0 && error.status < 500) return error.message;
  return sinSenal;
}

/** Entrar o salir de la cola. Devuelve el estado nuevo, o el error para mostrarlo. */
export async function cambiarTurno(accion: 'entrar' | 'salir'): Promise<TurnoDelConductor | string> {
  try {
    return await api.post<TurnoDelConductor>(`/v1/driver/turno/${accion}`);
  } catch (error) {
    return mensajeDe(error, 'Sin señal. Intenta de nuevo.');
  }
}

/** El puesto cambia cuando otros salen: se vuelve a preguntar cada 15 s con la pantalla a la vista. */
export function useTurnosAlDia(activos: boolean, buscando: boolean, alLlegar: (turnos: TurnoDelConductor) => void): void {
  useEffect(() => {
    if (!activos) return;
    const pedir = () => {
      if (document.visibilityState !== 'visible') return;
      void api.get<TurnoDelConductor>('/v1/driver/turno').then(alLlegar).catch(() => undefined);
    };
    // Mientras falta la primera ubicación se mira seguido, cada 3 s.
    const id = window.setInterval(pedir, buscando ? 3_000 : 15_000);
    return () => window.clearInterval(id);
  }, [activos, buscando, alLlegar]);
}

function AvisoEnTinta({ titulo, children }: { titulo: string; children: ReactNode }) {
  return (
    <div className="w-full rounded-lg bg-ink p-3.5 text-left text-white">
      <b className="block text-xl">{titulo}</b>
      {children}
    </div>
  );
}

/** El bloque central con turnos: dónde está, cuántos hay y, si ya entró, su puesto. */
export function BloqueDeTurno({ turnos }: { turnos: TurnoDelConductor }) {
  const { turno, aqui } = turnos;
  if (turno) {
    const cola = turnos.colas.find((c) => c.id === turno.colaId);
    return (
      <div className="flex w-full flex-col items-center gap-1.5 text-on-brand">
        {turno.conservaHasta ? (
          <AvisoEnTinta titulo="Saliste del barrio">
            Conservas tu puesto si vuelves antes de las {hora(turno.conservaHasta)}.
          </AvisoEnTinta>
        ) : turno.puesto === 1 ? (
          <AvisoEnTinta titulo="Eres el primero de la cola">
            El próximo servicio de este barrio es tuyo. Ten el celular a la mano.
          </AvisoEnTinta>
        ) : turno.puesto === 2 ? (
          <AvisoEnTinta titulo="Estás de 2 en la cola">Pronto te toca. Ten el celular a la mano.</AvisoEnTinta>
        ) : null}
        <p className="mt-2 break-words text-[2rem] font-bold leading-tight">{turno.cola}</p>
        <p className="text-lg">Tu puesto</p>
        <p className="tnum text-[6rem] font-bold leading-none">{turno.puesto}</p>
        <p className="text-lg">
          <b>{turno.de === 1 ? 'de 1 enturnado' : `de ${turno.de} enturnados`}</b>
          {cola ? ` · ${servicios(cola.serviciosHoy)} hoy` : null}
        </p>
        {!turno.conservaHasta && turno.puesto > 2 ? (
          <p className="text-base">Si sales del barrio, tienes {turnos.esperaFueraMin ?? 3} minutos para volver.</p>
        ) : null}
      </div>
    );
  }
  if (aqui) {
    const cola = turnos.colas.find((c) => c.id === aqui.id);
    const enCola = cola?.enCola ?? 0;
    return (
      <div className="flex w-full flex-col items-center gap-1.5 text-on-brand">
        <p className="text-lg">Estás en</p>
        <p className="break-words text-[2rem] font-bold leading-tight">{aqui.nombre}</p>
        <div className="mt-1 w-full rounded-lg bg-surface p-4 text-center text-ink">
          <p className="tnum text-[2.5rem] font-bold leading-none">{enCola}</p>
          <p>{enCola === 1 ? 'enturnado en este barrio' : 'enturnados en este barrio'}</p>
          <p className="mt-2">
            <b>{servicios(cola?.serviciosHoy ?? 0)}</b> hoy
          </p>
        </div>
        <p className="mt-1 text-base">Igual puedes recibir carreras cercanas.</p>
      </div>
    );
  }
  // Recién abierto el turno falta la primera ubicación (15/12/2026): eso no es
  // estar fuera de un barrio. Una oficina sin actualizar no manda `ubicado`.
  if (turnos.ubicado === false) {
    return (
      <div className="flex w-full flex-col items-center gap-2 text-on-brand">
        <LoaderCircle className="size-9 animate-spin" />
        <p className="text-[1.875rem] font-bold leading-tight">Buscando tu ubicación…</p>
        <p className="text-lg">En un momento te decimos en qué barrio estás.</p>
      </div>
    );
  }
  return (
    <div className="flex w-full flex-col items-center gap-2 text-on-brand">
      <p className="text-display font-semibold tracking-[-0.02em]">Esperando carrera</p>
      <p className="text-lg">
        Aquí no hay cola: recibes las carreras que te queden cerca. Para enturnarte debes estar en un barrio.
      </p>
    </div>
  );
}

/** Una pantalla encima de la de turno, con «‹ Volver». */
export function Encima({ titulo, onVolver, children }: { titulo: string; onVolver: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-canvas">
      <div className="flex items-center gap-2 bg-surface px-2 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] shadow-sm">
        <button
          type="button"
          onClick={onVolver}
          className="rounded-full border-[1.5px] border-ink px-4 py-1.5 text-base font-bold text-ink active:bg-surface-sunk"
        >
          ‹ Volver
        </button>
        <b className="text-lg text-ink">{titulo}</b>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-[env(safe-area-inset-bottom)]">{children}</div>
    </div>
  );
}

/** «Ver otros barrios»: cuántos hay enturnados y cuántos servicios han salido hoy en cada uno. */
export function OtrosBarrios({ turnos, onVolver }: { turnos: TurnoDelConductor; onVolver: () => void }) {
  const aqui = turnos.turno?.colaId ?? turnos.aqui?.id;
  const filas = [...turnos.colas].sort(
    (a, b) => Number(b.id === aqui) - Number(a.id === aqui) || b.enCola - a.enCola || b.serviciosHoy - a.serviciosHoy,
  );
  return (
    <Encima titulo="Enturnados por barrio" onVolver={onVolver}>
      <div className="grid grid-cols-[1fr_4.5rem_5rem] items-center gap-x-2 bg-surface-sunk px-4 py-2 text-caption font-bold text-ink-muted">
        <span>Barrio</span>
        <span className="text-center">En turno</span>
        <span className="text-center leading-tight">Servicios hoy</span>
      </div>
      <div className="bg-surface">
        {filas.map((c) => (
          <div
            key={c.id}
            className={cn(
              'grid grid-cols-[1fr_4.5rem_5rem] items-center gap-x-2 border-b border-line px-4 py-3',
              c.id === aqui && 'bg-surface-sunk',
            )}
          >
            <span className={cn('min-w-0 break-words text-lg text-ink', c.id === aqui && 'font-bold')}>
              {c.nombre}
              {c.id === aqui ? <small className="block text-caption font-normal text-ink-muted">Estás aquí</small> : null}
            </span>
            <b className="tnum text-center text-xl text-ink">{c.enCola}</b>
            <b className="tnum text-center text-xl text-ink">{c.serviciosHoy}</b>
          </div>
        ))}
      </div>
      <p className="mt-auto p-4 text-caption text-ink-muted">
        Los servicios se cuentan desde las 5 a. m. Para enturnarte debes estar en el barrio.
      </p>
    </Encima>
  );
}

/**
 * «Corregir una dirección» (pantalla 4): elige un servicio de hoy, confirma y
 * listo. No escribe nada: la oficina ve dónde recogió al cliente.
 */
export function CorregirDireccion({ onVolver }: { onVolver: () => void }) {
  const [lista, setLista] = useState<ServicioDeHoy[] | null | 'fallo'>(null);
  const [elegido, setElegido] = useState<ServicioDeHoy | null>(null);
  const [enviado, setEnviado] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string>();

  const cargar = useCallback(() => {
    setLista(null);
    api
      .get<ServicioDeHoy[]>('/v1/driver/rides/hoy')
      .then(setLista)
      .catch(() => setLista('fallo'));
  }, []);
  useEffect(cargar, [cargar]);

  const volver = () => {
    if (enviado || !elegido) return onVolver();
    setElegido(null);
    setError(undefined);
  };

  const enviar = () => {
    if (!elegido) return;
    setEnviando(true);
    setError(undefined);
    api
      .post(`/v1/driver/rides/${elegido.rideId}/direccion-mal`)
      .then(() => setEnviado(true))
      .catch((e: unknown) => setError(mensajeDe(e, 'Sin señal. Intenta de nuevo.')))
      .finally(() => setEnviando(false));
  };

  return (
    <Encima titulo="Corregir dirección" onVolver={volver}>
      {enviado ? (
        <>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-surface p-6 text-center text-ink">
            <p className="text-[4rem] font-bold leading-none text-estado-disponible">✓</p>
            <p className="text-2xl font-bold">Gracias</p>
            <p className="text-lg">La oficina va a revisar la dirección.</p>
          </div>
          <div className="bg-surface p-4">
            <Button variant="primary" size="touch" className="w-full" onClick={onVolver}>
              Listo
            </Button>
          </div>
        </>
      ) : elegido ? (
        <>
          <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-surface p-6 text-center text-ink">
            <p className="text-2xl font-bold leading-tight">¿Esta dirección estaba mal ubicada?</p>
            <div className="w-full rounded-lg bg-canvas p-4">
              <b className="block break-words text-xl">{elegido.direccion}</b>
              {elegido.barrio ? <span>Barrio {elegido.barrio}</span> : null}
            </div>
            <p className="text-lg">La oficina verá dónde recogiste al cliente.</p>
            {error ? <p className="text-base font-semibold text-danger">{error}</p> : null}
          </div>
          <div className="flex flex-col gap-2.5 bg-surface p-4">
            <Button variant="primary" size="touch" className="w-full text-xl font-bold" disabled={enviando} onClick={enviar}>
              {enviando ? 'Enviando…' : 'Sí, enviar'}
            </Button>
            <Button variant="outline" size="touch" className="w-full" disabled={enviando} onClick={volver}>
              No, volver
            </Button>
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-2.5 p-4">
          {lista === null ? (
            <p className="text-lg text-ink-muted">Buscando tus servicios de hoy…</p>
          ) : lista === 'fallo' ? (
            <>
              <p className="text-xl font-bold text-ink">No se pudieron traer tus servicios</p>
              <p className="text-lg text-ink-muted">Revisa la señal e intenta de nuevo.</p>
              <Button variant="outline" size="touch" onClick={cargar}>
                Intentar de nuevo
              </Button>
            </>
          ) : lista.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-2xl font-bold text-ink">Hoy no has hecho servicios</p>
              <p className="mt-1 text-lg text-ink-muted">Aquí aparecerán cuando termines el primero.</p>
            </div>
          ) : (
            <>
              <p className="text-lg font-bold text-ink">¿Cuál estaba mal ubicada?</p>
              {lista.map((s) => (
                <button
                  key={s.rideId}
                  type="button"
                  disabled={s.avisada}
                  onClick={() => setElegido(s)}
                  className="flex flex-col rounded-lg border border-line bg-surface p-3.5 text-left disabled:opacity-60"
                >
                  <small className="text-caption text-ink-muted">{hora(s.hora)}</small>
                  <b className="break-words text-lg text-ink">{s.direccion}</b>
                  {s.barrio ? <span className="text-base text-ink-muted">Barrio {s.barrio}</span> : null}
                  {s.avisada ? <span className="text-caption font-bold text-estado-disponible">Ya avisaste de esta</span> : null}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </Encima>
  );
}
