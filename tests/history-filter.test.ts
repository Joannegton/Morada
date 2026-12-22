import { describe, expect, it } from 'vitest';
import { buildHistoryIndex, filterIndexed, periodStart, listBlocks, parseBlockUnit } from '../src/domain/history-filter';
import type { PackageRecord } from '../src/domain/types';
import type { HistoryFilter } from '../src/domain/history-filter';

const filterHistory = (list: PackageRecord[], filter: HistoryFilter, now?: Date): PackageRecord[] =>
  filterIndexed(buildHistoryIndex(list), filter, now);

function pkg(over: Partial<PackageRecord>): PackageRecord {
  return {
    id: over.code ?? 'x',
    code: 'AAA111',
    carrier: 'outra',
    block: '',
    unit: '101',
    recipientName: '',
    status: 'aguardando',
    receivedAt: '2026-01-01T10:00:00.000Z',
    receivedBy: 'P',
    events: [],
    ...over,
  };
}

const all = [
  pkg({ code: 'AAA111', block: 'A', unit: '302' }),
  pkg({ code: 'BBB222', block: 'B', unit: '302', status: 'entregue', pickedUpBy: 'José Antônio' }),
  pkg({ code: 'CCC333', block: 'B', unit: '101', recipientName: 'Maria Souza' }),
];
const f = (query: string, block = '', status: '' | 'entregue' = '') =>
  filterHistory(all, { query, block, status }).map((p) => p.code);

describe('filterIndexed', () => {
  it('sem filtros devolve tudo', () => expect(f('')).toHaveLength(3));
  it('apto sozinho traz todos os blocos', () => expect(f('302')).toEqual(['AAA111', 'BBB222']));
  it('encontra por quem retirou, sem acento e sem caixa', () => {
    expect(f('jose antonio')).toEqual(['BBB222']);
    expect(f('JOSÉ')).toEqual(['BBB222']);
  });
  it('encontra por nome da etiqueta e por código', () => {
    expect(f('souza')).toEqual(['CCC333']);
    expect(f('ccc')).toEqual(['CCC333']);
  });
  it('aceita "B 302" e "B-302"', () => {
    expect(f('B 302')).toEqual(['BBB222']);
    expect(f('b-302')).toEqual(['BBB222']);
    expect(f('A - 302')).toEqual(['AAA111']);
  });
  it('filtra por bloco e por situação', () => {
    expect(f('', 'B')).toEqual(['BBB222', 'CCC333']);
    expect(f('302', 'B')).toEqual(['BBB222']);
    expect(f('', '', 'entregue')).toEqual(['BBB222']);
  });
  it('não casa apto vazio com tudo', () => expect(f('-')).toEqual([]));
});

describe('parseBlockUnit / listBlocks', () => {
  it('interpreta bloco e apto', () => {
    expect(parseBlockUnit('b 0302')).toEqual({ block: 'B', unit: '302' });
    expect(parseBlockUnit('302')).toBeNull();
  });
  it('lista blocos únicos e ordenados', () => expect(listBlocks(all)).toEqual(['A', 'B']));
});

describe('período e ordem', () => {
  // Quarta-feira, 15h local.
  const now = new Date(2026, 5, 10, 15, 0, 0);
  const at = (d: number, h: number) => new Date(2026, 5, d, h, 0, 0).toISOString();
  const set = [
    pkg({ code: 'VELHA', block: 'B', unit: '302', receivedAt: at(1, 9) }),
    pkg({ code: 'ONTEM', receivedAt: at(9, 23) }),
    pkg({ code: 'HOJE1', receivedAt: at(10, 0) }),
    pkg({ code: 'HOJE2', block: 'B', unit: '302', receivedAt: at(10, 12) }),
    pkg({ code: 'ANTIGA', receivedAt: new Date(2026, 3, 1).toISOString() }),
  ];
  const p = (period: 'hoje' | '7d' | '30d' | 'tudo', query = '') =>
    filterHistory(set, { query, block: '', status: '', period }, now).map((x) => x.code);

  it('ordena da mais recente para a mais antiga e não altera a entrada', () => {
    const before = set.map((x) => x.code);
    expect(p('tudo')).toEqual(['HOJE2', 'HOJE1', 'ONTEM', 'VELHA', 'ANTIGA']);
    expect(set.map((x) => x.code)).toEqual(before);
  });
  it('sem período equivale a "Tudo"', () => {
    expect(filterHistory(set, { query: '', block: '', status: '' }, now)).toHaveLength(5);
  });
  it('"Hoje" começa na meia-noite local', () => {
    expect(p('hoje')).toEqual(['HOJE2', 'HOJE1']);
    expect(periodStart('hoje', now)).toBe(new Date(2026, 5, 10).getTime());
  });
  it('7 e 30 dias', () => {
    expect(p('7d')).toEqual(['HOJE2', 'HOJE1', 'ONTEM']);
    expect(p('30d')).toEqual(['HOJE2', 'HOJE1', 'ONTEM', 'VELHA']);
  });
  it('"B 302" funciona junto com o período', () => {
    expect(p('tudo', 'B 302')).toEqual(['HOJE2', 'VELHA']);
    expect(p('hoje', 'B 302')).toEqual(['HOJE2']);
  });

  it('empate de data desempata por id; data inválida vai para o fim', () => {
    const t = at(5, 10);
    const tie = [
      pkg({ id: 'b', code: 'B', receivedAt: t }),
      pkg({ id: 'bad', code: 'BAD', receivedAt: 'não é data' }),
      pkg({ id: 'a', code: 'A', receivedAt: t }),
      pkg({ id: 'new', code: 'NEW', receivedAt: at(6, 10) }),
    ];
    const run = (list: PackageRecord[]) => filterHistory(list, { query: '', block: '', status: '' }, now).map((x) => x.code);
    expect(run(tie)).toEqual(['NEW', 'A', 'B', 'BAD']);
    expect(run([...tie].reverse())).toEqual(['NEW', 'A', 'B', 'BAD']);
  });
  it('fronteira exata de 7 e 30 dias (inclusiva)', () => {
    const edge = (days: number, extraMs = 0) => new Date(now.getTime() - days * 24 * 3600 * 1000 + extraMs).toISOString();
    const e = [
      pkg({ id: 'e7', code: 'E7', receivedAt: edge(7) }),
      pkg({ id: 'f7', code: 'F7', receivedAt: edge(7, -1) }),
      pkg({ id: 'e30', code: 'E30', receivedAt: edge(30) }),
      pkg({ id: 'f30', code: 'F30', receivedAt: edge(30, -1) }),
    ];
    const run = (period: '7d' | '30d') => filterHistory(e, { query: '', block: '', status: '', period }, now).map((x) => x.code);
    expect(run('7d')).toEqual(['E7']);
    expect(run('30d')).toEqual(['E7', 'F7', 'E30']);
  });
  it('período combinado com situação e bloco', () => {
    const c = [
      pkg({ id: '1', code: 'C1', block: 'A', status: 'entregue', receivedAt: at(10, 9) }),
      pkg({ id: '2', code: 'C2', block: 'B', status: 'entregue', receivedAt: at(10, 10) }),
      pkg({ id: '3', code: 'C3', block: 'B', status: 'aguardando', receivedAt: at(10, 11) }),
      pkg({ id: '4', code: 'C4', block: 'B', status: 'entregue', receivedAt: at(1, 11) }),
    ];
    const run = (period: 'hoje' | 'tudo') =>
      filterHistory(c, { query: '', block: 'B', status: 'entregue', period }, now).map((x) => x.code);
    expect(run('hoje')).toEqual(['C2']);
    expect(run('tudo')).toEqual(['C2', 'C4']);
  });
});
