import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { Fingerprint } from 'lucide-react';
import { Card, EmptyState, Skeleton, Tabs, transition } from '@tax/ui';
import { usePuede, useSesion } from '../api/queries';
import { Bitacora } from '../components/sistema/Bitacora';
import { Conexiones } from '../components/sistema/Conexiones';
import { RolesAdmin } from '../components/RolesAdmin';
import { UsuariosAdmin } from '../components/UsuariosAdmin';
import { DatosPersonales } from '../components/DatosPersonales';

type Tab = 'usuarios' | 'roles' | 'conexiones' | 'bitacora' | 'datos';

/**
 * Sistema (29/11/2026), en cinco pestañas: las cuentas de la oficina, qué
 * puede hacer cada rol, las conexiones con lo de fuera (WhatsApp, Google,
 * n8n y la app), la bitácora y los datos personales. Cada pestaña sale con
 * su permiso.
 *
 * Conexiones dice lo que la oficina necesita saber —si funciona y qué pasa
 * si no—, no versiones ni memoria del servidor: eso está en `/status`, que
 * pide sesión (el monitor externo usa `/ready`).
 */
export function Sistema() {
  // Cada pestaña existe solo con su permiso. No es la barrera —el servidor
  // responde 403— sino no enseñar lo que no se puede usar.
  const sesion = useSesion();
  const puede = usePuede();
  const pestanas = [
    ...(puede('usuarios.gestionar') ? [{ value: 'usuarios' as const, label: 'Usuarios' }] : []),
    ...(puede('roles.gestionar') ? [{ value: 'roles' as const, label: 'Roles y permisos' }] : []),
    ...(puede('sistema.tecnico') ? [{ value: 'conexiones' as const, label: 'Conexiones' }] : []),
    ...(puede('auditoria.ver') ? [{ value: 'bitacora' as const, label: 'Bitácora' }] : []),
    ...(puede('clientes.datos') ? [{ value: 'datos' as const, label: 'Datos personales' }] : []),
  ];
  // `?pestana=conexiones` abre esa pestaña: así llega «Ver líneas» del
  // letrero de líneas caídas (03/12/2026).
  // Tras aplicarla se quita de la dirección (03/12/2026): si no, volver a
  // pulsar el mismo enlace después de cambiar de pestaña a mano no hacía nada,
  // porque la dirección no cambiaba.
  const [params, setParams] = useSearchParams();
  const pedida = params.get('pestana') as Tab | null;
  const [elegida, setElegida] = useState<Tab | null>(pedida);
  useEffect(() => {
    if (!pedida) return;
    setElegida(pedida);
    setParams(
      (previos) => {
        const siguientes = new URLSearchParams(previos);
        siguientes.delete('pestana');
        return siguientes;
      },
      { replace: true },
    );
  }, [pedida, setParams]);
  const tab = pestanas.find((p) => p.value === elegida)?.value ?? pestanas[0]?.value;

  // Sin saber aún el rol, cualquier pestaña sería un parpadeo: al recargar se
  // veía un instante la auditoría antes de saltar a usuarios.
  if (sesion.isLoading) {
    return (
      <div className="space-y-4 p-5">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  if (!tab) {
    return (
      <div className="p-5">
        <Card>
          <EmptyState
            icon={<Fingerprint className="size-4" />}
            title="Nada que ver aquí con su rol"
            description="Usuarios, roles, conexiones, bitácora y datos personales piden permisos que su rol no tiene."
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4 p-5">
      <Tabs value={tab} onChange={setElegida} options={pestanas} />

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={tab}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={transition.base}
        >
          {tab === 'usuarios' ? <UsuariosAdmin /> : null}
          {tab === 'roles' ? <RolesAdmin /> : null}
          {tab === 'conexiones' ? <Conexiones /> : null}
          {tab === 'bitacora' ? <Bitacora /> : null}
          {tab === 'datos' ? <DatosPersonales /> : null}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
