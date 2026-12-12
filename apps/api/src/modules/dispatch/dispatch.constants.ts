/**
 * Lo que comparten el despacho de rondas y el de turnos. Va aparte para que
 * ninguno de los dos archivos tenga que importar al otro por una constante.
 */
export const DISPATCH_QUEUE = 'dispatch';
/** Reenviar los avisos que el teléfono no confirmó (21/11/2026). */
export const AVISO_REENVIO_JOB = 'aviso-reenvio';
/** Por qué la cerró el sistema; viaja a n8n en `ride.cancelled.cierre`. */
export const CIERRE_SIN_CONDUCTOR = 'sin_conductor';
/**
 * La gracia de la red al aceptar (auditoría del 12/12/2026): una oferta se
 * puede aceptar hasta estos milisegundos después de su vencimiento. Quien
 * oprime «Aceptar» en el último segundo que le muestra el teléfono no pierde
 * la carrera por lo que tarda la señal en llegar.
 */
export const GRACIA_DE_ACEPTACION_MS = 3_000;
