import { useState } from 'react';
import { Ban, FileClock, ShieldCheck, X } from 'lucide-react';
import { cn } from '@tax/ui';
import { api } from '../api/client';

/** Lo que manda la API en `/v1/driver/rides/me` por cada documento vencido o por vencer. */
export interface AvisoDeDocumentos {
  /** El recordatorio; con él se avisa que lo leyó. Vacío si no se anotó. */
  id?: string;
  /** Ya lo cerró con la X en este plazo: no se vuelve a mostrar. */
  visto?: boolean;
  clase: string;
  /** «SOAT», «Licencia de conducción»… */
  nombre?: string;
  placa?: string | null;
  fecha?: string;
  vencido: boolean;
  dias: number;
  texto: string;
  /** Con esto vencido no puede abrir turno: la empresa activó el bloqueo. */
  bloquea: boolean;
}

/** La oficina lo dejó trabajar con algo vencido, hasta una fecha. */
export interface ExcepcionDeDocumentos {
  de: 'conductor' | 'vehiculo';
  placa?: string | null;
  hasta: string;
}

const fecha = (iso: string) =>
  new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', timeZone: 'America/Bogota' });

/**
 * Los documentos que se le vencen (29/11/2026).
 *
 *  - Lo que lo bloquea: franja roja «No puedes iniciar turno», sin X: no se
 *    va hasta que la oficina actualice la fecha.
 *  - La excepción: «Habilitado por la oficina hasta…», en negro.
 *  - El recordatorio: dorado, más intenso cuanto más cerca está. Tiene una X;
 *    al cerrarlo se le avisa a la oficina que lo leyó, y no vuelve a salir
 *    hasta el siguiente plazo.
 */
/**
 * Los recordatorios que el conductor ya cerró, mientras la app esté abierta.
 * Fuera del componente: la pantalla de turno se vuelve a montar al pasar por
 * una oferta o una carrera, y el aviso cerrado no debe volver a salir.
 */
const cerradosEnEstaSesion = new Set<string>();

export function AvisosDeDocumentos({
  avisos: todos,
  excepciones = [],
  placa,
}: {
  avisos: AvisoDeDocumentos[];
  excepciones?: ExcepcionDeDocumentos[];
  /** Con turno abierto, la placa del turno: los papeles de otros carros no le aplican. */
  placa?: string;
}) {
  const [cerrados, setCerrados] = useState<Set<string>>(() => new Set(cerradosEnEstaSesion));
  const avisos = placa ? todos.filter((a) => !a.placa || a.placa.toUpperCase() === placa.toUpperCase()) : todos;
  const bloqueos = avisos.filter((a) => a.bloquea);
  const recordatorios = avisos.filter((a) => !a.bloquea && !a.visto && !(a.id && cerrados.has(a.id)));
  if (bloqueos.length === 0 && recordatorios.length === 0 && excepciones.length === 0) return null;

  const cerrar = (aviso: AvisoDeDocumentos) => {
    if (!aviso.id) return;
    cerradosEnEstaSesion.add(aviso.id);
    setCerrados((c) => new Set(c).add(aviso.id!));
    // Si no hay señal, vuelve a salir la próxima vez: no se pierde nada.
    void api.post(`/v1/driver/rides/avisos/${aviso.id}/visto`).catch(() => undefined);
  };

  return (
    <div className="w-full space-y-2.5 text-left">
      {bloqueos.length > 0 ? (
        <div role="alert" className="overflow-hidden rounded-lg bg-danger-fill text-white shadow-sm">
          <p className="flex items-center gap-2.5 px-4 pt-3 text-xl font-bold">
            <Ban className="size-6 shrink-0" />
            {/* Si solo son papeles de un carro, con otro carro sí puede trabajar. */}
            {bloqueos.some((a) => !a.placa) ? 'No puedes iniciar turno' : 'Con este vehículo no puedes iniciar turno'}
          </p>
          <ul className="space-y-1 px-4 pb-1 pt-1.5">
            {bloqueos.map((a) => (
              <li key={`${a.clase}-${a.placa ?? ''}`} className="text-lg font-medium leading-snug">
                {a.texto}
              </li>
            ))}
          </ul>
          <p className="bg-black/15 px-4 py-2.5 text-base leading-snug">
            Lleva el documento renovado a la oficina para que actualicen la fecha.
          </p>
        </div>
      ) : null}

      {excepciones.map((e) => (
        <p
          key={`${e.de}-${e.placa ?? ''}`}
          className="flex items-start gap-2.5 rounded-lg bg-ink px-4 py-3 text-lg font-medium leading-snug text-on-ink"
        >
          <ShieldCheck className="mt-0.5 size-6 shrink-0 text-brand" />
          <span>
            Habilitado por la oficina hasta el {fecha(e.hasta)}
            {e.de === 'vehiculo' && e.placa ? ` (vehículo ${e.placa})` : ''}. Pon al día el documento antes.
          </span>
        </p>
      ))}

      {recordatorios.map((a) => {
        // A una semana o menos, el aviso se pone más fuerte.
        const cerca = a.vencido || a.dias <= 7;
        return (
          <div
            key={`${a.clase}-${a.placa ?? ''}-${a.texto}`}
            role="status"
            className={cn(
              'flex items-start gap-3 rounded-lg border py-3 pl-4 pr-2',
              cerca ? 'border-brand-strong bg-brand text-on-brand' : 'border-[var(--brand-line)] bg-[var(--brand-tint)] text-ink',
            )}
          >
            <FileClock className="mt-0.5 size-6 shrink-0" />
            <p className="min-w-0 flex-1 text-lg font-semibold leading-snug">{a.texto}</p>
            {a.id ? (
              <button
                type="button"
                onClick={() => cerrar(a)}
                aria-label="Ya lo leí: cerrar el aviso"
                className="-my-1 flex size-11 shrink-0 items-center justify-center rounded-full active:bg-black/10"
              >
                <X className="size-6" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
