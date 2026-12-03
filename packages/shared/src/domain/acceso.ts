/*
 * El acceso del conductor (02/12/2026): su cédula y un código de seis
 * caracteres —números y letras mayúsculas— que le entrega la oficina.
 *
 * Reemplaza al PIN de cuatro dígitos. La sesión queda guardada en el celular
 * y se cierra sola si pasan quince días sin abrir turno.
 */

/** Caracteres del código de acceso. */
export const CODIGO_DE_ACCESO_LARGO = 6;

/**
 * Con qué se arma un código nuevo: sin O, 0, I ni 1, que se confunden al
 * dictarlo o copiarlo. Al entrar se acepta cualquier letra o número.
 */
export const ALFABETO_DEL_CODIGO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Días sin abrir turno tras los que la sesión del celular se cierra sola. */
export const SESION_DIAS_SIN_TURNO = 15;

/** Lo que escribe el conductor, como se compara: sin espacios ni guiones y en mayúscula. */
export function normalizarCodigoDeAcceso(texto: string): string {
  return texto.replace(/[\s-]/g, '').toUpperCase();
}

export function esCodigoDeAcceso(texto: string): boolean {
  return /^[A-Z0-9]{6}$/.test(texto);
}

/**
 * Así empieza el aviso de una sesión que se cerró por falta de uso. La PWA y
 * la app lo reconocen por estas palabras para mostrarlo en el acceso.
 */
export const AVISO_SESION_VENCIDA = `Hace más de ${SESION_DIAS_SIN_TURNO} días que no abres turno`;
