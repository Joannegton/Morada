import { describe, expect, it } from 'vitest';
import { mergeImmutable, mergeSignature } from '../src/domain/merge';
import { checkedMergePackage } from '../src/domain/merge-checked';
import { parseEnvelope } from '../src/domain/sync-envelope';
import * as R from '../src/domain/sync-rules';
import { parseLabel } from '../src/domain/label';
import { cleanText } from '../src/domain/packages';
import { toBase64Url } from '../src/domain/base64url';
import type { PackageRecord } from '../src/domain/types';

/** Regressão da segunda reconferência de segurança (poc2). */
const now = new Date('2026-12-18T12:00:00.000Z');
const id = '11111111-1111-4111-8111-111111111111';
const dev = '22222222-2222-4222-8222-222222222222';
const S = '33333333-3333-4333-8333-333333333333';
const hx = (s: string): string => 'c'.repeat(52) + s.slice(-12);
const ago = (d: number): string => new Date(now.getTime() - d * 86_400_000).toISOString();
const legit: PackageRecord = {
  id, code: 'ABC123', carrier: 'correios', block: 'A', unit: '302', recipientName: 'Maria', status: 'aguardando',
  receivedAt: '2026-12-17T10:00:00.000Z', receivedBy: 'Joao', events: [{ at: '2026-12-17T10:00:00.000Z', by: 'Joao', action: 'recebido' }],
};
const wrap = (body: unknown) => JSON.stringify({ v: 1, kind: 'pkg', id, deviceId: dev, body });
const local: PackageRecord = {
  ...legit, status: 'entregue', deliveredAt: '2026-12-18T11:00:00.000Z', deliveredBy: 'J', pickedUpBy: 'Maria', signatureId: S,
  signatureHashes: { [S]: hx(S) },
  events: [...legit.events, { at: '2026-12-18T11:00:00.000Z', by: 'J', action: 'entregue', detail: 'Retirado por Maria' }],
};

describe('A: caminho de recusa reenvia o local', () => {
  it('remoto envenenado: mantém o local legítimo, suspeito e dirty', () => {
    const poison: PackageRecord = { ...legit, receivedBy: 'Joa0', events: [{ ...legit.events[0]!, by: 'Joa0' }] };
    const r = checkedMergePackage(local, poison);
    expect(r.suspicious).toBe(true);
    expect(r.dirty).toBe(true);
  });
});

describe('E: aparelho preso com o remoto envenenado (sem cópia confiável)', () => {
  it('resultado válido, sem ficar preso: a baixa legítima é unida', () => {
    const poison: PackageRecord = { ...legit, receivedBy: 'Joa0', events: [{ ...legit.events[0]!, by: 'Joa0' }] };
    const r = checkedMergePackage(poison, local);
    expect(r.suspicious).toBe(true);
    expect(r.value.status).toBe('entregue');
    expect(r.value.events.filter((e) => e.action === 'recebido')).toHaveLength(1);
  });
});

describe('retroativa coerente', () => {
  it('baixa retroativa só até receivedAt: parse aceita, mas nunca apaga (visto agora)', () => {
    const evil2: PackageRecord = {
      ...legit, status: 'cancelado', deliveredAt: legit.receivedAt, deliveredBy: 'x', closedReason: 'y',
      events: [...legit.events, { at: legit.receivedAt, by: 'x', action: 'cancelado', detail: 'y' }],
    };
    expect(parseEnvelope(wrap(evil2)).ok).toBe(true);
    const seen = now.toISOString();
    expect(R.applyTombstone({ kind: 'pkg', record: evil2, closedSeenAt: seen }, [], 180, now).apply).toBe(false);
  });
});

describe('C: assinatura injetada em encomenda expirada', () => {
  it('sig recém-vista não é apagada nem por tombstone nem pela limpeza', () => {
    const old: PackageRecord = {
      ...legit, id: '55555555-5555-4555-8555-555555555555', receivedAt: '2026-01-01T00:00:00.000Z', status: 'entregue',
      deliveredAt: '2026-01-02T00:00:00.000Z', deliveredBy: 'J', pickedUpBy: 'Z', signatureId: S, signatureHashes: { [S]: hx(S) },
      events: [{ at: '2026-01-01T00:00:00.000Z', by: 'Joao', action: 'recebido' }, { at: '2026-01-02T00:00:00.000Z', by: 'J', action: 'entregue', detail: 'x' }],
    };
    const pk = [{ record: old, closedSeenAt: old.deliveredAt }];
    expect(R.applyTombstone({ kind: 'sig', id: S, seenAt: now.toISOString() }, pk, 180, now)).toEqual({ apply: false, suspicious: true });
    expect(R.canPurgeSignatureLocally({ id: S, seenAt: now.toISOString() }, pk, 180, now)).toBe(false);
    expect(R.signaturesLeftOrphan(old, [], { [S]: now.toISOString() }, 180, now)).toEqual([]);
    expect(R.applyTombstone({ kind: 'sig', id: S, seenAt: ago(300) }, pk, 180, now).apply).toBe(true);
  });
});

describe('B: troca de assinatura (PNG 1x1)', () => {
  const png1 = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==').split('').map((c) => c.charCodeAt(0)));
  const wrapSig = (b: Uint8Array) => JSON.stringify({ v: 1, kind: 'sig', id: S, deviceId: dev, body: { png: toBase64Url(b) } });
  it('PNG 1x1 real é aceito no sync', () => {
    expect(parseEnvelope(wrapSig(png1)).ok).toBe(true);
  });
  it('assinatura divergente: vale a local, a incoming vai para a quarentena', () => {
    const real = { png: toBase64Url(png1), sha256: hx('real') };
    const fake = { png: toBase64Url(Uint8Array.from([...png1.slice(0, -1), 1])), sha256: hx('fake') };
    expect(mergeSignature(fake, real)).toEqual({ winner: fake, loser: real, divergent: true });
    expect(mergeSignature(real, fake).winner).toBe(real);
    expect(mergeImmutable({ at: 1 }, { at: 2 })).toMatchObject({ winner: { at: 1 }, divergent: true });
  });
});

describe('reparo: entrega sem assinatura', () => {
  const repaired = (detail: string | undefined, over: Partial<PackageRecord> = {}): PackageRecord => {
    const { signatureId, signatureHashes, ...rest } = local;
    void signatureId; void signatureHashes;
    return { ...rest, events: [...rest.events, { at: '2026-12-18T11:30:00.000Z', by: 'J', action: 'reparo', ...(detail ? { detail } : {}) }], ...over };
  };
  it('aceita só com o evento exato', () => {
    expect(parseEnvelope(wrap(repaired('assinatura perdida (reparo)'))).ok).toBe(true);
    expect(parseEnvelope(wrap(repaired('outra coisa'))).ok).toBe(false);
    expect(parseEnvelope(wrap(repaired(undefined))).ok).toBe(false);
    const { signatureId, signatureHashes, ...bare } = local;
    void signatureId; void signatureHashes;
    expect(parseEnvelope(wrap(bare)).ok).toBe(false);
    // sem assinatura, nenhum hash nem extra
    expect(parseEnvelope(wrap(repaired('assinatura perdida (reparo)', { extraSignatureIds: [S] }))).ok).toBe(false);
  });
});

describe('D: entrada local igual à de sync', () => {
  it('etiqueta no JSON do QR tem mínimo de 4 caracteres', () => {
    expect(parseLabel('{"id":"abc"}')).toBeNull();
    expect(parseLabel('{"id":"abcd"}')).toEqual({ code: 'abcd', carrier: 'mercado_livre' });
    expect(parseLabel('{"id":12345}')).toEqual({ code: '12345', carrier: 'mercado_livre' });
  });
  it('cleanText remove invisíveis (Cf) e controles', () => {
    expect(cleanText('Ma\u202Eair\u200Bx', 80)).toBe('Maairx');
    expect(cleanText('a\u0085b\u0001c', 80)).toBe('ab c');
    expect(cleanText('a\u0000b  c', 80)).toBe('a b c');
  });
});
