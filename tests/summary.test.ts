import { describe, expect, it } from 'vitest';
import { formatDuration, summarize } from '../src/domain/summary';
import type { PackageRecord, PackageStatus } from '../src/domain/types';

const NOW = Date.parse('2026-06-30T12:00:00Z');
const H = 3_600_000;
const D = 24 * H;

function pkg(status: PackageStatus, receivedAgo: number, pickedAfter?: number): PackageRecord {
  const received = NOW - receivedAgo;
  return {
    id: String(Math.random()),
    code: 'X',
    carrier: 'outra',
    block: '',
    unit: '1',
    recipientName: '',
    status,
    receivedAt: new Date(received).toISOString(),
    receivedBy: 'p',
    deliveredAt: pickedAfter === undefined ? undefined : new Date(received + pickedAfter).toISOString(),
    events: [],
  };
}

describe('summarize', () => {
  it('período vazio', () => {
    expect(summarize([], 0, NOW)).toEqual({
      received: 0, delivered: 0, returned: 0, cancelled: 0, waitingNow: 0, staleNow: 0, avgPickupMs: null,
    });
  });

  it('só pendentes: sem média e conta paradas há 7+ dias', () => {
    const r = summarize([pkg('aguardando', 1 * H), pkg('aguardando', 7 * D), pkg('aguardando', 8 * D)], 0, NOW);
    expect(r.received).toBe(3);
    expect(r.waitingNow).toBe(3);
    expect(r.staleNow).toBe(2);
    expect(r.avgPickupMs).toBeNull();
  });

  it('mistura e média só das entregues', () => {
    const r = summarize(
      [
        pkg('entregue', 2 * D, 1 * H),
        pkg('entregue', 2 * D, 3 * H),
        pkg('devolvido', 2 * D, 50 * H),
        pkg('cancelado', 1 * D),
        pkg('aguardando', 1 * D),
      ],
      0,
      NOW,
    );
    expect(r).toMatchObject({ received: 5, delivered: 2, returned: 1, cancelled: 1, waitingNow: 1, staleNow: 0 });
    expect(r.avgPickupMs).toBe(2 * H);
  });

  it('"Hoje" com encomenda aguardando há 10 dias: fora do fluxo, dentro do estado atual', () => {
    const r = summarize([pkg('aguardando', 10 * D)], NOW - D, NOW);
    expect(r.received).toBe(0);
    expect(r.waitingNow).toBe(1);
    expect(r.staleNow).toBe(1);
  });

  it('borda do período: recebido exatamente em since entra; antes não', () => {
    const since = NOW - 7 * D;
    const r = summarize([pkg('aguardando', 7 * D), pkg('aguardando', 7 * D + 1)], since, NOW);
    expect(r.received).toBe(1);
  });
});

describe('formatDuration', () => {
  it('formata', () => {
    expect(formatDuration(10_000)).toBe('menos de 1 min');
    expect(formatDuration(40 * 60_000)).toBe('40 min');
    expect(formatDuration(2 * H + 15 * 60_000)).toBe('2 h 15 min');
    expect(formatDuration(3 * H)).toBe('3 h');
    expect(formatDuration(D + 3 * H)).toBe('1 dia 3 h');
    expect(formatDuration(2 * D)).toBe('2 dias');
    expect(formatDuration(59_500)).toBe('1 min');
    expect(formatDuration(29_999)).toBe('menos de 1 min');
    expect(formatDuration(D)).toBe('1 dia');
  });
});
