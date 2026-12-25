/**
 * Varios eventos seguidos —una oleada ofreciendo a cinco conductores, tres
 * que abren turno— hacen una sola recarga. La primera sale casi enseguida;
 * las siguientes, con `cadaMs` entre una y otra y nunca dos a la vez
 * (24/12/2026): con una cada 400 ms, una hora pico gastaba sola las
 * peticiones por minuto de la operadora y se le rechazaba crear o asignar.
 */
export function conCalma(tarea: () => Promise<unknown>, cadaMs: number): () => void {
  let timer: number | undefined;
  let corriendo = false;
  let otraVez = false;
  let ultima = 0;
  const pedir = () => {
    if (corriendo) {
      otraVez = true;
      return;
    }
    if (timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      corriendo = true;
      ultima = Date.now();
      void tarea().finally(() => {
        corriendo = false;
        if (!otraVez) return;
        otraVez = false;
        pedir();
      });
    }, Math.max(400, ultima + cadaMs - Date.now()));
  };
  return pedir;
}
