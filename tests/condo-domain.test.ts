import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../shared/domain/csv.ts';
import { monthlyReport } from '../shared/domain/monthly-report.ts';
import { noticeText } from '../shared/domain/phone.ts';
import type { PackageRecord } from '../shared/domain/types.ts';

const pkg = (o: Partial<PackageRecord>): PackageRecord => ({
  id: 'x', code: 'ABC-1', carrier: 'outra', block: '', unit: '1', recipientName: '', status: 'aguardando',
  receivedAt: '2026-03-01T02:30:00.000Z', receivedBy: 'Ana', events: [], ...o,
});

describe('fuso fixo (servidor em UTC)', () => {
  it('toCsv com timeZone mostra a data no horário de Brasília', () => {
    const csv = toCsv([pkg({})], 'America/Sao_Paulo');
    expect(csv).toContain('28/02/2026');
    expect(csv).toContain('23:30:00');
  });

  it('toCsv neutraliza fórmulas e não tem coluna de telefone', () => {
    const csv = toCsv([pkg({ recipientName: '=1+1', pickedUpBy: '@x', receivedBy: '-a' })]);
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'@x");
    expect(csv).toContain("'-a");
    expect(csv.split('\r\n')[0]).not.toMatch(/telefone/i);
  });

  it('csvCell neutraliza fórmula com espaço, tab ou quebra de linha na frente', () => {
    expect(csvCell(' =1+1')).toBe("' =1+1");
    expect(csvCell('\n=1+1')).toBe("\"'\n=1+1\"");
    expect(csvCell('\t@x')).toBe("'\t@x");
    expect(csvCell('  \u00a0-2')).toBe("'  \u00a0-2");
    expect(csvCell('\r\n+3')).toBe("\"'\r\n+3\"");
    expect(csvCell('\n')).toBe("\"'\n\"");
    expect(csvCell('a=b')).toBe('a=b');
    expect(csvCell('João')).toBe('João');
  });

  it('monthlyReport com deslocamento -180 conta pelo mês do Brasil', () => {
    // 01/03 02:30 UTC ainda é 28/02 em Brasília: pertence a fevereiro.
    const p = pkg({});
    const agora = Date.parse('2026-04-10T00:00:00Z');
    expect(monthlyReport([p], 2026, 2, agora, -180).received).toBe(1);
    expect(monthlyReport([p], 2026, 3, agora, -180).received).toBe(0);
    expect(monthlyReport([p], 2026, 3, agora, 0).received).toBe(1);
  });

  it('noticeText de retirada com timeZone', () => {
    const when = new Date('2026-03-01T02:30:00.000Z');
    expect(noticeText(1, '', '12', { kind: 'pickup', when, timeZone: 'America/Sao_Paulo' })).toBe('Portaria: 1 encomenda do Apto 12 retirada em 28/02 às 23:30.');
  });
});
