import { describe, expect, it } from 'vitest';
import { UserError } from '../shared/errors.ts';
import { formatPhoneBR, noticeText, normalizePhoneBR, unitKey, whatsappUrl } from '../shared/domain/phone.ts';

describe('normalizePhoneBR', () => {
  it.each([
    ['+55 (11) 98765-4321', '11987654321'],
    ['011987654321', '11987654321'],
    ['0 (11) 98765-4321', '11987654321'],
    ['55 11 98765-4321', '11987654321'],
    ['11.98765.4321', '11987654321'],
    ['  (11) 3456-7890 ', '1134567890'],
    ['+55 11 3456 7890', '1134567890'],
    ['55 99876-5432', '55998765432'], // DDD 55 sem prefixo do país
    ['+55 55 99876-5432', '55998765432'],
    ['5555998765432', '55998765432'],
    ['(55) 3456-7890', '5534567890'],
    ['+55 55 3456-7890', '5534567890'],
    ['0 55 99876-5432', '55998765432'],
  ])('aceita %s', (input, out) => {
    expect(normalizePhoneBR(input)).toBe(out);
  });

  it.each([
    ['celular sem o 9', '11 8765-43210'],
    ['celular 11 dígitos sem 9 inicial', '11 88765-4321'],
    ['DDD 10', '10 98765-4321'],
    ['DDD 01', '01 98765-4321'],
    ['DDD com segundo dígito zero', '90 98765-4321'],
    ['fixo começando com 9 e 10 dígitos', '11 9876-5432'],
    ['fixo começando com 6', '11 6456-7890'],
    ['letras', '11 9876x-4321'],
    ['letras no começo', 'abc'],
    ['+ no meio', '11+987654321'],
    ['+ sem 55', '+11 98765-4321'],
    ['código de operadora', '0 21 11 98765-4321'],
    ['dígitos iguais', '11 99999-9999'],
    ['dígitos iguais fixo', '11 3333-3333'],
    ['curto', '1234'],
    ['só símbolos', '()-. +'],
    ['vazio', ''],
    ['só espaços', '   '],
    ['gigante', '1'.repeat(5000)],
    ['gigante válido no começo', '11987654321' + ' '.repeat(100)],
    ['0 duplo', '0011987654321'],
  ])('rejeita %s', (_n, input) => {
    expect(normalizePhoneBR(input)).toBeNull();
  });
});

describe('formatPhoneBR', () => {
  it('formata celular e fixo', () => {
    expect(formatPhoneBR('11987654321')).toBe('(11) 98765-4321');
    expect(formatPhoneBR('1134567890')).toBe('(11) 3456-7890');
  });
  it('rejeita inválido', () => {
    expect(() => formatPhoneBR('123')).toThrow(UserError);
  });
});

describe('unitKey', () => {
  it('normaliza e não colide', () => {
    expect(unitKey('1', '01')).not.toBe(unitKey('10', '1'));
    expect(unitKey(' a ', '0302')).toBe(unitKey('A', '302'));
    expect(unitKey('', '1')).not.toBe(unitKey('1', ''));
    expect(unitKey('', '12')).not.toBe(unitKey('1', '2'));
  });
});

describe('noticeText', () => {
  it('singular e plural', () => {
    expect(noticeText(1, '2', '31')).toBe('Há 1 encomenda na portaria para o Bl. 2 · Apto 31.');
    expect(noticeText(3, 'b', '0031')).toBe('Há 3 encomendas na portaria para o Bl. B · Apto 31.');
  });
  it('sem bloco', () => {
    expect(noticeText(2, '', '31')).toBe('Há 2 encomendas na portaria para o Apto 31.');
  });
  it('valida entradas', () => {
    for (const c of [0, -1, 1.5, NaN, Infinity]) expect(() => noticeText(c, '', '1')).toThrow(UserError);
    expect(() => noticeText(1, '', '')).toThrow(UserError);
  });
});

describe('whatsappUrl', () => {
  it('com telefone', () => {
    expect(whatsappUrl('oi', '11987654321')).toBe('https://wa.me/5511987654321?text=oi');
  });
  it('sem telefone', () => {
    expect(whatsappUrl('oi')).toBe('https://wa.me/?text=oi');
  });
  it('acento, emoji e símbolos preservados na query', () => {
    const text = 'Há 2 encomendas · Apto 3 📦 & "ok"?';
    for (const url of [whatsappUrl(text), whatsappUrl(text, '1134567890')]) {
      const q = url.split('?text=')[1]!;
      expect(q).not.toMatch(/[ &"?·📦]/u);
      expect(decodeURIComponent(q)).toBe(text);
    }
  });
  it('rejeita telefone inválido ou não normalizado', () => {
    for (const p of ['abc', '', '+5511987654321', '(11) 98765-4321', '11887654321', '5511987654321']) {
      expect(() => whatsappUrl('oi', p)).toThrow(UserError);
    }
  });
  it('texto com surrogate solto vira erro de domínio', () => {
    expect(() => whatsappUrl('\uD800')).toThrow(UserError);
  });
});
