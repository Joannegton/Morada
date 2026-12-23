import { describe, expect, it } from 'vitest';
import {
  activeStaff,
  assertStaffList,
  nextFreeNumber,
  normalizeStaffInput,
  parseStaffRecord,
  staffConflict,
  type StaffRecord,
} from '../src/domain/staff';
import { UserError } from '../src/errors';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rec = (n: number, over: Partial<StaffRecord> = {}): StaffRecord => ({
  id: id(n),
  name: `Pessoa ${n}`,
  role: 'porteiro',
  number: n,
  active: true,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('equipe: validação', () => {
  it('normaliza nome e aceita os três papéis', () => {
    expect(normalizeStaffInput({ name: '  Ana   Souza ', role: 'sindico', number: 1 })).toEqual({ name: 'Ana Souza', role: 'sindico', number: 1 });
    expect(normalizeStaffInput({ name: 'B', role: 'subsindico', number: 99 }).role).toBe('subsindico');
  });

  it('recusa nome vazio, papel e número inválidos (sempre UserError)', () => {
    for (const bad of [
      null,
      { name: ' ', role: 'porteiro', number: 1 },
      { name: 'A', role: 'morador', number: 1 },
      { name: 'A', role: 'porteiro', number: 0 },
      { name: 'A', role: 'porteiro', number: 100 },
      { name: 'A', role: 'porteiro', number: 1.5 },
      { name: 'A', role: 'porteiro', number: '3' },
    ]) {
      expect(() => normalizeStaffInput(bad)).toThrow(UserError);
    }
  });

  it('corta o nome no limite do operador', () => {
    expect(normalizeStaffInput({ name: 'x'.repeat(100), role: 'porteiro', number: 2 }).name).toHaveLength(60);
  });
});

describe('equipe: número único entre as ativas', () => {
  const list = [rec(1), rec(2), rec(3, { active: false, name: '(removido)' })];
  const input = (number: number, name = 'Nova') => ({ name, role: 'porteiro' as const, number });

  it('recusa número e nome em uso por outra pessoa ativa', () => {
    expect(staffConflict(list, input(2))).toMatch('número 2');
    expect(staffConflict(list, input(5, 'pessoa 1'))).toMatch('esse nome');
  });

  it('a própria pessoa pode manter o número; removida libera o número', () => {
    expect(staffConflict(list, input(2, 'Pessoa 2'), id(2))).toBeNull();
    expect(staffConflict(list, input(3))).toBeNull();
  });

  it('próximo número livre e lista ativa ordenada', () => {
    expect(nextFreeNumber(list)).toBe(3);
    expect(activeStaff([rec(5), rec(2), rec(3, { active: false })]).map((s) => s.number)).toEqual([2, 5]);
  });

  it('lista de backup com número repetido entre ativas é recusada', () => {
    expect(() => assertStaffList([rec(1), rec(2, { number: 1 })])).toThrow(UserError);
    expect(() => assertStaffList([rec(1), rec(2, { number: 1, active: false })])).not.toThrow();
    expect(() => assertStaffList([rec(1), rec(1)])).toThrow(UserError);
  });
});

describe('equipe: leitura estrita', () => {
  it('ida e volta e recusa campo extra (nada além de nome e papel)', () => {
    expect(parseStaffRecord(rec(1))).toEqual(rec(1));
    expect(() => parseStaffRecord({ ...rec(1), phone: '11999999999' })).toThrow(UserError);
    expect(() => parseStaffRecord({ ...rec(1), role: 'morador' })).toThrow(UserError);
    expect(() => parseStaffRecord({ ...rec(1), id: 'x' })).toThrow(UserError);
    expect(() => parseStaffRecord({ ...rec(1), name: ' sujo ' })).toThrow(UserError);
  });
});
