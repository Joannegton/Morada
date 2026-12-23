import { describe, expect, it } from 'vitest';
import {
  lockKindForRole,
  newStaffNumberProblem,
  normalizeStaffName,
  rosterProblems,
  sharedOperatorBlocked,
  sharedOperatorMessage,
  staffEditProblem,
} from '../src/domain/lock-roster';
import type { StaffRecord, StaffRole } from '../src/domain/staff';

const person = (n: number, name: string, role: StaffRole, active = true): StaffRecord => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  name,
  role,
  number: n,
  active,
  updatedAt: '2026-01-01T00:00:00.000Z',
  username: `user${n}`,
});

describe('lockKindForRole', () => {
  it.each([
    ['sindico', 'admin'],
    ['subsindico', 'admin'],
    ['porteiro', 'common'],
  ] as const)('%s -> %s', (role, kind) => expect(lockKindForRole(role)).toBe(kind));
});

describe('normalizeStaffName', () => {
  it.each([
    ['  Ana   Souza ', 'ana souza'],
    ['ANA SOUZA', 'ana souza'],
    ['Ａna Souza', 'ana souza'], // largura total (NFKC)
    ['José', 'jose'],
    ['Ana\u200B Souza', 'ana souza'], // espaço de largura zero (Cf)
  ])('%j -> %j', (a, b) => expect(normalizeStaffName(a)).toBe(b));
});

describe('staffEditProblem', () => {
  const cur = person(5, 'Ana Souza', 'porteiro');
  it.each([
    ['sem PIN, tudo livre', { name: 'Outra', role: 'sindico' as const, number: 9 }, false, false],
    ['com PIN, igual', { name: 'Ana Souza', role: 'porteiro' as const, number: 5, username: 'user5' }, true, false],
    ['com PIN, só caixa/espaços no nome', { name: ' ana  souza', role: 'porteiro' as const, number: 5, username: 'user5' }, true, false],
    ['com PIN, nome', { name: 'Ana Lima', role: 'porteiro' as const, number: 5, username: 'user5' }, true, true],
    ['com PIN, número', { name: 'Ana Souza', role: 'porteiro' as const, number: 6, username: 'user5' }, true, true],
    ['com PIN, usuário', { name: 'Ana Souza', role: 'porteiro' as const, number: 5, username: 'outro' }, true, true],
    ['com PIN, papel', { name: 'Ana Souza', role: 'subsindico' as const, number: 5, username: 'user5' }, true, true],
  ])('%s', (_t, next, hasLock, problem) => {
    expect(staffEditProblem(cur, next, hasLock) !== null).toBe(problem);
  });
});

describe('newStaffNumberProblem', () => {
  it.each([
    [5, [], false],
    [5, [7, 8], false],
    [7, [7, 8], true],
    [0, [], true],
    [100, [], true],
    [1.5, [], true],
  ])('número %j, fechaduras %j', (n, locks, problem) => {
    expect(newStaffNumberProblem(n, locks) !== null).toBe(problem);
  });
});

describe('rosterProblems', () => {
  const staff = [person(1, 'Sônia', 'sindico'), person(2, 'Beto', 'subsindico'), person(5, 'Ana', 'porteiro'), person(6, 'Gil', 'porteiro', false)];
  it.each([
    ['sem fechaduras', [], 0],
    ['só a 0 é ignorada', [{ number: 0, admin: true }], 0],
    ['tudo certo', [{ number: 1, admin: true }, { number: 2, admin: true }, { number: 5, admin: false }], 0],
    ['porteiro com fechadura admin', [{ number: 5, admin: true }], 1],
    ['síndico com fechadura comum', [{ number: 1, admin: false }], 1],
    ['fechadura órfã', [{ number: 9, admin: false }], 1],
    ['pessoa inativa não conta', [{ number: 6, admin: false }], 1],
  ])('%s', (_t, locks, count) => {
    expect(rosterProblems(staff, locks)).toHaveLength(count);
  });

  it('quem tem fechadura precisa de usuário', () => {
    const { username: _u, ...bare } = person(5, 'Ana', 'porteiro');
    expect(rosterProblems([bare], [{ number: 5, admin: false }])).toHaveLength(1);
    expect(rosterProblems([bare], [])).toHaveLength(0);
  });

  it('número repetido entre ativas', () => {
    const dup = [person(5, 'Ana', 'porteiro'), { ...person(5, 'Bia', 'porteiro'), id: '00000000-0000-4000-8000-0000000000ff' }];
    expect(rosterProblems(dup, [{ number: 5, admin: false }])).toHaveLength(1);
  });
});

describe('sharedOperatorBlocked', () => {
  const staff = [person(5, 'Ana Souza', 'porteiro'), person(6, 'Gil Reis', 'porteiro'), person(7, 'Eva Lima', 'porteiro', false)];
  it.each([
    ['Ana Souza', [5], true],
    ['  ana   SOUZA ', [5], true],
    ['Ana Souza', [], false], // sem PIN: pode ser operador
    ['Gil Reis', [5], false],
    ['Eva Lima', [7], false], // inativa
    ['Fulano', [5, 6], false],
    ['', [5], false],
  ])('%j com fechaduras %j -> %s', (name, locks, blocked) => {
    expect(sharedOperatorBlocked(name, staff, locks)).toBe(blocked);
  });
});

describe('sharedOperatorBlocked: acento e usuário', () => {
  const staff = [{ ...person(5, 'João Silva', 'porteiro'), username: 'joao.silva' }];
  it.each([
    ['Joao Silva', true],
    ['JOÃO  silva', true],
    ['João.Silva', true], // o usuário digitado como nome
    ['joao.silva', true],
    ['Joana', false],
  ])('%j -> %s', (name, blocked) => expect(sharedOperatorBlocked(name, staff, [5])).toBe(blocked));
  it('normalizeStaffName ignora acento', () => expect(normalizeStaffName('João')).toBe(normalizeStaffName('Joao')));
});

describe('sharedOperatorMessage', () => {
  it('cita o nome e manda entrar com a conta própria', () => {
    expect(sharedOperatorMessage('Ana Souza')).toBe('Ana Souza tem PIN próprio. Entre com usuário e senha.');
  });
});
