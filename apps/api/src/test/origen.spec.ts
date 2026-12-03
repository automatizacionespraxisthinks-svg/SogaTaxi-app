import { describe, expect, it } from 'vitest';
import { exigeOrigen, origenPermitido } from '../common/origen';

const PERMITIDOS = ['https://panel.sogataxi.praxisia.org', 'https://conductor.sogataxi.praxisia.org'];

describe('origen de las peticiones del navegador', () => {
  it('el panel y la PWA pasan', () => {
    expect(origenPermitido('https://panel.sogataxi.praxisia.org', PERMITIDOS)).toBe(true);
    expect(origenPermitido('https://conductor.sogataxi.praxisia.org/', PERMITIDOS)).toBe(true);
  });

  it('otro subdominio del mismo dominio no pasa, aunque el navegador mande la cookie', () => {
    expect(origenPermitido('https://otra-cosa.praxisia.org', PERMITIDOS)).toBe(false);
    expect(origenPermitido('http://panel.sogataxi.praxisia.org', PERMITIDOS)).toBe(false);
    expect(origenPermitido('null', PERMITIDOS)).toBe(false);
  });

  it('sin origen no es un navegador (n8n, la app Android): pasa', () => {
    expect(origenPermitido(undefined, PERMITIDOS)).toBe(true);
  });

  it('solo se mira cuando la petición cambia algo con la sesión del panel', () => {
    const cookie = 'otra=1; tax_session=abc';
    expect(exigeOrigen('POST', cookie, 'tax_session')).toBe(true);
    expect(exigeOrigen('delete', cookie, 'tax_session')).toBe(true);
    expect(exigeOrigen('GET', cookie, 'tax_session')).toBe(false);
    expect(exigeOrigen('POST', 'otra=1', 'tax_session')).toBe(false);
    expect(exigeOrigen('POST', undefined, 'tax_session')).toBe(false);
    expect(exigeOrigen('POST', 'tax_session_vieja=1', 'tax_session')).toBe(false);
  });
});
