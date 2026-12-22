import { describe, expect, it } from 'vitest';
import { parseSyncConfig } from '../src/domain/sync-config';
import { normalizeCondoFields, normalizePackageForSync } from '../src/domain/sync-normalize';
import { AUTH_CONFIRM_MS, backoffMs, decideAuth, planBatches, removedText, retriesAutomatically } from '../src/domain/sync-status';
import type { PackageRecord } from '../src/domain/types';
import { validSyncConfig } from './helpers/sync-config';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const fail = { status: 401 as const, code: 'unauthorized' as const, reason: null, on: null };

describe('recuo', () => {
  it('5 s, 10 s, 20 s... até 5 min', () => {
    expect([0, 1, 2, 3, 20].map(backoffMs)).toEqual([0, 5_000, 10_000, 20_000, 300_000]);
  });
});

describe('lotes de envio', () => {
  const item = (i: number, size: number) => ({ rid: String(i).padStart(32, '0'), baseRev: 0, blob: 'A'.repeat(size) });
  it('no máximo 100 itens por lote', () => {
    const batches = planBatches(Array.from({ length: 250 }, (_, i) => item(i, 10)));
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
  });
  it('corta por bytes, mantendo a ordem', () => {
    const items = Array.from({ length: 10 }, (_, i) => item(i, 400_000));
    const batches = planBatches(items, 1_900_000);
    expect(batches.every((b) => JSON.stringify(b).length < 1_900_000)).toBe(true);
    expect(batches.flat().map((i) => i.rid)).toEqual(items.map((i) => i.rid));
    expect(batches.length).toBeGreaterThan(1);
  });
  it('um item maior que o teto vai sozinho', () => {
    const batches = planBatches([item(1, 10), item(2, 2_000_000), item(3, 10)], 1_900_000);
    expect(batches.map((b) => b.length)).toEqual([1, 1, 1]);
  });
});

describe('401/403 (decideAuth)', () => {
  it('a primeira resposta só suspende', () => {
    const d = decideAuth(undefined, fail, NOW);
    expect(d.action).toBe('suspend');
  });
  it('a mesma resposta antes de 60 s continua suspensa; depois confirma', () => {
    const first = decideAuth(undefined, fail, NOW);
    if (first.action !== 'suspend') throw new Error();
    const soon = new Date(NOW.getTime() + AUTH_CONFIRM_MS - 1);
    expect(decideAuth(first.suspension, fail, soon).action).toBe('suspend');
    expect(decideAuth(first.suspension, fail, new Date(NOW.getTime() + AUTH_CONFIRM_MS)).action).toBe('confirm');
  });
  it('resposta diferente reinicia a contagem', () => {
    const first = decideAuth(undefined, fail, NOW);
    if (first.action !== 'suspend') throw new Error();
    const other = { ...fail, status: 403 as const, code: 'revoked' as const, reason: 'revoked' };
    const later = new Date(NOW.getTime() + 5 * AUTH_CONFIRM_MS);
    expect(decideAuth(first.suspension, other, later).action).toBe('suspend');
  });
  it('restore nunca confirma, nem repetido por horas', () => {
    const restore = { status: 403 as const, code: 'revoked' as const, reason: 'restore', on: '2026-06-01' };
    const first = decideAuth(undefined, restore, NOW);
    if (first.action !== 'suspend') throw new Error();
    expect(first.suspension.reason).toBe('restore');
    const later = new Date(NOW.getTime() + 10 * 3_600_000);
    expect(decideAuth(first.suspension, restore, later).action).toBe('suspend');
    expect(retriesAutomatically(first.suspension)).toBe(false);
  });
  it('só a suspensão por 401/403 tenta sozinha', () => {
    expect(retriesAutomatically(undefined)).toBe(true);
    expect(retriesAutomatically({ reason: 'auth', since: NOW.toISOString() })).toBe(true);
    for (const reason of ['jseq', 'key-mismatch', 'key-mismatch-epoch'] as const) {
      expect(retriesAutomatically({ reason, since: NOW.toISOString() })).toBe(false);
    }
  });
  it('texto de remoção mostra data e motivo e manda confirmar com o síndico', () => {
    const t = removedText({ code: 'revoked', reason: 'key-rotated', on: '2026-03-12' });
    expect(t).toContain('12/03');
    expect(t).toContain('síndico');
  });
});

describe('configuração (parseSyncConfig)', () => {
  it('aceita a válida e recusa qualquer desvio', () => {
    const ok = validSyncConfig();
    expect(parseSyncConfig(JSON.parse(JSON.stringify(ok)))).toEqual(ok);
    expect(parseSyncConfig({ ...ok, extra: 1 })).toBeNull();
    expect(parseSyncConfig({ ...ok, token: 'curto' })).toBeNull();
    expect(parseSyncConfig({ ...ok, cursor: -1 })).toBeNull();
    expect(parseSyncConfig({ ...ok, apiOrigin: 'http://x' })).toBeNull();
    expect(parseSyncConfig({ ...ok, suspension: { reason: 'inventada', since: NOW.toISOString() } })).toBeNull();
    expect(parseSyncConfig(null)).toBeNull();
  });
});

describe('normalização na ativação', () => {
  const base: PackageRecord = {
    id: '11111111-1111-4111-8111-111111111111',
    code: 'ABC123',
    carrier: 'mercado_livre',
    block: 'a',
    unit: '302',
    recipientName: '  Maria  ',
    status: 'aguardando',
    receivedAt: '2026-05-01T10:00:00Z',
    receivedBy: 'Porteiro',
    events: [{ at: '2026-05-01T10:00:00Z', by: 'Porteiro', action: 'recebido' }],
  };
  it('limpa texto e datas e valida', () => {
    const n = normalizePackageForSync(base, {});
    expect(n?.recipientName).toBe('Maria');
    expect(n?.receivedAt).toBe('2026-05-01T10:00:00.000Z');
    expect(n?.block).toBe('A');
  });
  it('encomenda sem como normalizar fica de fora', () => {
    expect(normalizePackageForSync({ ...base, receivedAt: 'não é data' }, {})).toBeNull();
  });
  it('ajustes: piso de 30 dias, lista ordenada e omitida se vazia', () => {
    expect(normalizeCondoFields({ retentionDays: 10, autoLockMinutes: 5, unitList: ['B|2', 'A|1'] })).toEqual({ retentionDays: 30, autoLockMinutes: 5, unitList: ['A|1', 'B|2'] });
    expect('unitList' in normalizeCondoFields({ retentionDays: 90, autoLockMinutes: 5, unitList: [] })).toBe(false);
  });
});
