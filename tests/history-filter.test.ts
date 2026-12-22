import { describe, expect, it } from 'vitest';
import { filterHistory, listBlocks, parseBlockUnit } from '../src/domain/history-filter';
import type { PackageRecord } from '../src/domain/types';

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

describe('filterHistory', () => {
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
