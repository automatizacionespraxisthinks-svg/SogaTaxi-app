import { describe, expect, it } from 'vitest';
import { patronDeBusqueda } from './buscar';

describe('patronDeBusqueda', () => {
  it('quita las tildes y la eñe', () => {
    expect(patronDeBusqueda(' Muñoz Pérez ')).toBe('%Munoz Perez%');
    expect(patronDeBusqueda('ÁNGEL')).toBe('%ANGEL%');
  });
  it('los comodines escritos se buscan tal cual', () => {
    expect(patronDeBusqueda('50%_a\\b')).toBe('%50\\%\\_a\\\\b%');
  });
});
