import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DestinoDeDifusion, Mensaje, NovedadDeTurno, ResumenDeDifusiones } from '@tax/shared';
import { api } from './client';
import { conCalma } from '../live/con-calma';

/*
 * Mensajes con los conductores y novedades de turno (02/12/2026).
 *
 * El socket solo avisa de que algo cambió (`tax:mensajes`, `tax:turnos`, que
 * reparte `socket.ts`); el contenido se pide siempre por la API, que es la
 * que comprueba el permiso. Y por si el socket se cayó, cada consulta se
 * refresca sola cada tanto.
 */

export interface ResumenDeConversacion {
  driverId: string;
  ultimo: { texto: string; de: 'oficina' | 'conductor'; at: string };
  sinLeer: number;
}

export interface Conversacion {
  mensajes: Mensaje[];
  turnos: { id: string; startedAt: string; endedAt: string | null; cierre: string | null }[];
  enTurno: boolean;
}

export const EVENTO_DE_MENSAJES = 'tax:mensajes';
export const EVENTO_DE_TURNOS = 'tax:turnos';

function useAlEvento(nombre: string, hacer: (detalle: unknown) => void) {
  // `hacer` cambia en cada render: se guarda el último para no reinscribirse.
  const ultimo = useRef(hacer);
  ultimo.current = hacer;
  useEffect(() => {
    const oyente = (evento: Event) => ultimo.current((evento as CustomEvent).detail);
    window.addEventListener(nombre, oyente);
    return () => window.removeEventListener(nombre, oyente);
  }, [nombre]);
}

/** Cuando llega un mensaje nuevo de un conductor. */
export function useAlLlegarMensaje(hacer: (driverId: string) => void) {
  useAlEvento(EVENTO_DE_MENSAJES, (detalle) => {
    const d = detalle as { driverId?: string; nuevo?: boolean } | undefined;
    if (d?.driverId && d.nuevo) hacer(d.driverId);
  });
}

/**
 * Volver a pedir una consulta sin que una ráfaga de avisos la repita
 * (24/12/2026): en la mañana, cada taxi que abría turno costaba una petición,
 * y con cien seguidos la operadora se quedaba sin cupo para trabajar.
 */
function useRefrescar(clave: readonly unknown[], cadaMs: number): () => void {
  const qc = useQueryClient();
  const texto = JSON.stringify(clave);
  return useMemo(() => conCalma(() => qc.invalidateQueries({ queryKey: JSON.parse(texto) as unknown[] }), cadaMs), [qc, texto, cadaMs]);
}

export function useConversaciones(activo: boolean) {
  const refrescar = useRefrescar(['mensajes', 'lista'], 3_000);
  useAlEvento(EVENTO_DE_MENSAJES, refrescar);
  return useQuery({
    queryKey: ['mensajes', 'lista'],
    queryFn: () => api.get<{ conversaciones: ResumenDeConversacion[] }>('/v1/admin/mensajes'),
    enabled: activo,
    refetchInterval: 30_000,
  });
}

export function useConversacion(driverId: string | null) {
  const qc = useQueryClient();
  useAlEvento(EVENTO_DE_MENSAJES, (detalle) => {
    if ((detalle as { driverId?: string } | undefined)?.driverId === driverId) {
      void qc.invalidateQueries({ queryKey: ['mensajes', 'con', driverId] });
    }
  });
  const refrescar = useRefrescar(['mensajes', 'con', driverId], 5_000);
  useAlEvento(EVENTO_DE_TURNOS, refrescar);
  return useQuery({
    queryKey: ['mensajes', 'con', driverId],
    queryFn: () => api.get<Conversacion>(`/v1/admin/mensajes/${driverId}`),
    enabled: Boolean(driverId),
    refetchInterval: 20_000,
  });
}

export function useNovedadesDeTurno() {
  const refrescar = useRefrescar(['turnos', 'novedades'], 6_000);
  useAlEvento(EVENTO_DE_TURNOS, refrescar);
  return useQuery({
    queryKey: ['turnos', 'novedades'],
    queryFn: () => api.get<{ novedades: NovedadDeTurno[] }>('/v1/admin/turnos/novedades'),
    refetchInterval: 60_000,
  });
}

const clientId = () => crypto.randomUUID();

/**
 * `id` identifica el envío, como en `enviarATodos` (03/12/2026): antes cada
 * llamada estrenaba uno, y un reintento tras perder la respuesta mandaba el
 * mensaje dos veces al conductor.
 */
export const enviarMensaje = (driverId: string, texto: string, id: string) =>
  api.post<Mensaje>(`/v1/admin/mensajes/${driverId}`, { texto, clientId: id });

/**
 * `id` identifica el envío: un reintento del mismo mensaje lleva el mismo, y
 * así el servidor no lo manda dos veces si la primera vez salió pero la
 * respuesta se perdió (03/12/2026).
 */
export const enviarATodos = (texto: string, id: string, para: DestinoDeDifusion) =>
  api.post<{ enviados: number }>('/v1/admin/mensajes/a-todos', { texto, clientId: id, para });

/**
 * A cuántos llegaría un mensaje a varios y los envíos anteriores con cuántos
 * lo leyeron (06/12/2026). Solo mientras la ventana está abierta.
 */
export function useDifusiones(enabled: boolean) {
  return useQuery({
    queryKey: ['mensajes', 'difusiones'],
    queryFn: () => api.get<ResumenDeDifusiones>('/v1/admin/mensajes/a-todos'),
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });
}

export const nuevoIdDeEnvio = clientId;

export const marcarLeida = (driverId: string) => api.post<{ leidos: number }>(`/v1/admin/mensajes/${driverId}/leidos`, {});
