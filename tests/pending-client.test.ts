import { describe, expect, it } from 'vitest';
import { groupWaiting, pendingOfUnit, stalled, waitingDays } from '../src/domain/pending-client';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const p = (id: string, block: string, unit: string, ago: number) => ({ id, block, unit, receivedAt: day(ago) });

describe('pending-client', () => {
  it('waitingDays conta dias inteiros e nunca fica negativo', () => {
    expect(waitingDays(day(0), NOW)).toBe(0);
    expect(waitingDays(day(7), NOW)).toBe(7);
    expect(waitingDays(new Date(NOW + 1000).toISOString(), NOW)).toBe(0);
  });

  it('stalled pega 7 dias ou mais', () => {
    const items = [p('a', '', '1', 6), p('b', '', '2', 7), p('c', '', '3', 30)];
    expect(stalled(items, NOW).map((x) => x.id)).toEqual(['b', 'c']);
  });

  it('pendingOfUnit compara com bloco e apto normalizados e ordena do mais antigo', () => {
    const items = [p('n', 'A', '302', 1), p('o', 'A', '302', 5), p('x', 'B', '302', 9)];
    expect(pendingOfUnit(items, 'a', '0302').map((x) => x.id)).toEqual(['o', 'n']);
  });

  it('groupWaiting agrupa por bloco e apto em ordem natural', () => {
    const g = groupWaiting([p('1', 'A', '10', 1), p('2', 'A', '9', 1), p('3', 'A', '10', 2)]);
    expect(g.map((x) => [x.unit, x.items.length])).toEqual([['9', 1], ['10', 2]]);
  });
});
