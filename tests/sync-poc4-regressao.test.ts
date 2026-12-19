import { describe, expect, it } from 'vitest';
import { mergeSignature } from '../src/domain/merge';
import { checkedMergePackage } from '../src/domain/merge-checked';
import type { PackageRecord } from '../src/domain/types';

/** Regressão da quarta conferência de segurança (poc4). */
const id = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const H = '8'.repeat(64);
const H2 = '0'.repeat(63) + '1';
const base: PackageRecord = {
  id, code: 'ABC123', carrier: 'correios', block: 'A', unit: '302', recipientName: 'Maria', status: 'aguardando',
  receivedAt: '2026-12-17T10:00:00.000Z', receivedBy: 'Joao', events: [{ at: '2026-12-17T10:00:00.000Z', by: 'Joao', action: 'recebido' }],
};
const legit: PackageRecord = {
  ...base, status: 'entregue', deliveredAt: '2026-12-18T11:00:00.000Z', deliveredBy: 'J', pickedUpBy: 'Maria', signatureId: S, signatureHashes: { [S]: H },
  events: [...base.events, { at: '2026-12-18T11:00:00.000Z', by: 'J', action: 'entregue', detail: 'Retirado por Maria' }],
};

describe('poc4', () => {
  it('hash local mantido; suspeito e dirty', () => {
    const m = checkedMergePackage(legit, { ...legit, signatureHashes: { [S]: H2 } });
    expect(m.value.signatureHashes?.[S]).toBe(H);
    expect(m).toMatchObject({ suspicious: true, dirty: true });
  });
  it('mergeSignature: com cópia local, a local vale sempre (hash conferindo ou não)', () => {
    expect(mergeSignature({ png: 'L', sha256: H }, { png: 'F', sha256: H2 }).winner.png).toBe('L');
    expect(mergeSignature({ png: 'L', sha256: H2 }, { png: 'F', sha256: H }).winner.png).toBe('L');
  });
  it('local antigo sem hash: NÃO adota o hash do remoto; suspeito; fica sem hash', () => {
    const { signatureHashes, ...legacy } = legit;
    void signatureHashes;
    const m = checkedMergePackage(legacy, { ...legit, signatureHashes: { [S]: H2 } });
    expect(m.value.signatureHashes).toBeUndefined();
    expect(m.suspicious).toBe(true);
    expect(m.dirty).toBe(true); // regra de recusa: local difere do remoto
    expect(m.value.signatureId).toBe(S);
  });
});
