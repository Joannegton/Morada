import { describe, expect, it } from 'vitest';
import { normalizeManualCode, parseLabel } from '../src/domain/label';

describe('parseLabel', () => {
  it('lê o QR do Mercado Livre (JSON com id)', () => {
    expect(parseLabel('{"id":"41234567890","t":"lm"}')).toEqual({ code: '41234567890', carrier: 'mercado_livre' });
    expect(parseLabel('{"id":41234567890}')).toEqual({ code: '41234567890', carrier: 'mercado_livre' });
  });

  it('reconhece rastreio dos Correios', () => {
    expect(parseLabel(' qb123456789br ')).toEqual({ code: 'QB123456789BR', carrier: 'correios' });
  });

  it('aceita outros códigos alfanuméricos', () => {
    expect(parseLabel('JD0001234567')).toEqual({ code: 'JD0001234567', carrier: 'outra' });
  });

  it('rejeita entradas maliciosas ou inválidas', () => {
    expect(parseLabel('')).toBeNull();
    expect(parseLabel('{"id":"<script>"}')).toBeNull();
    expect(parseLabel('{"id":{"x":1}}')).toBeNull();
    expect(parseLabel('{broken')).toBeNull();
    expect(parseLabel('=HYPERLINK("x")')).toBeNull();
    expect(parseLabel('A'.repeat(5000))).toBeNull();
    expect(parseLabel('{"__proto__":{"id":"1"}}')).toBeNull();
  });
});

describe('normalizeManualCode', () => {
  it('limpa espaços e caixa', () => {
    expect(normalizeManualCode(' ab 1234 ')).toEqual({ code: 'AB1234', carrier: 'outra' });
  });
  it('exige tamanho mínimo', () => {
    expect(normalizeManualCode('12')).toBeNull();
  });
});
