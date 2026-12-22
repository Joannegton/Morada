import { describe, expect, it } from 'vitest';
import { formatDuration, formatShiftSummary, summarize, summarizeShift } from '../src/domain/summary';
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

describe('summarizeShift', () => {
  const since = NOW - 2 * H;
  function withEvents(p: PackageRecord, evs: [string, 'recebido' | 'entregue', number][]): PackageRecord {
    return { ...p, events: evs.map(([by, action, ago]) => ({ at: new Date(NOW - ago).toISOString(), by, action })) };
  }

  it('conta só eventos do porteiro desde o início do turno', () => {
    const list = [
      withEvents(pkg('entregue', H), [['Ana', 'recebido', H], ['Ana', 'entregue', 30 * 60_000]]),
      withEvents(pkg('aguardando', H), [['Bia', 'recebido', H]]),
      withEvents(pkg('entregue', 5 * H), [['Ana', 'recebido', 5 * H], ['Ana', 'entregue', 3 * H]]),
      withEvents(pkg('aguardando', 8 * D), [['Ana', 'recebido', 8 * D]]),
    ];
    const s = summarizeShift(list, 'Ana', since, NOW);
    expect(s).toEqual({ received: 1, delivered: 1, waitingNow: 2, stalledNow: 1 });
  });

  it('turno novo zera os números do porteiro', () => {
    const list = [withEvents(pkg('aguardando', H), [['Ana', 'recebido', H]])];
    expect(summarizeShift(list, 'Ana', NOW, NOW).received).toBe(0);
  });

  it('texto sem apto, morador nem código', () => {
    const p = { ...pkg('aguardando', H), code: 'SECRETO-123', unit: '904', block: 'Z', recipientName: 'Maria Souza' };
    const s = summarizeShift([withEvents(p, [['Ana', 'recebido', H]])], 'Ana', since, NOW);
    const text = formatShiftSummary(s, 'Ana', since, NOW);
    expect(text).toContain('Turno de Ana');
    expect(text).toContain('1 recebida, 0 entregues. Na portaria agora: 1. Paradas há 7+ dias: 0 encomendas.');
    for (const bad of ['SECRETO', '904', 'Maria', 'Souza']) expect(text).not.toContain(bad);
  });
});

describe('summarizeShift: bordas e formato', () => {
  const zero = { received: 14, delivered: 9, waitingNow: 31, stalledNow: 4 };

  it('evento exatamente em since conta', () => {
    const p = { ...pkg('aguardando', H), events: [{ at: new Date(NOW - 2 * H).toISOString(), by: 'Ana', action: 'recebido' as const }] };
    expect(summarizeShift([p], 'Ana', NOW - 2 * H, NOW).received).toBe(1);
  });

  it('compara o nome ignorando maiúsculas e espaços nas pontas', () => {
    const p = { ...pkg('aguardando', H), events: [{ at: new Date(NOW - H).toISOString(), by: 'JOÃO ', action: 'recebido' as const }] };
    expect(summarizeShift([p], ' joão', NOW - 2 * H, NOW).received).toBe(1);
  });

  it('mesmo dia: hora 24h e data', () => {
    const since = new Date(2026, 11, 22, 7, 0).getTime();
    const now = new Date(2026, 11, 22, 15, 12).getTime();
    expect(formatShiftSummary(zero, 'Carlos', since, now)).toBe(
      'Turno de Carlos, 07:00–15:12 (22/12): 14 recebidas, 9 entregues. Na portaria agora: 31. Paradas há 7+ dias: 4 encomendas.',
    );
  });

  it('turno que atravessa a meia-noite mostra as duas datas e usa 00 (não 24)', () => {
    const since = new Date(2026, 11, 21, 22, 0).getTime();
    const now = new Date(2026, 11, 22, 0, 5).getTime();
    const text = formatShiftSummary(zero, 'Carlos', since, now);
    expect(text).toContain('21/12 22:00 – 22/12 00:05');
  });
});
