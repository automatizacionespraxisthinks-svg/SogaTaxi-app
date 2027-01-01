import { describe, expect, it, vi } from 'vitest';
import { ClienteService } from '../modules/cliente/cliente.service';

/** 31/12/2026: la oficina se entera desde 40 buscando; se cierra en el máximo, también si lo ponen más bajo. */
describe('pedidos en masa por la aplicación del cliente', () => {
  const probar = async (buscando: number, maximo: number) => {
    const db = { select: () => ({ from: () => ({ where: async () => [{ n: buscando }] }) }) };
    const alertOffice = vi.fn();
    const redis = {};
    const s = new ClienteService(db as never, redis as never, {} as never, {} as never, {} as never, {} as never, {} as never, { alertOffice } as never, {} as never);
    const interno = s as unknown as { env: { APP_CLIENTE_BUSCANDO_MAX: number }; cabe: () => Promise<boolean>; frenarAvalancha: (n: number) => Promise<void> };
    interno.env = { APP_CLIENTE_BUSCANDO_MAX: maximo };
    interno.cabe = async () => true;
    const entra = await interno.frenarAvalancha(1).then(() => true, () => false);
    return { entra, avisa: alertOffice.mock.calls.length > 0 };
  };

  it('pocos: entran y no se molesta a nadie', async () => expect(await probar(39, 300)).toEqual({ entra: true, avisa: false }));
  it('muchos: siguen entrando y la oficina se entera', async () => expect(await probar(40, 300)).toEqual({ entra: true, avisa: true }));
  it('pasado el máximo no entran', async () => expect(await probar(300, 300)).toEqual({ entra: false, avisa: true }));
  it('un máximo más bajo que el aviso también cierra', async () => expect(await probar(15, 15)).toEqual({ entra: false, avisa: true }));
});
