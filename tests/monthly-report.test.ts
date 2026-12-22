import { describe, expect, it } from 'vitest';
import { isEmptyReport, lastMonths, monthlyReport, reportText } from '../src/domain/monthly-report';
import { formatDuration } from '../src/domain/summary';
import type { PackageRecord, PackageStatus } from '../src/domain/types';

const H = 3_600_000;
const D = 24 * H;
const iso = (d: Date) => d.toISOString();
const L = (y: number, m: number, d: number, h = 12, mi = 0) => new Date(y, m - 1, d, h, mi);

function pkg(over: {
  at: Date;
  closed?: Date;
  status?: PackageStatus;
  block?: string;
  unit?: string;
}): PackageRecord {
  const status = over.status ?? (over.closed ? 'entregue' : 'aguardando');
  const events: PackageRecord['events'] = [{ at: iso(over.at), by: 'Ana', action: 'recebido' }];
  if (over.closed && status !== 'aguardando') events.push({ at: iso(over.closed), by: 'Ana', action: status as 'entregue' });
  return {
    id: Math.random().toString(36),
    code: 'SEGREDO-123',
    carrier: 'correios',
    block: over.block ?? 'A',
    unit: over.unit ?? '101',
    recipientName: 'Fulana Secreta',
    status,
    receivedAt: iso(over.at),
    receivedBy: 'Ana',
    ...(over.closed && status === 'entregue' ? { deliveredAt: iso(over.closed) } : {}),
    events,
  };
}

const NOW = L(2026, 12, 22).getTime();
describe('monthlyReport', () => {
  it('mês sem dados', () => {
    const r = monthlyReport([], 2026, 11, NOW);
    expect(isEmptyReport(r)).toBe(true);
    expect(r.avgPickupMs).toBeNull();
    expect(r.medianPickupMs).toBeNull();
    expect(r.byBlock).toEqual([]);
  });

  it('conta recebidas por receivedAt e baixas pela data do evento', () => {
    const list = [
      pkg({ at: L(2026, 10, 30), closed: L(2026, 11, 2) }), // chegou em out, entregue em nov
      pkg({ at: L(2026, 11, 5), closed: L(2026, 11, 5, 14) }),
      pkg({ at: L(2026, 11, 6), closed: L(2026, 11, 8), status: 'devolvido' }),
      pkg({ at: L(2026, 11, 7), closed: L(2026, 12, 1), status: 'cancelado' }), // baixa em dez
      pkg({ at: L(2026, 11, 20) }),
    ];
    const r = monthlyReport(list, 2026, 11, NOW);
    expect(r).toMatchObject({ received: 4, delivered: 2, returned: 1, cancelled: 0 });
    // tempos: 3 d e 2 h -> média e mediana iguais (2 itens)
    expect(r.avgPickupMs).toBe((3 * D + 2 * H) / 2);
    expect(r.medianPickupMs).toBe(r.avgPickupMs);
  });

  it('mediana com número ímpar', () => {
    const list = [1, 2, 10].map((h) => pkg({ at: L(2026, 11, 3, 8), closed: new Date(L(2026, 11, 3, 8).getTime() + h * H) }));
    const r = monthlyReport(list, 2026, 11, NOW);
    expect(r.medianPickupMs).toBe(2 * H);
    expect(r.avgPickupMs).toBeCloseTo((13 / 3) * H);
  });

  it('virada de mês: 23:59 fica no mês, 00:00 do dia 1º vai para o seguinte', () => {
    const last = new Date(L(2026, 12, 1, 0, 0).getTime() - 60_000); // 30/11 23:59
    const first = L(2026, 12, 1, 0, 0);
    const list = [pkg({ at: last }), pkg({ at: first })];
    expect(monthlyReport(list, 2026, 11, NOW).received).toBe(1);
    expect(monthlyReport(list, 2026, 12, NOW).received).toBe(1);
    // dezembro -> janeiro
    expect(monthlyReport([pkg({ at: L(2026, 12, 31, 23, 59) }), pkg({ at: L(2027, 1, 1, 0, 0) })], 2026, 12, NOW).received).toBe(1);
  });

  it('paradas 7+: até min(baixa, fim do mês, agora); mês passado não muda com o dia da consulta', () => {
    const list = [
      pkg({ at: L(2026, 11, 1), closed: L(2026, 11, 8) }), // exatamente 7 d
      pkg({ at: L(2026, 11, 1), closed: L(2026, 11, 7) }), // 6 d
      pkg({ at: L(2026, 11, 2) }), // ainda aguardando: conta até o fim de novembro (28 d)
      pkg({ at: L(2026, 11, 28), closed: L(2026, 12, 20) }), // até o fim do mês: 2 d
      pkg({ at: L(2026, 12, 20) }), // dezembro, fora
    ];
    expect(monthlyReport(list, 2026, 11, NOW).stale).toBe(2);
    expect(monthlyReport(list, 2026, 11, L(2027, 6, 1).getTime()).stale).toBe(2);
    // mês corrente: limite é agora
    expect(monthlyReport(list, 2026, 12, L(2026, 12, 25).getTime()).stale).toBe(0);
    expect(monthlyReport(list, 2026, 12, L(2026, 12, 28).getTime()).stale).toBe(1);
  });

  it('aguardando no fim do mês', () => {
    const list = [
      pkg({ at: L(2026, 10, 10) }), // aguardando desde outubro
      pkg({ at: L(2026, 11, 5), closed: L(2026, 11, 6) }), // baixada no mês
      pkg({ at: L(2026, 11, 20), closed: L(2026, 12, 3) }), // baixada depois
      pkg({ at: L(2026, 12, 2) }), // chegou depois
    ];
    expect(monthlyReport(list, 2026, 11, NOW).waitingAtEnd).toBe(2);
    expect(monthlyReport(list, 2026, 12, L(2026, 12, 10).getTime()).waitingAtEnd).toBe(2); // out + dez
  });

  it('devolvida/cancelada sem evento usa deliveredAt como baixa', () => {
    const base = pkg({ at: L(2026, 11, 3), closed: L(2026, 11, 9), status: 'devolvido' });
    const canc = pkg({ at: L(2026, 11, 3), closed: L(2026, 11, 9), status: 'cancelado' });
    const semEvento = [base, canc].map((p) => ({ ...p, events: p.events.slice(0, 1), deliveredAt: iso(L(2026, 11, 9)) }));
    const r = monthlyReport(semEvento, 2026, 11, NOW);
    expect(r).toMatchObject({ returned: 1, cancelled: 1 });
  });

  it('bloco com menos de 3 vira "menos de 3" no texto e no objeto', () => {
    const tres = [1, 2, 3].map((d) => pkg({ at: L(2026, 11, d), block: 'C' }));
    const r = monthlyReport([...tres, pkg({ at: L(2026, 11, 4), block: 'D' })], 2026, 11, NOW);
    expect(r.byBlock).toEqual([{ block: 'C', received: 3 }, { block: 'D', received: null }]);
    const t = reportText(r, formatDuration);
    expect(t).toContain('Bloco C: 3');
    expect(t).toContain('Bloco D: menos de 3');
  });

  it('contagem por bloco agrega o bloco, sem apto, e some quando não há bloco', () => {
    const list = [pkg({ at: L(2026, 11, 3), block: 'B', unit: '1' }), pkg({ at: L(2026, 11, 4), block: 'B', unit: '2' }), pkg({ at: L(2026, 11, 5), block: 'A' })];
    expect(monthlyReport(list, 2026, 11, NOW).byBlock).toEqual([
      { block: 'A', received: null },
      { block: 'B', received: null },
    ]);
    const semBloco = monthlyReport([pkg({ at: L(2026, 11, 3), block: '' })], 2026, 11, NOW);
    expect(semBloco.byBlock).toEqual([]);
    expect(reportText(semBloco, formatDuration)).not.toContain('por bloco');
  });

  it('não contém dado pessoal, no objeto nem no texto', () => {
    const r = monthlyReport([pkg({ at: L(2026, 11, 3), closed: L(2026, 11, 4), unit: '4321' })], 2026, 11, NOW);
    const all = JSON.stringify(r) + reportText(r, formatDuration);
    for (const s of ['Fulana', 'Secreta', 'SEGREDO', '4321', 'Ana']) expect(all).not.toContain(s);
  });

  it('texto com título, mês por extenso e números', () => {
    const r = monthlyReport([pkg({ at: L(2026, 11, 3), closed: L(2026, 11, 4) })], 2026, 11, NOW);
    const t = reportText(r, formatDuration);
    expect(t).toContain('Relatório de encomendas - novembro de 2026');
    expect(t).toContain('Recebidas: 1');
    expect(t).toContain('Entregues: 1');
    expect(t).toContain('Paradas 7+ dias (das recebidas no mês): 0');
    expect(t).toContain('Aguardando no fim do mês: 0');
    expect(t).toContain('Baixas contadas no mês em que aconteceram.');
  });

  it('lastMonths: 12 meses, do atual para trás, atravessando o ano', () => {
    const m = lastMonths(L(2026, 2, 10).getTime(), 12);
    expect(m[0]).toEqual({ ano: 2026, mes: 2 });
    expect(m[1]).toEqual({ ano: 2026, mes: 1 });
    expect(m[2]).toEqual({ ano: 2025, mes: 12 });
    expect(m).toHaveLength(12);
  });
});
