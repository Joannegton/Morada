import { describe, expect, it } from 'vitest';
import { mergeSignature } from '../src/domain/merge';
import { checkedMergePackage } from '../src/domain/merge-checked';
import { parseEnvelope } from '../src/domain/sync-envelope';
import type { PackageRecord } from '../src/domain/types';

/** Regressão da terceira conferência de segurança (poc3). */
const id = '11111111-1111-4111-8111-111111111111';
const dev = '22222222-2222-4222-8222-222222222222';
const S = '33333333-3333-4333-8333-333333333333';
const H = '8'.repeat(64);
const H2 = '0'.repeat(63) + '1';
const wrap = (body: unknown) => JSON.stringify({ v: 1, kind: 'pkg', id, deviceId: dev, body });
const base: PackageRecord = {
  id, code: 'ABC123', carrier: 'correios', block: 'A', unit: '302', recipientName: 'Maria', status: 'aguardando',
  receivedAt: '2026-12-17T10:00:00.000Z', receivedBy: 'Joao', events: [{ at: '2026-12-17T10:00:00.000Z', by: 'Joao', action: 'recebido' }],
};
const legit: PackageRecord = {
  ...base, status: 'entregue', deliveredAt: '2026-12-18T11:00:00.000Z', deliveredBy: 'J', pickedUpBy: 'Maria', signatureId: S, signatureHashes: { [S]: H },
  events: [...base.events, { at: '2026-12-18T11:00:00.000Z', by: 'J', action: 'entregue', detail: 'Retirado por Maria' }],
};

describe('1: hash de assinatura imutável', () => {
  it('hash remoto diferente: o local fica, suspeito e dirty; a assinatura falsa não é preferida', () => {
    const evil = { ...legit, signatureHashes: { [S]: H2 } };
    const pe = parseEnvelope(wrap(evil));
    expect(pe.ok).toBe(true);
    const m = checkedMergePackage(legit, (pe as { ok: true; item: { body: PackageRecord } }).item.body);
    expect(m.value.signatureHashes).toEqual({ [S]: H });
    expect(m).toMatchObject({ suspicious: true, dirty: true });
    const r = mergeSignature({ png: 'LEGIT', sha256: H }, { png: 'FAKE', sha256: H2 });
    expect(r.winner.png).toBe('LEGIT');
    expect(r.divergent).toBe(true);
  });
});

describe('2: imutáveis com cópia local', () => {
  it('versão com receivedAt anterior não apaga o recebido local', () => {
    const e2: PackageRecord = { ...base, code: 'XYZ9', recipientName: 'Fulano', receivedAt: '2026-12-01T00:00:00.000Z', receivedBy: 'Outro', events: [{ at: '2026-12-01T00:00:00.000Z', by: 'Outro', action: 'recebido' }] };
    const m = checkedMergePackage(base, e2);
    expect(m.value).toMatchObject({ code: 'ABC123', recipientName: 'Maria' });
    expect(m.value.events.map((e) => `${e.by}:${e.action}`)).toEqual(['Joao:recebido']);
    expect(m).toMatchObject({ suspicious: true, dirty: true });
  });
});

describe('3: reparo', () => {
  const dv: PackageRecord = {
    ...base, status: 'devolvido', deliveredAt: '2026-12-18T09:00:00.000Z', deliveredBy: 'J', closedReason: 'r',
    events: [...base.events, { at: '2026-12-18T09:00:00.000Z', by: 'J', action: 'devolvido', detail: 'r' }],
  };
  const rp: PackageRecord = {
    ...base, status: 'entregue', deliveredAt: '2026-12-18T10:00:00.000Z', deliveredBy: 'X', pickedUpBy: 'Fake',
    events: [
      ...base.events,
      { at: '2026-12-18T10:00:00.000Z', by: 'X', action: 'reparo', detail: 'assinatura perdida (reparo)' },
      { at: '2026-12-18T10:00:00.000Z', by: 'X', action: 'entregue', detail: 'x' },
    ],
  };
  it('reparada forjada vencendo devolvido: suspeito e indicador ligado (a UI vê que não há assinatura)', () => {
    const pr = parseEnvelope(wrap(rp));
    expect(pr.ok).toBe(true);
    const m = checkedMergePackage(dv, rp);
    expect(m.value.status).toBe('entregue');
    expect(m).toMatchObject({ suspicious: true, conflictingClosures: true, signatureLost: true });
  });
  it('reparada contra entregue assinada: mantém a assinatura, suspeito, sem indicador', () => {
    const m = checkedMergePackage(legit, rp);
    expect(m.value.signatureId).toBe(S);
    expect(m.value.events.some((e) => e.action === 'reparo')).toBe(true);
    expect(m).toMatchObject({ suspicious: true, signatureLost: false });
  });
});
