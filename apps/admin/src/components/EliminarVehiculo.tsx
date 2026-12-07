import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import { Ban, Trash2 } from 'lucide-react';
import { Banner, Button, Field, Input, Modal, Textarea, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useRefrescarDocumentos } from '../api/documentos';

/**
 * Eliminar un vehículo (06/12/2026), igual que eliminar un conductor: el
 * botón abre la ventana, y ahí hay que escribir el motivo y la placa. La placa
 * escrita a mano evita eliminar otro carro por un clic equivocado; la API la
 * vuelve a comprobar, y tampoco deja si alguien tiene turno abierto en él.
 */
export function EliminarVehiculo({ vehiculo }: { vehiculo: { id: string; plate: string; internalNumber: string | null } }) {
  const toast = useToast();
  const navigate = useNavigate();
  const refrescarTodo = useRefrescarDocumentos();
  const [abierta, setAbierta] = useState(false);
  const [motivo, setMotivo] = useState('');
  const [confirmacion, setConfirmacion] = useState('');
  const [error, setError] = useState<string | null>(null);

  const placa = (texto: string) => texto.toUpperCase().replace(/[\s-]/g, '');
  const listo = motivo.trim().length >= 5 && placa(confirmacion) === placa(vehiculo.plate);
  const nombre = vehiculo.internalNumber ? `el móvil ${vehiculo.internalNumber}` : `el vehículo ${vehiculo.plate}`;

  const cerrar = () => {
    setAbierta(false);
    setMotivo('');
    setConfirmacion('');
    setError(null);
  };

  const eliminar = useMutation({
    mutationFn: () =>
      api.post<{ plate: string; modo: 'borrado' | 'baja' }>(`/v1/admin/vehicles/${vehiculo.id}/eliminar`, {
        motivo: motivo.trim(),
        confirmacion: confirmacion.trim(),
      }),
    onSuccess: async (r) => {
      cerrar();
      // Primero fuera de la ficha: al refrescar, la ficha ya no existe.
      navigate('/vehiculos');
      await refrescarTodo();
      toast.push({
        tone: 'positive',
        title: `Vehículo ${r.plate} eliminado`,
        description:
          r.modo === 'baja'
            ? 'Sus turnos y carreras pasadas se conservan. La placa y el número de móvil quedaron libres.'
            : 'No tenía turnos ni carreras: se borró por completo.',
      });
    },
    onError: (e) => setError((e instanceof ApiError && e.message) || 'No se pudo eliminar. Intente de nuevo.'),
  });

  return (
    <>
      <Button variant="danger-solid" icon={<Trash2 className="size-4" />} onClick={() => setAbierta(true)}>
        Eliminar
      </Button>

      <Modal
        open={abierta}
        onClose={() => {
          if (!eliminar.isPending) cerrar();
        }}
        title={`¿Eliminar ${nombre}?`}
        subtitle={`Placa ${vehiculo.plate}`}
        footer={
          <>
            <Button variant="secondary" disabled={eliminar.isPending} onClick={cerrar}>
              No, volver
            </Button>
            <Button
              variant="danger-solid"
              icon={<Trash2 className="size-4" />}
              disabled={!listo}
              loading={eliminar.isPending}
              onClick={() => {
                setError(null);
                eliminar.mutate();
              }}
            >
              Sí, eliminar vehículo
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5 text-base text-ink-secondary">
            <p>Al eliminarlo:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>Desaparece de Vehículos y nadie puede abrir turno en él.</li>
              <li>Deja de figurar en la ficha de los conductores que lo manejaban.</li>
              <li>Sus turnos y carreras pasadas se conservan con su placa.</li>
              <li>La placa y el número de móvil quedan libres para dar de alta otro vehículo.</li>
            </ul>
            <p className="text-ink">Queda registrado en la auditoría quién lo eliminó, cuándo y por qué.</p>
          </div>

          <Field label="Motivo" htmlFor="motivo-eliminar-vehiculo" required hint="Queda en la auditoría.">
            <Textarea
              id="motivo-eliminar-vehiculo"
              rows={3}
              maxLength={300}
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="Por ejemplo: el carro se vendió"
            />
          </Field>

          <Field label={`Para confirmar, escriba la placa: ${vehiculo.plate}`} htmlFor="confirmar-eliminar-vehiculo" required>
            <Input
              id="confirmar-eliminar-vehiculo"
              autoComplete="off"
              value={confirmacion}
              onChange={(e) => setConfirmacion(e.target.value)}
              className="font-mono uppercase"
            />
          </Field>

          {error ? (
            <Banner tone="critical" icon={<Ban className="size-4" />}>
              {error}
            </Banner>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
