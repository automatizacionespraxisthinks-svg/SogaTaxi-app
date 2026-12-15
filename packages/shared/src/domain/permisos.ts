import { z } from 'zod';

/**
 * Roles y permisos de la oficina (RBAC, §8.1).
 *
 * Un rol es un nombre con una lista de permisos, y cada usuario del panel
 * tiene uno. Ver la operación —tablero, carreras y mapa— es la base de
 * cualquier cuenta; los permisos son lo que se puede **cambiar** o lo que se
 * ve aparte. Desde el 03/12/2026 cada quien ve solo las secciones que su rol
 * tiene: Flota, Despacho y zonas, y Documentos piden su permiso de «ver».
 *
 * Hay dos roles de base que no se pueden borrar:
 *
 *  - `administrador` tiene todos los permisos, incluidos los que se agreguen
 *    después, y no se edita: si se pudiera, alguien podría dejar la empresa
 *    sin nadie capaz de gestionar usuarios.
 *  - `operador` es con el que se crean las cuentas si no se elige otro. Sus
 *    permisos sí se cambian.
 *
 * El catálogo vive aquí porque la API lo hace cumplir y el panel lo pinta.
 */

export const ROL_ADMINISTRADOR = 'administrador';
export const ROL_OPERADOR = 'operador';

export const AREAS_DE_PERMISO = ['Operación', 'Flota', 'Zonas', 'Reportes', 'Sistema'] as const;
export type AreaDePermiso = (typeof AREAS_DE_PERMISO)[number];

export const PERMISOS = [
  {
    clave: 'carreras.crear',
    area: 'Operación',
    nombre: 'Crear carreras',
    descripcion: 'Registrar desde el panel la carrera de un cliente que llamó o llegó a la oficina; se despacha como las de WhatsApp.',
  },
  {
    clave: 'carreras.despachar',
    area: 'Operación',
    nombre: 'Relanzar y asignar carreras',
    descripcion: 'Relanzar el despacho de una carrera o asignársela a mano a un conductor.',
  },
  {
    clave: 'carreras.corregir',
    area: 'Operación',
    nombre: 'Corregir carreras',
    descripcion: 'Cambiar el medio de pago.',
  },
  {
    clave: 'carreras.cancelar',
    area: 'Operación',
    nombre: 'Cancelar carreras',
    descripcion: 'Cancelar una carrera en nombre de la oficina.',
  },
  {
    clave: 'mensajes.conductores',
    area: 'Operación',
    nombre: 'Mensajes con conductores',
    descripcion: 'Leer y enviar mensajes a los conductores, uno a uno o a todos los que están en turno.',
  },
  {
    clave: 'clientes.marcar',
    area: 'Operación',
    nombre: 'Marcar y bloquear clientes',
    descripcion: 'Marcar teléfonos de prueba, para que Reportes los deje fuera, y bloquear en la aplicación a quien haga pedidos falsos.',
  },
  {
    clave: 'flota.ver',
    area: 'Flota',
    // Flota se partió en Conductores y Vehículos (05/12/2026); el permiso es el mismo.
    nombre: 'Ver conductores y vehículos',
    descripcion: 'Las secciones Conductores y Vehículos, y la ficha de cada uno.',
  },
  {
    clave: 'conductores.gestionar',
    area: 'Flota',
    nombre: 'Gestionar conductores',
    descripcion:
      'Dar de alta, activar o desactivar, pago electrónico, cuentas de prueba, código de acceso nuevo, teléfonos registrados, vehículos y los vehículos que cada conductor puede manejar.',
    requiere: 'flota.ver',
  },
  {
    clave: 'conductores.suspender',
    area: 'Flota',
    nombre: 'Suspender conductores',
    descripcion: 'Suspender por días con un motivo, y levantar la suspensión antes de tiempo.',
    requiere: 'flota.ver',
  },
  {
    clave: 'conductores.eliminar',
    area: 'Flota',
    nombre: 'Eliminar conductores',
    descripcion:
      'Dar de baja definitiva a un conductor y borrar sus datos personales. No se puede deshacer; queda en la auditoría.',
    requiere: 'flota.ver',
  },
  {
    clave: 'vehiculos.eliminar',
    area: 'Flota',
    nombre: 'Eliminar vehículos',
    descripcion:
      'Quitar un vehículo del panel. Si ya tuvo turnos o carreras se conserva su historial y su placa queda libre. No se puede deshacer; queda en la auditoría.',
    requiere: 'flota.ver',
  },
  {
    clave: 'recorridos.ver',
    area: 'Flota',
    nombre: 'Ver recorridos',
    descripcion:
      'Ver por dónde pasó un servicio y el recorrido de un conductor en su turno: mapa, kilómetros, paradas y ratos sin señal. Cada consulta queda en la auditoría.',
  },
  {
    clave: 'moviles.ubicar',
    area: 'Flota',
    nombre: 'Ubicar móviles',
    descripcion:
      'Buscar por número, placa o código dónde está un móvil, en turno o fuera de él. Cada consulta queda en la auditoría.',
  },
  {
    clave: 'documentos.ver',
    area: 'Flota',
    nombre: 'Ver Documentos',
    descripcion: 'La sección Documentos: qué vence, las fechas de cada uno, las excepciones y qué se exige.',
  },
  {
    clave: 'documentos.excepcion',
    area: 'Flota',
    nombre: 'Habilitar por excepción',
    descripcion:
      'Dejar trabajar a un conductor o a un vehículo con un documento vencido, por unos días y con un motivo. Queda en la auditoría.',
  },
  {
    clave: 'documentos.configurar',
    area: 'Flota',
    nombre: 'Configurar documentos',
    descripcion:
      'Decidir qué documentos se exigen, cuáles avisan y cuáles bloquean, con cuántos días se recuerda, y activar el bloqueo.',
    requiere: 'documentos.ver',
  },
  {
    clave: 'zonas.ver',
    area: 'Zonas',
    nombre: 'Ver Despacho y zonas',
    descripcion: 'La sección Despacho y zonas: cómo se busca taxi, las colas de turnos, las zonas y el catálogo de lugares.',
  },
  {
    clave: 'zonas.gestionar',
    area: 'Zonas',
    nombre: 'Gestionar zonas y despacho',
    descripcion: 'Crear zonas y cambiar cómo se busca taxi: cambia a quién se le ofrece cada carrera.',
    requiere: 'zonas.ver',
  },
  {
    clave: 'lugares.gestionar',
    area: 'Zonas',
    nombre: 'Gestionar lugares',
    descripcion: 'Agregar, corregir y quitar lugares del catálogo.',
  },
  {
    clave: 'reportes.ver',
    area: 'Reportes',
    nombre: 'Ver reportes',
    descripcion: 'El tablero de reportes con sus filtros.',
  },
  {
    clave: 'reportes.exportar',
    area: 'Reportes',
    nombre: 'Exportar reportes',
    descripcion: 'Descargar las carreras en Excel o PDF.',
    requiere: 'reportes.ver',
  },
  {
    clave: 'operadoras.ver',
    area: 'Reportes',
    nombre: 'Ver el trabajo de las operadoras',
    descripcion:
      'La sección Operadoras: cuántas carreras registró cada persona de la oficina, cuántas asignó a mano, relanzó o canceló, y a qué horas.',
  },
  {
    clave: 'clientes.datos',
    area: 'Sistema',
    nombre: 'Atender solicitudes de datos personales',
    descripcion:
      'Consultar qué datos tiene un cliente, entregárselos y suprimirlos cuando lo pida (Ley 1581 de 2012).',
  },
  {
    clave: 'auditoria.ver',
    area: 'Sistema',
    nombre: 'Ver la auditoría',
    descripcion: 'La bitácora de quién hizo qué, y la verificación de la cadena.',
  },
  {
    clave: 'usuarios.gestionar',
    area: 'Sistema',
    nombre: 'Gestionar usuarios',
    descripcion:
      'Dar de alta, desactivar, reiniciar contraseñas y cambiar el rol. Solo hasta sus propios permisos.',
  },
  {
    clave: 'roles.gestionar',
    area: 'Sistema',
    nombre: 'Gestionar roles',
    descripcion: 'Crear roles y cambiar sus permisos. Solo hasta sus propios permisos.',
  },
  {
    clave: 'sistema.tecnico',
    area: 'Sistema',
    nombre: 'Tareas técnicas',
    // Antes decía «Hoy solo desde la API»; el panel ya tiene Conexiones (03/12/2026).
    descripcion:
      'Ver Sistema › Conexiones (WhatsApp, Google, n8n), revisar las líneas y reintentar avisos a n8n. Quitar líneas y purgar el histórico de GPS siguen solo por la API.',
  },
] as const satisfies readonly {
  clave: string;
  area: AreaDePermiso;
  nombre: string;
  descripcion: string;
  requiere?: string;
}[];

export type Permiso = (typeof PERMISOS)[number]['clave'];

export const CLAVES_DE_PERMISO = PERMISOS.map((p) => p.clave) as Permiso[];

export function esPermiso(valor: string): valor is Permiso {
  return (CLAVES_DE_PERMISO as string[]).includes(valor);
}

/**
 * Los permisos del rol `operador` recién desplegado: lo que podía hacer
 * antes de que hubiera roles editables (la migración 0018 lo siembra con
 * eso, así que nadie pierde nada) más `carreras.crear`, que le da la 0028.
 */
export const PERMISOS_DEL_OPERADOR: Permiso[] = [
  // Lo que veía antes de que cada sección pidiera su permiso (0052).
  'flota.ver',
  'zonas.ver',
  'documentos.ver',
  'carreras.crear',
  'carreras.despachar',
  'carreras.corregir',
  'carreras.cancelar',
  'mensajes.conductores',
  'clientes.marcar',
  'lugares.gestionar',
  'reportes.ver',
  'reportes.exportar',
];

/**
 * Los permisos efectivos de un rol: el administrador los tiene todos, y a
 * los demás se les quita lo que ya no existe en el catálogo (un permiso
 * retirado en una versión nueva no debe seguir abriendo nada).
 */
export function permisosDelRol(rol: { key: string; permissions: readonly string[] }): Permiso[] {
  if (rol.key === ROL_ADMINISTRADOR) return [...CLAVES_DE_PERMISO];
  return CLAVES_DE_PERMISO.filter((p) => rol.permissions.includes(p));
}

/**
 * Completa los permisos que otro necesita: exportar sin poder abrir Reportes
 * sería un botón inalcanzable. Devuelve el catálogo en su orden.
 */
export function completarPermisos(permisos: readonly string[]): Permiso[] {
  const con = new Set(permisos.filter(esPermiso));
  for (const p of PERMISOS) {
    if ('requiere' in p && con.has(p.clave)) con.add(p.requiere);
  }
  return CLAVES_DE_PERMISO.filter((p) => con.has(p));
}

/** Si `a` no da nada que `b` no tenga. La regla contra subir de nivel. */
export function cabeEn(a: readonly string[], b: readonly string[]): boolean {
  return a.every((p) => b.includes(p));
}

export const rolSchema = z.object({
  name: z.string().trim().min(3, 'Póngale un nombre de al menos 3 letras').max(40),
  description: z.string().trim().max(200).optional(),
  permissions: z.array(z.string()).max(CLAVES_DE_PERMISO.length * 2),
});

/** «Supervisor nocturno» → `supervisor-nocturno`: la clave que guarda el usuario. */
export function claveDeRol(nombre: string): string {
  return nombre
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
