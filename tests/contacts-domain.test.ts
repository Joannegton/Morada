import { describe, expect, it } from 'vitest';
import { UserError } from '../shared/errors.ts';
import {
  normalizeContactEntries,
  parseContactRecord,
  pickLatestPerUnit,
  type ContactRecord,
} from '../shared/domain/contacts.ts';

const A = '11987654321';
const B = '1134567890';

describe('normalizeContactEntries', () => {
  it('aceita 1 e 2 entradas', () => {
    expect(normalizeContactEntries([{ phone: A }])).toEqual([{ phone: A }]);
    expect(normalizeContactEntries([{ phone: A, label: 'Ana' }, { phone: B }])).toEqual([
      { phone: A, label: 'Ana' },
      { phone: B },
    ]);
  });

  it('normaliza telefone e rótulo', () => {
    expect(normalizeContactEntries([{ phone: '+55 (11) 98765-4321', label: ' Ana ' }])).toEqual([
      { phone: A, label: 'Ana' },
    ]);
  });

  it('rótulo vazio some', () => {
    expect(normalizeContactEntries([{ phone: A, label: '   ' }])).toEqual([{ phone: A }]);
    expect(normalizeContactEntries([{ phone: A, label: '' }])[0]).not.toHaveProperty('label');
  });

  it('limpa controle e corta o rótulo em 20', () => {
    expect(normalizeContactEntries([{ phone: A, label: 'a\nb\u0000c' }])[0]!.label).toBe('a b c');
    expect(normalizeContactEntries([{ phone: A, label: 'x'.repeat(50) }])[0]!.label).toBe('x'.repeat(20));
  });

  it.each([
    ['3 entradas', [{ phone: A }, { phone: B }, { phone: '21987654321' }]],
    ['telefone inválido', [{ phone: '123' }]],
    ['telefone repetido', [{ phone: A }, { phone: '(11) 98765-4321' }]],
    ['não é array', 'x'],
    ['null', null],
    ['undefined', undefined],
    ['objeto', { phone: A }],
    ['telefone numérico', [{ phone: 11987654321 }]],
    ['entrada null', [null]],
    ['rótulo numérico', [{ phone: A, label: 5 }]],
  ])('rejeita com UserError: %s', (_n, input) => {
    expect(() => normalizeContactEntries(input)).toThrow(UserError);
  });

  it('mensagem de telefone inválido', () => {
    expect(() => normalizeContactEntries([{ phone: '1' }])).toThrow('Telefone inválido. Use DDD + número.');
  });
});

const good = (): unknown => ({
  id: 'abc',
  block: 'A',
  unit: '302',
  entries: [{ phone: A, label: 'Ana' }, { phone: B }],
  updatedAt: '2026-01-01T10:00:00.000Z',
});

describe('parseContactRecord', () => {
  it('aceita registro válido', () => {
    expect(parseContactRecord(good())).toEqual(good());
  });

  const mutate = (f: (o: Record<string, unknown>) => void) => {
    const o = good() as Record<string, unknown>;
    f(o);
    return o;
  };
  it.each([
    ['null', null],
    ['array', []],
    ['string', 'x'],
    ['id vazio', mutate((o) => (o.id = ''))],
    ['id numérico', mutate((o) => (o.id = 1))],
    ['bloco não normalizado', mutate((o) => (o.block = 'a'))],
    ['apto vazio', mutate((o) => (o.unit = ''))],
    ['apto não normalizado', mutate((o) => (o.unit = '0302'))],
    ['sem entradas', mutate((o) => (o.entries = []))],
    ['3 entradas', mutate((o) => (o.entries = [{ phone: A }, { phone: B }, { phone: '21987654321' }]))],
    ['entries não array', mutate((o) => (o.entries = 'x'))],
    ['telefone inválido', mutate((o) => (o.entries = [{ phone: '123' }]))],
    ['telefone formatado', mutate((o) => (o.entries = [{ phone: '(11) 98765-4321' }]))],
    ['telefone repetido', mutate((o) => (o.entries = [{ phone: A }, { phone: A }]))],
    ['rótulo vazio', mutate((o) => (o.entries = [{ phone: A, label: '' }]))],
    ['rótulo longo', mutate((o) => (o.entries = [{ phone: A, label: 'x'.repeat(21) }]))],
    ['rótulo com espaços', mutate((o) => (o.entries = [{ phone: A, label: ' Ana' }]))],
    ['campo extra na entrada', mutate((o) => (o.entries = [{ phone: A, nome: 'x' }]))],
    ['campo extra', mutate((o) => (o.cpf = '1'))],
    ['data inválida', mutate((o) => (o.updatedAt = 'ontem'))],
    ['sem data', mutate((o) => delete o.updatedAt)],
  ])('rejeita com UserError: %s', (_n, raw) => {
    expect(() => parseContactRecord(raw)).toThrow(UserError);
  });
});

describe('pickLatestPerUnit', () => {
  const rec = (id: string, unit: string, updatedAt: string, block = ''): ContactRecord => ({
    id,
    block,
    unit,
    entries: [{ phone: A }],
    updatedAt,
  });

  it('fica com o mais recente de cada apto', () => {
    const out = pickLatestPerUnit([
      rec('1', '302', '2026-01-01T00:00:00.000Z'),
      rec('2', '302', '2026-02-01T00:00:00.000Z'),
      rec('3', '302', '2026-01-15T00:00:00.000Z'),
      rec('4', '101', '2026-01-01T00:00:00.000Z'),
      rec('5', '302', '2026-03-01T00:00:00.000Z', 'B'),
    ]);
    expect(out.map((r) => r.id).sort()).toEqual(['2', '4', '5']);
  });

  it('lista vazia', () => {
    expect(pickLatestPerUnit([])).toEqual([]);
  });
});
