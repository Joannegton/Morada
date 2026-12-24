import { describe, expect, it } from 'vitest';
import { ACTIVITY_INTERVAL_MS, BACKGROUND_GRACE_MS, groupByUnit, shouldEndAfterBackground, shouldSendActivity } from '../src/domain/session-guard';

describe('tolerância em segundo plano (S21)', () => {
  it('60 s ainda vale; 61 s encerra; relógio que voltou encerra; sem horário não encerra', () => {
    expect(shouldEndAfterBackground(1000, 1000 + BACKGROUND_GRACE_MS)).toBe(false);
    expect(shouldEndAfterBackground(1000, 1000 + BACKGROUND_GRACE_MS + 1)).toBe(true);
    expect(shouldEndAfterBackground(5000, 1000)).toBe(true);
    expect(shouldEndAfterBackground(null, 1e12)).toBe(false);
  });
});

describe('atividade (S3): no máximo 1 a cada 30 s', () => {
  it('primeira vez envia; antes de 30 s não; a partir de 30 s sim', () => {
    expect(shouldSendActivity(null, 0)).toBe(true);
    expect(shouldSendActivity(1000, 1000 + ACTIVITY_INTERVAL_MS - 1)).toBe(false);
    expect(shouldSendActivity(1000, 1000 + ACTIVITY_INTERVAL_MS)).toBe(true);
    expect(shouldSendActivity(5000, 1000)).toBe(true);
  });
});

describe('groupByUnit', () => {
  it('agrupa por apto, ordena numericamente e acha a mais antiga', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    const rows = groupByUnit(
      [
        { block: '', unit: '101', receivedAt: '2026-12-23T08:00:00Z' },
        { block: '', unit: '20', receivedAt: '2026-12-20T08:00:00Z' },
        { block: '', unit: '101', receivedAt: '2026-12-10T08:00:00Z' },
      ],
      now,
    );
    expect(rows.map((r) => [r.unit, r.count, r.oldestDays])).toEqual([['20', 1, 3], ['101', 2, 13]]);
  });
});

import { SESSION_ENDED_TEXT, unauthorizedNotice } from '../src/domain/session-guard';

describe('401 tardio (B1)', () => {
  it('só quem está logado vai à entrada com aviso; entrada, carregando e sem rede mantêm a fase', () => {
    expect(unauthorizedNotice('ready')).toBe(SESSION_ENDED_TEXT);
    expect(unauthorizedNotice('new-password')).toBe(SESSION_ENDED_TEXT);
    expect(unauthorizedNotice('entry')).toBeNull();
    expect(unauthorizedNotice('loading')).toBeNull();
    expect(unauthorizedNotice('offline')).toBeNull();
  });
});
