import { describe, expect, it } from 'vitest';
import {
  applyTombstone,
  canDeleteLocal,
  canPurgeSignatureLocally,
  closureChanged,
  effectiveAutoLock,
  effectiveRetention,
  findSharedSignatures,
  isAuditExpired,
  reconcile,
  rejectsFuture,
  signaturesLeftOrphan,
  syncKey,
  type LocalItem,
  type LocalPackages,
} from '../src/domain/sync-rules';
import { findPendingDuplicates } from '../src/domain/duplicates';
import type { AuditEvent, PackageRecord } from '../src/domain/types';

const now = new Date('2026-12-18T12:00:00.000Z');
const ago = (days: number): string => new Date(now.getTime() - days * 86_400_000).toISOString();
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pkg = (id: number, over: Partial<PackageRecord> = {}): PackageRecord => ({
  id: uuid(id), code: 'ABC123', carrier: 'outra', block: 'A', unit: '1', recipientName: 'M', status: 'aguardando',
  receivedAt: ago(400), receivedBy: 'Ana', events: [{ at: ago(400), by: 'Ana', action: 'recebido' }], ...over,
});
const closed = (id: number, days: number, sig?: string): PackageRecord =>
  pkg(id, { status: 'cancelado', deliveredAt: ago(days), deliveredBy: 'Ana', closedReason: 'x', ...(sig ? { signatureId: sig } : {}) });
/** Registro baixado e visto por este aparelho na mesma data da baixa (criado localmente). */
const L = (p: PackageRecord, seen?: string): LocalPackages => ({ record: p, closedSeenAt: seen ?? p.deliveredAt });
const item = (p: PackageRecord, seen?: string): LocalItem => ({ kind: 'pkg', record: p, closedSeenAt: seen ?? p.deliveredAt });
const audit = (days: number): AuditEvent => ({ type: 'device-added', at: ago(days), by: 'Ana', deviceLabel: 'Tablet' });

describe('applyTombstone', () => {
  it('sem registro local: aceita', () => {
    expect(applyTombstone(undefined, [], 180, now)).toEqual({ apply: true, suspicious: false });
  });
  it('pkg só apaga se expirou na retenção efetiva', () => {
    const exp = closed(1, 200);
    const fresh = closed(2, 10);
    expect(applyTombstone(item(exp), [L(exp)], 180, now).apply).toBe(true);
    expect(applyTombstone(item(fresh), [L(fresh)], 180, now)).toEqual({ apply: false, suspicious: true });
    expect(applyTombstone(item(pkg(3)), [], 180, now).apply).toBe(false); // pendente nunca
  });
  it('data retroativa remota não apaga: conta o maior entre deliveredAt e quando este aparelho viu a baixa', () => {
    const backdated = closed(1, 4000);
    expect(applyTombstone(item(backdated, now.toISOString()), [L(backdated, now.toISOString())], 180, now).apply).toBe(false);
    expect(applyTombstone(item(backdated, ago(10)), [], 180, now).apply).toBe(false);
    expect(applyTombstone(item(backdated, ago(200)), [], 180, now).apply).toBe(true);
    // sem seenAt local (desconhecido): nunca apaga
    expect(applyTombstone({ kind: 'pkg', record: backdated }, [{ record: backdated }], 180, now).apply).toBe(false);
  });
  it('piso de 30 dias e retenção inválida', () => {
    const p = closed(1, 20);
    expect(canDeleteLocal(item(p), [L(p)], 1, now)).toBe(false);
    expect(canDeleteLocal(item(p), [L(p)], 0, now)).toBe(false);
    expect(canDeleteLocal(item(closed(2, 40)), [], 0, now)).toBe(true); // 0 vira 30
    expect(canDeleteLocal(item(closed(2, 400)), [], NaN, now)).toBe(false);
    expect(canDeleteLocal(item(closed(2, 400)), [], -5, now)).toBe(true); // piso de 30
  });
  it('sig: referenciada só se todas as encomendas expiraram; órfã nunca por tombstone', () => {
    const s = uuid(900);
    const a = closed(1, 200, s);
    const b = { ...closed(2, 10), extraSignatureIds: [s] };
    expect(applyTombstone({ kind: 'sig', id: s, seenAt: ago(300) }, [L(a)], 180, now).apply).toBe(true);
    expect(applyTombstone({ kind: 'sig', id: s, seenAt: ago(300) }, [L(a), L(b)], 180, now).apply).toBe(false);
    // a própria sig vista há pouco (ou sem seenAt): não apaga, mesmo com a encomenda expirada
    expect(applyTombstone({ kind: 'sig', id: s, seenAt: ago(1) }, [L(a)], 180, now).apply).toBe(false);
    expect(applyTombstone({ kind: 'sig', id: s }, [L(a)], 180, now).apply).toBe(false);
    expect(applyTombstone({ kind: 'sig', id: s, seenAt: ago(1000) }, [], 180, now)).toEqual({ apply: false, suspicious: true });
  });
  it('limpeza local de assinatura órfã: só após retenção efetiva + 7 dias desde seenAt', () => {
    const s = uuid(901);
    expect(canPurgeSignatureLocally({ id: s, seenAt: ago(186) }, [], 180, now)).toBe(false);
    expect(canPurgeSignatureLocally({ id: s, seenAt: ago(188) }, [], 180, now)).toBe(true);
    expect(canPurgeSignatureLocally({ id: s }, [], 180, now)).toBe(false);
    const a = closed(1, 200, s);
    expect(canPurgeSignatureLocally({ id: s, seenAt: ago(300) }, [L(a)], 180, now)).toBe(true);
    expect(canPurgeSignatureLocally({ id: s }, [L(a)], 180, now)).toBe(false);
    expect(canPurgeSignatureLocally({ id: s, seenAt: ago(300) }, [L(closed(2, 5, s))], 180, now)).toBe(false);
  });
  it('apagar encomenda leva junto as assinaturas que ficam órfãs', () => {
    const s = uuid(902), t = uuid(903);
    const a = { ...closed(1, 200, s), extraSignatureIds: [t] };
    const other = closed(2, 5, t);
    const seen = { [s]: ago(300), [t]: ago(300) };
    expect(signaturesLeftOrphan(a, [a, other], seen, 180, now)).toEqual([s]);
    expect(signaturesLeftOrphan(a, [a, other], { [s]: ago(1) }, 180, now)).toEqual([]); // sig recém-vista fica
    expect(signaturesLeftOrphan(a, [a, other], {}, 180, now)).toEqual([]);
    expect(findSharedSignatures([a, other])).toEqual([t]);
    expect(findSharedSignatures([a])).toEqual([]);
  });
  it('audit só com mais de 365 dias contados de max(at, seenAt)', () => {
    const a364 = audit(364), a366 = audit(366);
    expect(applyTombstone({ kind: 'audit', id: uuid(1), record: a364, seenAt: a364.at }, [], 180, now).apply).toBe(false);
    expect(applyTombstone({ kind: 'audit', id: uuid(1), record: a366, seenAt: a366.at }, [], 180, now).apply).toBe(true);
    expect(applyTombstone({ kind: 'audit', id: uuid(1), record: a366, seenAt: ago(1) }, [], 180, now).apply).toBe(false);
    expect(applyTombstone({ kind: 'audit', id: uuid(1), record: a366 }, [], 180, now).apply).toBe(false);
    expect(isAuditExpired(ago(365), ago(365), now)).toBe(false);
  });
  it('contato e ajustes nunca são apagados por tombstone', () => {
    expect(applyTombstone({ kind: 'contact', id: 'A|1' }, [], 180, now).apply).toBe(false);
    expect(applyTombstone({ kind: 'condo-settings', id: 'condo-settings' }, [], 180, now).apply).toBe(false);
  });
});

describe('closureChanged', () => {
  it('detecta mudança nos campos de baixa (reiniciar closedSeenAt)', () => {
    const a = closed(1, 200);
    expect(closureChanged(a, { ...a })).toBe(false);
    expect(closureChanged(a, { ...a, events: [] })).toBe(false);
    expect(closureChanged(a, { ...a, deliveredAt: ago(300) })).toBe(true);
    expect(closureChanged(a, { ...a, status: 'devolvido' })).toBe(true);
    expect(closureChanged(a, { ...a, closedReason: 'y' })).toBe(true);
    expect(closureChanged(pkg(2), a)).toBe(true);
  });
});

describe('effectiveRetention', () => {
  it('aumento vale na hora', () => {
    expect(effectiveRetention(90, 180, undefined, now)).toEqual({ days: 180, reductionSeen: undefined, inGrace: false });
  });
  it('redução: carência de 7 dias contada do relógio local de quem recebe', () => {
    expect(effectiveRetention(180, 60, undefined, now)).toEqual({
      days: 180, reductionSeen: { at: now.toISOString(), value: 60 }, inGrace: true,
    });
    expect(effectiveRetention(180, 60, { at: ago(6.9), value: 60 }, now).days).toBe(180);
    expect(effectiveRetention(180, 60, { at: ago(7), value: 60 }, now)).toEqual({ days: 60, reductionSeen: undefined, inGrace: false });
    expect(effectiveRetention(180, 60, { at: ago(-3), value: 60 }, now).days).toBe(180); // relógio no futuro: recomeça
  });
  it('remoto menor que o valor visto reinicia a carência', () => {
    const r = effectiveRetention(180, 31, { at: ago(8), value: 100 }, now);
    expect(r.days).toBe(180);
    expect(r.reductionSeen).toEqual({ at: now.toISOString(), value: 31 });
  });
  it('piso de 30 dias', () => {
    expect(effectiveRetention(30, 1, { at: ago(100), value: 30 }, now).days).toBe(30);
  });
  it('bloqueio automático maior tem a mesma carência', () => {
    expect(effectiveAutoLock(5, 2, undefined, now)).toEqual({ minutes: 2, increaseSeen: undefined, inGrace: false });
    const first = effectiveAutoLock(5, 60, undefined, now);
    expect(first).toEqual({ minutes: 5, increaseSeen: { at: now.toISOString(), value: 60 }, inGrace: true });
    expect(effectiveAutoLock(5, 60, { at: ago(3), value: 60 }, now).minutes).toBe(5);
    expect(effectiveAutoLock(5, 60, { at: ago(8), value: 60 }, now).minutes).toBe(60);
    expect(effectiveAutoLock(5, 60, { at: ago(8), value: 30 }, now).minutes).toBe(5); // piorou: recomeça
  });
});

describe('rejectsFuture', () => {
  const plus = (min: number): string => new Date(now.getTime() + min * 60_000).toISOString();
  it('mais de 10 min à frente é recusado', () => {
    expect(rejectsFuture({ kind: 'contact', body: { updatedAt: plus(9) } }, now)).toBe(false);
    expect(rejectsFuture({ kind: 'contact', body: { updatedAt: plus(11) } }, now)).toBe(true);
    expect(rejectsFuture({ kind: 'condo-settings', body: { updatedAt: plus(25) } }, now)).toBe(true);
    expect(rejectsFuture({ kind: 'audit', body: { ...audit(0), at: plus(30) } }, now)).toBe(true);
    const p = pkg(1, { events: [{ at: plus(48), by: 'x', action: 'recebido' }] });
    expect(rejectsFuture({ kind: 'pkg', body: p }, now)).toBe(true);
    expect(rejectsFuture({ kind: 'pkg', body: pkg(2) }, now)).toBe(false);
  });
});

describe('reconcile', () => {
  it('só apaga o que expirou; o resto é reenviado; telefones, ajustes e assinatura órfã nunca saem', () => {
    const exp = closed(1, 300), fresh = closed(2, 5), pend = pkg(3);
    const items: LocalItem[] = [
      item(exp), item(fresh), item(pend),
      { kind: 'audit', id: uuid(10), record: audit(400), seenAt: ago(400) },
      { kind: 'audit', id: uuid(11), record: audit(10), seenAt: ago(10) },
      { kind: 'contact', id: 'A|1' }, { kind: 'condo-settings', id: 'condo-settings' },
      { kind: 'sig', id: uuid(800), seenAt: ago(5000) },
    ];
    const r = reconcile(items, new Set(), 180, now);
    expect(r.remove.sort()).toEqual([syncKey('pkg', uuid(1)), syncKey('audit', uuid(10))].sort());
    for (const k of [syncKey('pkg', uuid(2)), syncKey('pkg', uuid(3)), 'contact:A|1', 'condo-settings:condo-settings', syncKey('sig', uuid(800))]) {
      expect(r.resend).toContain(k);
    }
  });
  it('sig referenciada por encomenda expirada sai; data retroativa recém-vista não', () => {
    const s = uuid(801);
    const old = closed(1, 300, s);
    expect(reconcile([item(old), { kind: 'sig', id: s, seenAt: ago(300) }], new Set(), 180, now).remove).toContain(syncKey('sig', s));
    expect(reconcile([item(old), { kind: 'sig', id: s, seenAt: ago(2) }], new Set(), 180, now).remove).not.toContain(syncKey('sig', s));
    const back = closed(2, 3000);
    expect(reconcile([item(back, now.toISOString())], new Set(), 180, now)).toEqual({ remove: [], resend: [syncKey('pkg', uuid(2))] });
  });
  it('o que o servidor já tem não entra em nenhuma lista', () => {
    expect(reconcile([item(closed(1, 300))], new Set([syncKey('pkg', uuid(1))]), 180, now)).toEqual({ remove: [], resend: [] });
  });
});

describe('findPendingDuplicates', () => {
  it('agrupa pendentes com a mesma etiqueta e sugere cancelar a mais nova', () => {
    const a = pkg(1, { receivedAt: ago(2) }), b = pkg(2, { receivedAt: ago(1) });
    const c = pkg(3, { code: 'ZZZ999' });
    const d = closed(4, 1);
    const g = findPendingDuplicates([b, a, c, d]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ code: 'ABC123', suggestedCancelId: b.id });
    expect(g[0]!.packages.map((p) => p.id)).toEqual([a.id, b.id]);
    expect(findPendingDuplicates([a, d])).toEqual([]);
  });

  it('aptos diferentes: não sugere qual cancelar', () => {
    const a = pkg(1, { receivedAt: ago(2), unit: '101' }), b = pkg(2, { receivedAt: ago(1), unit: '102' });
    const [g] = findPendingDuplicates([a, b]);
    expect(g).toMatchObject({ sameUnit: false, suggestedCancelId: null });
    expect(findPendingDuplicates([pkg(1), pkg(2)])[0]).toMatchObject({ sameUnit: true });
  });
});
