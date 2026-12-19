import { describe, expect, it } from 'vitest';
import { parseEnvelope, parseEnvelopeBytes, parseContactId } from '../src/domain/sync-envelope';
import { toBase64Url } from '../src/domain/base64url';

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-06-01T10:00:00.000Z';
const env = (o: Record<string, unknown>): string => JSON.stringify({ v: 1, deviceId: uuid(9), ...o });
const pkgBody = (over: Record<string, unknown> = {}) => ({
  id: uuid(1), code: 'ABC123', carrier: 'outra', block: 'A', unit: '302', recipientName: 'Maria', status: 'aguardando',
  receivedAt: at, receivedBy: 'Ana', events: [{ at, by: 'Ana', action: 'recebido' }], ...over,
});
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** PNG mínimo sintético: assinatura, IHDR (13 B), IEND. Os CRCs não são conferidos pelo domínio. */
const pngBytes = (w: number, h: number, withIend = true): Uint8Array =>
  Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...u32(13), 0x49, 0x48, 0x44, 0x52, ...u32(w), ...u32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0,
    ...(withIend ? [...u32(0), 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] : [1, 2, 3, 4]),
  ]);
const png = toBase64Url(pngBytes(600, 220));
const sigId = uuid(5);
const hx = (id: string): string => 'b'.repeat(52) + id.slice(-12);
const entregue = (over: Record<string, unknown> = {}) =>
  pkgBody({
    status: 'entregue', deliveredAt: '2026-06-01T11:00:00.000Z', deliveredBy: 'Ana', pickedUpBy: 'Zé', signatureId: sigId, signatureHashes: { [sigId]: hx(sigId) },
    events: [
      { at, by: 'Ana', action: 'recebido' },
      { at: '2026-06-01T11:00:00.000Z', by: 'Ana', action: 'entregue', detail: 'Retirado por Zé' },
    ],
    ...over,
  });

describe('parseEnvelope', () => {
  it('pkg válida', () => {
    const r = parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody() }));
    expect(r.ok && r.item.kind === 'pkg' && r.item.body.unit).toBe('302');
  });
  it('pkg: id deve ser UUID v4 e igual ao do corpo; campos extras e texto não normalizado são recusados', () => {
    expect(parseEnvelope(env({ kind: 'pkg', id: 'abc', body: pkgBody({ id: 'abc' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(2), body: pkgBody() })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ extra: 1 }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ unit: '0302' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ block: 'a' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ recipientName: ' Maria  ' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ code: 'a b' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ receivedAt: '2026-06-01' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ signatureId: 'x', status: 'devolvido', deliveredAt: at }) })).ok).toBe(false);
  });
  it('pkg: extraSignatureIds normalizado; igual à principal é recusado', () => {
    const r = parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: entregue({ extraSignatureIds: [uuid(7), uuid(6), uuid(7)], signatureHashes: { [sigId]: hx(sigId), [uuid(6)]: hx(uuid(6)), [uuid(7)]: hx(uuid(7)) } }) }));
    expect(r.ok && r.item.kind === 'pkg' && r.item.body.extraSignatureIds).toEqual([uuid(6), uuid(7)]);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: entregue({ extraSignatureIds: [sigId] }) })).ok).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => uuid(100 + i));
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: entregue({ extraSignatureIds: many, signatureHashes: Object.fromEntries([sigId, ...many].map((x) => [x, hx(x)])) }) })).ok).toBe(false);
  });
  it('pkg: coerência de datas e eventos (datas retroativas, baixa sem evento, recebimento divergente)', () => {
    const ok = (b: unknown) => parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: b })).ok;
    expect(ok(entregue())).toBe(true);
    expect(ok(entregue({ deliveredAt: '2026-05-01T00:00:00.000Z' }))).toBe(false); // antes do recebimento
    expect(ok(entregue({ deliveredBy: 'Outro' }))).toBe(false); // sem evento correspondente
    expect(ok(entregue({ events: [{ at, by: 'Ana', action: 'recebido' }] }))).toBe(false);
    expect(ok(pkgBody({ receivedAt: '2026-06-01T09:00:00.000Z' }))).toBe(false); // receivedAt != evento recebido
    expect(ok(pkgBody({ receivedAt: '2000-01-01T00:00:00.000Z', events: [{ at: '2000-01-01T00:00:00.000Z', by: 'Ana', action: 'recebido' }] }))).toBe(false);
    expect(ok(pkgBody({ events: [{ at, by: 'Ana', action: 'recebido' }, { at, by: 'Ana', action: 'recebido', detail: 'x' }] }))).toBe(false);
    expect(ok(pkgBody({ receivedAt: '-000001-01-01T00:00:00.000Z' }))).toBe(false);
    expect(ok(pkgBody({ receivedAt: '2026-06-01T10:00:00Z', events: [{ at: '2026-06-01T10:00:00Z', by: 'Ana', action: 'recebido' }] }))).toBe(false);
  });
  it('pkg: campos exatos por status', () => {
    const ok = (b: unknown) => parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: b })).ok;
    expect(ok(pkgBody({ closedReason: 'x' }))).toBe(false);
    expect(ok(pkgBody({ deliveredBy: 'Ana' }))).toBe(false);
    expect(ok(pkgBody({ extraSignatureIds: [uuid(7)] }))).toBe(false);
    const canc = { status: 'cancelado', deliveredAt: '2026-06-01T11:00:00.000Z', deliveredBy: 'Ana', closedReason: 'erro',
      events: [{ at, by: 'Ana', action: 'recebido' }, { at: '2026-06-01T11:00:00.000Z', by: 'Ana', action: 'cancelado', detail: 'erro' }] };
    expect(ok(pkgBody(canc))).toBe(true);
    expect(ok(pkgBody({ ...canc, signatureId: sigId }))).toBe(false);
    expect(ok(pkgBody({ ...canc, pickedUpBy: 'Z' }))).toBe(false);
    expect(ok(pkgBody({ ...canc, closedReason: undefined }))).toBe(false);
    expect(ok(entregue({ closedReason: 'x' }))).toBe(false);
    expect(ok(entregue({ signatureId: undefined }))).toBe(false);
    // hash da assinatura: obrigatório, hex de 64, sem chaves a mais
    expect(ok(entregue({ signatureHashes: undefined }))).toBe(false);
    expect(ok(entregue({ signatureHashes: { [sigId]: 'xyz' } }))).toBe(false);
    expect(ok(entregue({ signatureHashes: { [sigId]: hx(sigId), [uuid(9)]: hx(uuid(9)) } }))).toBe(false);
    expect(ok(entregue({ extraSignatureIds: [uuid(7)] }))).toBe(false); // extra sem hash
    expect(ok(pkgBody({ signatureHashes: { [sigId]: hx(sigId) } }))).toBe(false);
  });
  it('textos remotos sem invisíveis (bidi, largura zero)', () => {
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ recipientName: 'Ma\u202Eair\u200B' }) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ recipientName: 'Ma\u0085ria' }) })).ok).toBe(false);
  });
  it('código mínimo de 4 caracteres', () => {
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ code: 'ABC' }) })).ok).toBe(false);
  });
  it('limites: muitos eventos e corpo acima de 16 KiB', () => {
    const many = Array.from({ length: 101 }, () => ({ at, by: 'Ana', action: 'recebido' }));
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), body: pkgBody({ events: many }) })).ok).toBe(false);
    expect(parseEnvelope('x'.repeat(300_000)).ok).toBe(false);
  });
  it('contato: id BLOCO|APTO normalizado', () => {
    const ok = parseEnvelope(env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '302', entries: [{ phone: '11999990000' }], updatedAt: at } }));
    expect(ok.ok).toBe(true);
    for (const id of ['a|302', 'A|0302', 'A|', 'A302', 'A|3|2', uuid(1), 'A|30 2']) {
      expect(parseContactId(id)).toBeNull();
      expect(parseEnvelope(env({ kind: 'contact', id, body: { block: 'A', unit: '302', entries: [{ phone: '11999990000' }], updatedAt: at } })).ok).toBe(false);
    }
    expect(parseContactId('|302')).toEqual({ block: '', unit: '302' });
    // corpo diferente do id
    expect(parseEnvelope(env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '303', entries: [{ phone: '11999990000' }], updatedAt: at } })).ok).toBe(false);
    // telefone não normalizado
    expect(parseEnvelope(env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '302', entries: [{ phone: '(11) 99999-0000' }], updatedAt: at } })).ok).toBe(false);
  });
  it('contato removido: entries vazio + deleted no corpo (não é tombstone)', () => {
    const r = parseEnvelope(env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '302', entries: [], deleted: true, updatedAt: at } }));
    expect(r.ok && r.item.kind).toBe('contact');
    expect(parseEnvelope(env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '302', entries: [{ phone: '11999990000' }], deleted: true, updatedAt: at } })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'contact', id: 'A|302', deleted: true })).ok).toBe(false);
  });
  it('ajustes: id fixo, piso de 30 dias', () => {
    const body = { retentionDays: 90, autoLockMinutes: 5, unitList: ['A|1', 'A|2'], updatedAt: at };
    const r = parseEnvelope(env({ kind: 'condo-settings', id: 'condo-settings', body }));
    expect(r.ok && r.item.kind === 'condo-settings' && r.item.body).toMatchObject({ unitList: ['A|1', 'A|2'], deviceId: uuid(9) });
    for (const unitList of [['A|2', 'A|1'], ['a|1'], ['A|01'], ['A|1', 'A|1'], []]) {
      expect(parseEnvelope(env({ kind: 'condo-settings', id: 'condo-settings', body: { ...body, unitList } })).ok).toBe(false);
    }
    expect(parseEnvelope(env({ kind: 'condo-settings', id: 'outro', body })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'condo-settings', id: 'condo-settings', body: { ...body, retentionDays: 29 } })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'condo-settings', id: 'condo-settings', deleted: true })).ok).toBe(false);
  });
  it('audit e assinatura', () => {
    const a = { type: 'device-added', at, by: 'Ana', deviceLabel: 'Tablet' };
    expect(parseEnvelope(env({ kind: 'audit', id: uuid(3), body: a })).ok).toBe(true);
    expect(parseEnvelope(env({ kind: 'audit', id: uuid(3), body: { ...a, type: 'Bad Type' } })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'sig', id: uuid(4), body: { png } })).ok).toBe(true);
    expect(parseEnvelope(env({ kind: 'sig', id: uuid(4), body: { png: toBase64Url(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])) } })).ok).toBe(false);
    const sig = (b: Uint8Array) => parseEnvelope(env({ kind: 'sig', id: uuid(4), body: { png: toBase64Url(b) } })).ok;
    expect(sig(pngBytes(1200, 600))).toBe(true);
    expect(sig(pngBytes(1201, 600))).toBe(false);
    expect(sig(pngBytes(600, 601))).toBe(false);
    expect(sig(pngBytes(0, 10))).toBe(false);
    expect(sig(pngBytes(600, 220, false))).toBe(false); // sem IEND
    const badIhdr = pngBytes(600, 220);
    badIhdr[15] = 0x58; // tipo do primeiro bloco deixa de ser IHDR
    expect(sig(badIhdr)).toBe(false);
    expect(parseEnvelope(env({ kind: 'sig', id: 'x', body: { png } })).ok).toBe(false);
  });
  it('tombstone: sem corpo, só pkg/sig/audit, 256 B', () => {
    const r = parseEnvelope(env({ kind: 'pkg', id: uuid(1), deleted: true }));
    expect(r.ok && r.item).toMatchObject({ kind: 'tombstone', tombstoneOf: 'pkg' });
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), deleted: true, body: {} })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), deleted: false })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'contact', id: 'A|1', deleted: true })).ok).toBe(false);
  });
  it('estrutura: versão, kind, deviceId, JSON inválido, campos extras', () => {
    expect(parseEnvelope('{').ok).toBe(false);
    expect(parseEnvelope('[]').ok).toBe(false);
    expect(parseEnvelope(JSON.stringify({ v: 2, kind: 'pkg', id: uuid(1), deviceId: uuid(9) })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'x', id: uuid(1) })).ok).toBe(false);
    expect(parseEnvelope(JSON.stringify({ v: 1, kind: 'pkg', id: uuid(1), deleted: true, deviceId: 'nope' })).ok).toBe(false);
    expect(parseEnvelope(env({ kind: 'pkg', id: uuid(1), deleted: true, extra: 1 })).ok).toBe(false);
  });
  it('enquadramento em bytes: tombstone sse 256 B, vivo só nas faixas', () => {
    const frame = (text: string, padTo: number): Uint8Array => {
      const json = new TextEncoder().encode(text);
      const b = new Uint8Array(padTo);
      new DataView(b.buffer).setUint32(0, json.length, false);
      b.set(json, 4);
      return b;
    };
    const tomb = env({ kind: 'pkg', id: uuid(1), deleted: true });
    const live = env({ kind: 'pkg', id: uuid(1), body: pkgBody() });
    expect(parseEnvelopeBytes(frame(tomb, 256)).ok).toBe(true);
    expect(parseEnvelopeBytes(frame(tomb, 512)).ok).toBe(false); // tombstone fora de 256
    expect(parseEnvelopeBytes(frame(live, 512)).ok).toBe(true);
    const smallLive = env({ kind: 'contact', id: 'A|302', body: { block: 'A', unit: '302', entries: [], deleted: true, updatedAt: at } });
    expect(parseEnvelopeBytes(frame(smallLive, 512)).ok).toBe(true);
    expect(parseEnvelopeBytes(frame(smallLive, 256)).ok).toBe(false); // vivo com tamanho de tombstone
    expect(parseEnvelopeBytes(frame(live, 700)).ok).toBe(false); // fora das faixas
    expect(parseEnvelopeBytes(frame(live, 1024)).ok).toBe(false); // forma canônica: menor faixa
    expect(parseEnvelopeBytes(frame(live, 16384 * 2)).ok).toBe(false); // não-assinatura acima de 16 KiB
    const padded = frame(tomb, 256);
    padded[255] = 1;
    expect(parseEnvelopeBytes(padded).ok).toBe(false);
    const wrongLen = frame(tomb, 256);
    new DataView(wrongLen.buffer).setUint32(0, 9999, false);
    expect(parseEnvelopeBytes(wrongLen).ok).toBe(false);
    expect(parseEnvelopeBytes(new Uint8Array(0)).ok).toBe(false);
  });
});
