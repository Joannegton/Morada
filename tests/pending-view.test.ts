import { describe, expect, it } from 'vitest';
import { createPackage, formatPendingNotice, groupPendingByUnit } from '../src/domain/packages';
import { cleanPendingQuery, formatStalledList, stalledPackages, viewPending } from '../src/domain/pending-view';

const now = new Date('2026-12-20T10:00:00Z');
const day = (n: number) => new Date(now.getTime() - n * 86_400_000);
function pkg(id: string, unit: string, block: string, daysAgo: number) {
  return createPackage(
    { code: `SECRETO${id}`, carrier: 'outra', block, unit, recipientName: `Fulano ${id}` },
    'Ana',
    day(daysAgo),
    id,
  );
}
const groups = groupPendingByUnit([
  pkg('1', '101', 'a', 1),
  pkg('2', '102', 'a', 9),
  pkg('3', '110', 'b', 3),
  pkg('4', '201', 'b', 20),
  pkg('5', '201', 'b', 2),
]);
const units = (gs: typeof groups) => gs.map((g) => g.unit);

describe('visão das pendentes', () => {
  it('busca "10" acha 101, 102 e 110', () => {
    expect(units(viewPending(groups, { query: '10', order: 'apto', onlyStalled: false }, now))).toEqual(['101', '102', '110']);
  });
  it('busca por bloco sem diferenciar maiúsculas e ignora símbolos', () => {
    expect(units(viewPending(groups, { query: ' b-', order: 'apto', onlyStalled: false }, now))).toEqual(['110', '201']);
    expect(cleanPendingQuery('a<b>1-0 ççç 99999999999')).toBe('AB10999999');
  });
  it('mais antigas primeiro usa o pacote mais antigo do apto', () => {
    expect(units(viewPending(groups, { query: '', order: 'antigas', onlyStalled: false }, now))).toEqual(['201', '102', '110', '101']);
  });
  it('só paradas há 7+ dias', () => {
    expect(units(viewPending(groups, { query: '', order: 'apto', onlyStalled: true }, now))).toEqual(['102', '201']);
  });
  it('não altera a entrada', () => {
    const before = units(groups);
    viewPending(groups, { query: '', order: 'antigas', onlyStalled: false }, now);
    expect(units(groups)).toEqual(before);
  });
  it('lista de paradas leva apto, quantidade e dias, sem nome nem código', () => {
    const text = formatStalledList(groups, now);
    expect(text).toContain('Bl. B · Apto 201: 2 encomendas, a mais antiga há 20 dias');
    expect(text).toContain('Bl. A · Apto 102: 1 encomenda, a mais antiga há 9 dias');
    expect(text).not.toContain('Apto 101:');
    expect(text).not.toMatch(/Fulano|SECRETO/);
  });
  it('limite exato de 7 dias conta; 7 dias menos 1 minuto não', () => {
    const exact = groupPendingByUnit([pkg('7', '301', 'a', 7)]);
    const almost = groupPendingByUnit([
      createPackage({ code: 'X', carrier: 'outra', block: 'a', unit: '302', recipientName: '' }, 'Ana', new Date(day(7).getTime() + 60_000), '8'),
    ]);
    const opts = { query: '', order: 'apto' as const, onlyStalled: true };
    expect(units(viewPending(exact, opts, now))).toEqual(['301']);
    expect(viewPending(almost, opts, now)).toEqual([]);
    expect(formatStalledList(almost, now)).toContain('Nenhuma');
  });
  it('apto sem bloco: busca e texto', () => {
    const g = groupPendingByUnit([pkg('9', '55', '', 8)]);
    expect(units(viewPending(g, { query: '55', order: 'apto', onlyStalled: false }, now))).toEqual(['55']);
    expect(formatStalledList(g, now)).toContain('• Apto 55: 1 encomenda, a mais antiga há 8 dias');
  });
  it('busca "A1" casa bloco+apto', () => {
    expect(units(viewPending(groups, { query: 'a1', order: 'apto', onlyStalled: false }, now))).toEqual(['101', '102']);
  });
  it('texto das paradas ordena por mais dias primeiro', () => {
    const text = formatStalledList(groups, now);
    expect(text.indexOf('Apto 201')).toBeLessThan(text.indexOf('Apto 102'));
  });
  it('listas copiadas partem do conjunto completo, não da visão filtrada', () => {
    const view = viewPending(groups, { query: '110', order: 'apto', onlyStalled: false }, now);
    expect(view).toHaveLength(1);
    expect(formatPendingNotice(groups, now)).toContain('Apto 101');
    expect(formatStalledList(groups, now)).toContain('Apto 201');
  });
  it('stalledPackages: só as encomendas com 7+ dias do grupo', () => {
    const g = groups.find((x) => x.unit === '201')!;
    expect(stalledPackages(g, now).map((p) => p.id)).toEqual(['4']);
    expect(stalledPackages(groups.find((x) => x.unit === '101')!, now)).toEqual([]);
  });
  it('sem paradas', () => {
    expect(formatStalledList([], now)).toContain('Nenhuma');
  });
});

describe('listedUnitsForQuery', () => {
  const list = ['A|101', 'B|101', 'A|102', 'B|7'];
  it('nomeia o apto por inteiro, com ou sem bloco', async () => {
    const { listedUnitsForQuery } = await import('../src/domain/pending-view');
    expect(listedUnitsForQuery(list, '101')).toEqual([
      { block: 'A', unit: '101' },
      { block: 'B', unit: '101' },
    ]);
    expect(listedUnitsForQuery(list, 'a-102')).toEqual([{ block: 'A', unit: '102' }]);
    expect(listedUnitsForQuery(list, '10')).toEqual([]);
    expect(listedUnitsForQuery(list, '999')).toEqual([]);
    expect(listedUnitsForQuery(undefined, '101')).toEqual([]);
    expect(listedUnitsForQuery([], '101')).toEqual([]);
    expect(listedUnitsForQuery(list, '')).toEqual([]);
  });
});
