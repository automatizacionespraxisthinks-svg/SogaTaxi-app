import { describe, expect, it } from 'vitest';
import { deAPocos } from '../common/de-a-pocos';

const pausa = (ms = 1) => new Promise((r) => setTimeout(r, ms));

describe('de a pocos', () => {
  it('nunca corren más de los permitidos, y todos terminan en orden de llegada', async () => {
    const turno = deAPocos(3);
    let ahora = 0;
    let tope = 0;
    const empezaron: number[] = [];
    const salida = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        turno(async () => {
          empezaron.push(i);
          tope = Math.max(tope, (ahora += 1));
          await pausa();
          ahora -= 1;
          return i;
        }),
      ),
    );
    expect(tope).toBe(3);
    expect(empezaron).toEqual(salida);
  });

  it('uno que falla suelta su puesto y no tumba a los que esperan', async () => {
    const turno = deAPocos(1);
    const malo = turno(async () => {
      await pausa();
      throw new Error('no se pudo');
    });
    const bueno = turno(async () => 'sí');
    await expect(malo).rejects.toThrow('no se pudo');
    await expect(bueno).resolves.toBe('sí');
    await expect(turno(async () => 'otro')).resolves.toBe('otro');
  });
});
