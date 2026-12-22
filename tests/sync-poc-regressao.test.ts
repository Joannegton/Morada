import { describe, expect, it } from 'vitest';
import { hasConflictingClosures, mergePackage } from '../src/domain/merge';
import { checkedMergePackage } from '../src/domain/merge-checked';
import { parseEnvelope } from '../src/domain/sync-envelope';
import { applyTombstone, canDeleteLocal, reconcile, rejectsFuture } from '../src/domain/sync-rules';
import type { PackageRecord } from '../src/domain/types';

/** Regressão do PoC da revisão de segurança: cada linha tem de dar o resultado seguro. */
const now = new Date('2026-12-18T12:00:00.000Z');
const id = '11111111-1111-4111-8111-111111111111';
const dev = '22222222-2222-4222-8222-222222222222';
const sid = '44444444-4444-4444-8444-444444444444';
const legit: PackageRecord = {
  id, code: 'ABC123', carrier: 'correios', block: 'A', unit: '302', recipientName: 'Maria', status: 'aguardando',
  receivedAt: '2026-12-17T10:00:00.000Z', receivedBy: 'Joao', events: [{ at: '2026-12-17T10:00:00.000Z', by: 'Joao', action: 'recebido' }],
};
const wrap = (kind: string, body: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, kind, id: kind === 'condo-settings' ? 'condo-settings' : id, deviceId: dev, body, ...extra });

describe('PoC: data retroativa', () => {
  const evil = {
    ...legit, code: 'XYZ', recipientName: 'Fulano', receivedAt: '2000-01-01T00:00:00.000Z', status: 'cancelado',
    deliveredAt: '2000-01-02T00:00:00.000Z', deliveredBy: 'x', closedReason: 'y',
  };
  it('o parse recusa a encomenda retroativa', () => {
    expect(parseEnvelope(wrap('pkg', evil)).ok).toBe(false);
  });
  it('mesmo uma retroativa bem formada (2020) não é apagada por tombstone: o aparelho a viu agora', () => {
    const back: PackageRecord = {
      ...legit, receivedAt: '2020-01-01T00:00:00.000Z', status: 'cancelado', deliveredAt: '2020-01-02T00:00:00.000Z', deliveredBy: 'x', closedReason: 'y',
      events: [
        { at: '2020-01-01T00:00:00.000Z', by: 'Joao', action: 'recebido' },
        { at: '2020-01-02T00:00:00.000Z', by: 'x', action: 'cancelado', detail: 'y' },
      ],
    };
    expect(parseEnvelope(wrap('pkg', back)).ok).toBe(true);
    const seen = now.toISOString();
    expect(applyTombstone({ kind: 'pkg', record: back, closedSeenAt: seen }, [{ record: back, closedSeenAt: seen }], 180, now)).toEqual({ apply: false, suspicious: true });
    expect(reconcile([{ kind: 'pkg', record: back, closedSeenAt: seen }], new Set(), 180, now).remove).toEqual([]);
    expect(canDeleteLocal({ kind: 'pkg', record: back, closedSeenAt: seen }, [], 0, now)).toBe(false);
  });
  it('troca de imutáveis por receivedAt antigo é sinalizada e não é aceita em silêncio', () => {
    const r = checkedMergePackage(legit, { ...evil, receivedAt: '2020-01-01T00:00:00.000Z', status: 'aguardando', deliveredAt: undefined, deliveredBy: undefined, closedReason: undefined, events: [{ at: '2020-01-01T00:00:00.000Z', by: 'Joao', action: 'recebido' }] } as PackageRecord);
    expect(r.suspicious).toBe(true);
    expect(r.value.code).toBe('ABC123');
  });
});

describe('PoC: baixas e assinaturas', () => {
  it('devolvido x entregue: vence entregue e o conflito é sinalizado', () => {
    const dev1: PackageRecord = {
      ...legit, status: 'devolvido', deliveredAt: '2026-12-18T09:00:00.000Z', deliveredBy: 'J', closedReason: 'r',
      events: [...legit.events, { at: '2026-12-18T09:00:00.000Z', by: 'J', action: 'devolvido', detail: 'r' }],
    };
    const ent: PackageRecord = {
      ...legit, status: 'entregue', deliveredAt: '2026-12-18T11:00:00.000Z', deliveredBy: 'E', pickedUpBy: 'Fake',
      signatureId: '33333333-3333-4333-8333-333333333333',
      events: [...legit.events, { at: '2026-12-18T11:00:00.000Z', by: 'E', action: 'entregue', detail: 'Retirado por Fake' }],
    };
    const m = mergePackage(dev1, ent);
    expect(m.status).toBe('entregue');
    expect(hasConflictingClosures(m)).toBe(true);
    expect(checkedMergePackage(dev1, ent).conflictingClosures).toBe(true);
  });
  it('assinatura órfã: tombstone ignorado e reconcile reenvia', () => {
    expect(applyTombstone({ kind: 'sig', id: sid }, [{ record: legit }], 180, now)).toEqual({ apply: false, suspicious: true });
    const r = reconcile([{ kind: 'sig', id: sid }, { kind: 'pkg', record: legit }], new Set([`pkg:${id}`]), 180, now);
    expect(r.remove).toEqual([]);
    expect(r.resend).toEqual([`sig:${sid}`]);
  });
  it('retenção 0 não apaga', () => {
    const d: PackageRecord = { ...legit, status: 'devolvido', deliveredAt: '2026-12-18T09:00:00.000Z', deliveredBy: 'J', closedReason: 'r' };
    expect(canDeleteLocal({ kind: 'pkg', record: d, closedSeenAt: d.deliveredAt }, [], 0, now)).toBe(false);
  });
});

describe('PoC: estouro de eventos, ano estendido, status/campos, bidi', () => {
  it('merge que estoura 100 eventos mantém o local e não envia', () => {
    const mk = (p: string): PackageRecord => ({
      ...legit,
      events: [legit.events[0]!, ...Array.from({ length: 99 }, (_, i) => ({ at: '2026-12-17T11:00:00.000Z', by: p + i, action: 'apto_alterado' as const }))],
    });
    const local = mk('a');
    const r = checkedMergePackage(local, mk('b'));
    expect(r).toMatchObject({ dirty: true, suspicious: true });
    expect(r.value).toBe(local);
  });
  it('ano estendido recusado', () => {
    expect(parseEnvelope(wrap('condo-settings', { retentionDays: 30, autoLockMinutes: 60, updatedAt: '-000001-01-01T00:00:00.000Z' })).ok).toBe(false);
  });
  it('cancelado com assinatura, retirante e data anterior ao recebimento recusado', () => {
    const odd = { ...legit, status: 'cancelado', deliveredAt: '2026-12-16T00:00:00.000Z', closedReason: 'x', signatureId: sid, pickedUpBy: 'Z' };
    expect(parseEnvelope(wrap('pkg', odd)).ok).toBe(false);
  });
  it('bidi e largura zero recusados', () => {
    expect(parseEnvelope(wrap('pkg', { ...legit, recipientName: 'Ma\u202Eair\u200B' })).ok).toBe(false);
  });
  it('futuro: tolerância de 10 min', () => {
    const r = parseEnvelope(wrap('condo-settings', { retentionDays: 30, autoLockMinutes: 5, updatedAt: '2026-12-18T12:20:00.000Z' }));
    expect(r.ok && rejectsFuture(r.item as never, now)).toBe(true);
  });
});
