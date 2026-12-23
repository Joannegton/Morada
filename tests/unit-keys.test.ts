import { createHmac, hkdfSync, createCipheriv } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  BOX_MESSAGE_BYTES,
  CARD_BLOB_BYTES,
  checkedKsPub,
  CTX_BYTES,
  DELIVERY_MESSAGE_BYTES,
  deriveInviteKeys,
  deriveUnitKeys,
  encodeBoxMessage,
  encodeDeliveryMessage,
  encodeEnvelopeCtx,
  ENVELOPE_BLOB_BYTES,
  generateMemberKey,
  generateSigningKey,
  inviteConfirmationCode,
  memberPkh,
  newUnitKey,
  openBoxUnverified,
  openCard,
  openFirstEnvelope,
  openMemberKey,
  openNextEnvelope,
  openSignedBox,
  openSigningKey,
  sealCard,
  sealFirstEnvelope,
  sealNextEnvelope,
  sealSignedBox,
  unitKeyFromText,
  unitKeyToText,
  unitPid,
  type CheckedSigningKey,
  type EnvelopeIds,
} from '../src/crypto/unit-keys';
import { u32be } from '../src/crypto/bytes';
import { sha256, toHex } from '../src/crypto/keys';
import { deriveUseKeys, type Bytes } from '../src/crypto/vault';
import { toBase64Url } from '../src/domain/base64url';
import { SigningKeyMismatchError, UnitBoxTooLargeError, UnitDeliveryRefusedError, UnitFormatError } from '../src/errors';
import { cardIsCurrent } from '../src/domain/unit-merge';
import { boxTierFor, padFrame, unpadFrame, type UnitBox, type UnitCard } from '../src/domain/unit-wire';

const seq = (n: number, from = 0): Bytes => Uint8Array.from({ length: n }, (_, i) => (i + from) & 255);
const CONDO = '1111111a-2222-4333-8444-55555555555b';
const OTHER_CONDO = '1111111a-2222-4333-8444-55555555555c';
const MEMBER = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const OTHER_MEMBER = '99999999-aaaa-4bbb-8ccc-dddddddddddc';
const DEVICE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TAG = seq(16, 100);
const KEY_ID = seq(16, 50);
const NOW_MIN = Math.floor(Date.now() / 60_000);
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

async function kwOf(seed: number): Promise<CryptoKey> {
  const m = await crypto.subtle.importKey('raw', seq(32, seed), 'HKDF', false, ['deriveKey', 'deriveBits']);
  return (await deriveUseKeys(m)).unit;
}

function highS(sig: Bytes): Bytes {
  const s = BigInt('0x' + toHex(sig.slice(32)));
  const out = Uint8Array.from(sig);
  out.set(Uint8Array.from((P256_N - s).toString(16).padStart(64, '0').match(/../g)!.map((x) => parseInt(x, 16))), 32);
  return out;
}

const card = (over: Partial<UnitCard> = {}): UnitCard => ({
  v: 1,
  label: 'A|101',
  tag: toHex(TAG),
  gen: 1,
  ku: unitKeyToText(seq(32)),
  names: true,
  members: [],
  revoked: [],
  ...over,
});

const box = (over: Partial<UnitBox> = {}): UnitBox => ({
  v: 1,
  label: 'A|101',
  gen: 1,
  asOf: NOW_MIN,
  retentionDays: 60,
  names: true,
  items: [{ p: toBase64Url(seq(16)), st: 'aguardando', rcv: NOW_MIN - 5, car: 'correios', end: 'WXYZ', nome: 'Ana S.' }],
  gone: [],
  ...over,
});

describe('Kw em deriveUseKeys', () => {
  it('sai AES-GCM, não extraível, e muda com M', async () => {
    const a = await kwOf(1);
    expect(a.extractable).toBe(false);
    expect(a.algorithm.name).toBe('AES-GCM');
    const c = await sealCard(a, CONDO, KEY_ID, card());
    expect(await openCard(await kwOf(2), CONDO, KEY_ID, TAG, c)).toBeNull();
  });
});

describe('N7: codificação fixa (vetores)', () => {
  const ids: EnvelopeIds = { condoId: '00010203-0405-4607-8809-0a0b0c0d0e0f', tag: seq(16, 16), memberId: '20212223-2425-4627-a829-2a2b2c2d2e2f', gen: 0x01020304 };
  const eph = seq(65, 0x40);
  const mpub = seq(65, 0x80);

  it('ctx tem 193 B, na ordem fixa', () => {
    const ctx = encodeEnvelopeCtx('first', ids, eph, mpub);
    expect(CTX_BYTES).toBe(193);
    expect(ctx.length).toBe(193);
    expect(toHex(ctx.slice(0, 11))).toBe('756e69742d656e313a7631'); // "unit-en1:v1"
    expect(toHex(encodeEnvelopeCtx('next', ids, eph, mpub).slice(0, 11))).toBe('756e69742d656e4e3a7631'); // "unit-enN:v1"
    expect(toHex(ctx.slice(11, 27))).toBe('000102030405460788090a0b0c0d0e0f');
    expect(toHex(ctx.slice(27, 43))).toBe(toHex(ids.tag));
    expect(toHex(ctx.slice(43, 59))).toBe('2021222324254627a8292a2b2c2d2e2f');
    expect(toHex(ctx.slice(59, 63))).toBe('01020304');
    expect(toHex(ctx.slice(63, 128))).toBe(toHex(eph));
    expect(toHex(ctx.slice(128, 193))).toBe(toHex(mpub));
  });

  it('SHA-256 dos vetores fixos', async () => {
    const ctxFirst = encodeEnvelopeCtx('first', ids, eph, mpub);
    expect(toHex(await sha256(ctxFirst))).toBe('aa6e4c33450f448a5cf94eb93067e35cbd3ea599af7550fb3d0649b9966b204c');
    expect(toHex(await sha256(await encodeDeliveryMessage(ctxFirst, seq(ENVELOPE_BLOB_BYTES, 3))))).toBe('d19ab815218917bf1c1ea77997b56c6d68b582fcee17bb3fc34b583b86b74267');
    const ctx = encodeEnvelopeCtx('next', ids, eph, mpub);
    expect(toHex(await sha256(ctx))).toBe('901b9487bb4fd10f118611a0fc62027893c9e9735329c564a9be077b6f8be327');
    const blob = seq(100);
    const boxMsg = await encodeBoxMessage({ condoId: ids.condoId, tag: ids.tag }, 7, blob);
    expect(boxMsg.length).toBe(BOX_MESSAGE_BYTES);
    expect(BOX_MESSAGE_BYTES).toBe(79);
    expect(toHex(boxMsg.slice(0, 11))).toBe('756e69742d626f783a7631'); // "unit-box:v1"
    expect(toHex(boxMsg.slice(43, 47))).toBe('00000007');
    expect(toHex(boxMsg.slice(47))).toBe(toHex(await sha256(blob)));
    expect(toHex(await sha256(boxMsg))).toBe('bc098aee55fc39276003a02d5029a1d047ba463b7abab97f112e85b14ff1799b');
    const env = seq(ENVELOPE_BLOB_BYTES, 3);
    const del = await encodeDeliveryMessage(ctx, env);
    expect(del.length).toBe(DELIVERY_MESSAGE_BYTES);
    expect(DELIVERY_MESSAGE_BYTES).toBe(225);
    expect(toHex(del.slice(0, 193))).toBe(toHex(ctx));
    expect(toHex(await sha256(del))).toBe('e25e554497bbe28a101aa96a3652d843d60b86e1623e5d27914347cae409f3a2');
  });

  it('campo com tamanho errado lança', () => {
    expect(() => encodeEnvelopeCtx('first', ids, seq(64), mpub)).toThrow();
    expect(() => encodeEnvelopeCtx('first', { ...ids, tag: seq(15) }, eph, mpub)).toThrow();
    expect(() => encodeEnvelopeCtx('first', { ...ids, gen: -1 }, eph, mpub)).toThrow();
    expect(() => encodeEnvelopeCtx('first', { ...ids, gen: 2 ** 32 }, eph, mpub)).toThrow();
    expect(() => encodeEnvelopeCtx('first', { ...ids, condoId: ids.condoId.toUpperCase() }, eph, mpub)).toThrow(UnitFormatError);
  });

  it('u32be recusa 2^32 e -1', () => {
    expect(toHex(u32be(0xffffffff))).toBe('ffffffff');
    expect(() => u32be(2 ** 32)).toThrow();
    expect(() => u32be(-1)).toThrow();
    expect(() => u32be(1.5)).toThrow();
  });
});

describe('K_u', () => {
  it('é sorteada e as chaves de uso saem não extraíveis', async () => {
    const a = newUnitKey();
    const b = newUnitKey();
    expect(toHex(a)).not.toBe(toHex(b));
    expect(unitKeyFromText(unitKeyToText(a))).toEqual(a);
    expect(unitKeyFromText('curto')).toBeNull();
    const d = await deriveUnitKeys(a);
    expect(d.box.extractable).toBe(false);
    expect(d.pid.extractable).toBe(false);
    const p1 = await unitPid(d.pid, 'id-1');
    expect(p1).toHaveLength(22);
    expect(p1).toBe(await unitPid(d.pid, 'id-1'));
    expect(p1).not.toBe(await unitPid((await deriveUnitKeys(b)).pid, 'id-1'));
  });
});

describe('cartão', () => {
  it('abre; tem 16412 B sempre; não abre com tag, condomínio, keyId ou Kw trocados', async () => {
    const kw = await kwOf(1);
    const small = await sealCard(kw, CONDO, KEY_ID, card());
    const big = await sealCard(
      kw,
      CONDO,
      KEY_ID,
      card({ members: [{ id: MEMBER, pkh: toHex(seq(16)), since: NOW_MIN, by: DEVICE }], revoked: [{ pkh: toHex(seq(16, 9)), on: NOW_MIN }] }),
    );
    expect(small.length).toBe(CARD_BLOB_BYTES);
    expect(big.length).toBe(CARD_BLOB_BYTES);
    expect(await openCard(kw, CONDO, KEY_ID, TAG, small)).toEqual(card());
    expect(await openCard(kw, CONDO, KEY_ID, seq(16), small)).toBeNull();
    expect(await openCard(kw, OTHER_CONDO, KEY_ID, TAG, small)).toBeNull();
    expect(await openCard(kw, CONDO, seq(16), TAG, small)).toBeNull();
    expect(await openCard(await kwOf(2), CONDO, KEY_ID, TAG, small)).toBeNull();
    const bad = Uint8Array.from(small);
    bad[40] = bad[40]! ^ 1;
    expect(await openCard(kw, CONDO, KEY_ID, TAG, bad)).toBeNull();
    expect(await openCard(kw, CONDO, KEY_ID, TAG, small.slice(1))).toBeNull();
  });

  it('pior caso exato: 400 revogados, 16 membros, rótulo máximo e gen máxima cabem; round-trip', async () => {
    const kw = await kwOf(1);
    const mk = (i: number) => toHex(Uint8Array.from({ length: 16 }, (_, j) => (j < 2 ? (i >> (8 * j)) & 255 : j)));
    const revoked = Array.from({ length: 400 }, (_, i) => ({ pkh: mk(i), on: 0xffffffff - i }));
    const members = Array.from({ length: 16 }, (_, i) => ({ id: `99999999-aaaa-4bbb-8ccc-ddddddddd${String(i).padStart(3, '0')}`, pkh: mk(1000 + i), since: 0xffffffff, by: DEVICE }));
    const c = card({ label: 'ABCDEFGHIJ|ABCDEFGHIJ', gen: 0xffffffff, revoked, members });
    const blob = await sealCard(kw, CONDO, KEY_ID, c);
    expect(blob.length).toBe(16412);
    expect(await openCard(kw, CONDO, KEY_ID, TAG, blob)).toEqual(c);
  });

  it('mais de 16 membros, gen 0 ou condoId em maiúsculas: UnitFormatError, não Error genérico', async () => {
    const kw = await kwOf(1);
    const member = (i: number) => ({ id: `99999999-aaaa-4bbb-8ccc-ddddddddd${String(i).padStart(3, '0')}`, pkh: toHex(seq(16, i)), since: NOW_MIN, by: DEVICE });
    await expect(sealCard(kw, CONDO, KEY_ID, card({ members: Array.from({ length: 17 }, (_, i) => member(i)) }))).rejects.toBeInstanceOf(UnitFormatError);
    await expect(sealCard(kw, CONDO, KEY_ID, card({ gen: 0 }))).rejects.toBeInstanceOf(UnitFormatError);
    await expect(sealCard(kw, CONDO.toUpperCase(), KEY_ID, card())).rejects.toBeInstanceOf(UnitFormatError);
    const ok = await sealCard(kw, CONDO, KEY_ID, card());
    expect(await openCard(kw, CONDO.toUpperCase(), KEY_ID, TAG, ok)).toBeNull();
  });

  it('bordas do enchimento: 16380 B cabem, 16381 não; blob com ±1 byte não abre', async () => {
    expect(padFrame(new Uint8Array(16380), 16384)).not.toBeNull();
    expect(padFrame(new Uint8Array(16381), 16384)).toBeNull();
    const kw = await kwOf(1);
    const blob = await sealCard(kw, CONDO, KEY_ID, card());
    expect(await openCard(kw, CONDO, KEY_ID, TAG, blob.slice(0, -1))).toBeNull();
    expect(await openCard(kw, CONDO, KEY_ID, TAG, Uint8Array.from([...blob, 0]))).toBeNull();
  });

  it('unpadFrame: len 0xFFFFFFFF e frame de 3 B', () => {
    expect(unpadFrame(Uint8Array.from([255, 255, 255, 255, 0, 0, 0, 0]))).toBeNull();
    expect(unpadFrame(Uint8Array.from([0, 0, 1]))).toBeNull();
    expect(unpadFrame(new Uint8Array(0))).toBeNull();
  });

  it('rejeita card com campo extra (parse estrito)', async () => {
    await expect(sealCard(await kwOf(1), CONDO, KEY_ID, { ...card(), x: 1 } as UnitCard)).rejects.toThrow();
  });

  it('cartão antigo depois de revogação é reconhecido como desatualizado (A1)', () => {
    const pkh = toHex(seq(16, 1));
    const old = card({ gen: 1, members: [{ id: MEMBER, pkh, since: NOW_MIN, by: DEVICE }] });
    const unitGen = { gen: 2, revoked: [{ pkh, on: NOW_MIN }], prunedBefore: 0, names: { on: true, n: 0 } };
    expect(cardIsCurrent(old, unitGen)).toBe(false);
    expect(cardIsCurrent({ gen: 2, revoked: [] }, unitGen)).toBe(false);
    expect(cardIsCurrent({ gen: 2, revoked: [{ pkh, on: NOW_MIN }] }, unitGen)).toBe(true);
    expect(cardIsCurrent(old, null)).toBe(true);
  });
});

describe('Ks (assinatura do condomínio)', () => {
  it('gera, embrulha com Kw e reabre; privada não extraível', async () => {
    const kw = await kwOf(1);
    const g = await generateSigningKey(kw, CONDO, KEY_ID);
    expect(g.privateKey.extractable).toBe(false);
    expect(g.ksPub.length).toBe(65);
    const o = await openSigningKey(kw, CONDO, KEY_ID, g.sign);
    expect(o!.ksPub).toEqual(g.ksPub);
    expect(o!.privateKey.extractable).toBe(false);
    expect(await openSigningKey(kw, OTHER_CONDO, KEY_ID, g.sign)).toBeNull();
    expect(await openSigningKey(kw, CONDO, seq(16), g.sign)).toBeNull();
    expect(await openSigningKey(await kwOf(2), CONDO, KEY_ID, g.sign)).toBeNull();
  });

  it('sign com tamanho errado não abre', async () => {
    const kw = await kwOf(1);
    const g = await generateSigningKey(kw, CONDO, KEY_ID);
    expect(await openSigningKey(kw, CONDO, KEY_ID, g.sign.slice(0, -1))).toBeNull();
    expect(await openSigningKey(kw, CONDO, KEY_ID, Uint8Array.from([...g.sign, 0]))).toBeNull();
    expect(await openSigningKey(kw, CONDO, KEY_ID, new Uint8Array(513))).toBeNull();
    expect(await openSigningKey(kw, CONDO, KEY_ID, new Uint8Array(0))).toBeNull();
    expect(g.sign.length).toBeLessThanOrEqual(512);
  });

  it('N1: servidor trocando unit_sign_pub, sign de outra chave ou AAD trocada falham com o alerta', async () => {
    const kw = await kwOf(1);
    const a = await generateSigningKey(kw, CONDO, KEY_ID);
    const b = await generateSigningKey(kw, CONDO, KEY_ID);
    const ok = await checkedKsPub(kw, CONDO, KEY_ID, a.sign, a.ksPub);
    expect(ok.ksPub).toEqual(a.ksPub);
    await expect(checkedKsPub(kw, CONDO, KEY_ID, a.sign, b.ksPub)).rejects.toBeInstanceOf(SigningKeyMismatchError);
    await expect(checkedKsPub(kw, CONDO, KEY_ID, b.sign, a.ksPub)).rejects.toBeInstanceOf(SigningKeyMismatchError);
    await expect(checkedKsPub(kw, OTHER_CONDO, KEY_ID, a.sign, a.ksPub)).rejects.toThrow(/adulterada/);
    await expect(checkedKsPub(kw, CONDO, seq(16), a.sign, a.ksPub)).rejects.toBeInstanceOf(SigningKeyMismatchError);
    await expect(checkedKsPub(kw, CONDO, KEY_ID, a.sign, a.ksPub.slice(1))).rejects.toBeInstanceOf(SigningKeyMismatchError);
  });

  it('N1: privada de uma chave com a pública de outra dentro do blob falha no desafio', async () => {
    const kw = await kwOf(1);
    const a = await generateSigningKey(kw, CONDO, KEY_ID);
    const b = await generateSigningKey(kw, CONDO, KEY_ID);
    const aad = new TextEncoder().encode(`unit-sign:v1:${CONDO}:${toHex(KEY_ID)}`);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: a.sign.slice(0, 12), additionalData: aad }, kw, a.sign.slice(12)));
    plain.set(b.ksPub, 0);
    const iv = seq(12, 200);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, kw, plain));
    const forged = new Uint8Array(12 + ct.length);
    forged.set(iv);
    forged.set(ct, 12);
    await expect(checkedKsPub(kw, CONDO, KEY_ID, forged, b.ksPub)).rejects.toBeInstanceOf(SigningKeyMismatchError);
  });
});

describe('caixa', () => {
  const ids = { condoId: CONDO, tag: TAG };

  async function setup() {
    const ks = await generateSigningKey(await kwOf(1), CONDO, KEY_ID);
    const { box: boxKey } = await deriveUnitKeys(seq(32, 7));
    return { ks, boxKey };
  }

  it('cifra por faixa, assina e abre do lado do morador', async () => {
    const { ks, boxKey } = await setup();
    const small = await sealSignedBox(boxKey, ks.privateKey, ids, box());
    expect(small.blob.length).toBe(2076);
    expect(small.sig.length).toBe(64);
    const items = Array.from({ length: 40 }, (_, i) => ({ p: toBase64Url(seq(16, i)), st: 'entregue' as const, rcv: NOW_MIN - 100 - i, cls: NOW_MIN - i, car: 'outra' as const, end: 'ABCD', nome: 'Maximiliano B.' }));
    const mid = await sealSignedBox(boxKey, ks.privateKey, ids, box({ items }));
    expect([4124, 8220]).toContain(mid.blob.length);
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|101', small.blob, small.sig, NOW_MIN)).toEqual(box());
    expect((await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|101', mid.blob, mid.sig, NOW_MIN))!.items).toHaveLength(40);
  });

  it('acima de 16 KiB lança', async () => {
    const { ks, boxKey } = await setup();
    const items = Array.from({ length: 200 }, (_, i) => ({ p: toBase64Url(seq(16, i)), st: 'aguardando' as const, rcv: NOW_MIN - i, car: 'outra' as const, end: 'ABCD', nome: 'Maximiliano B.' }));
    await expect(sealSignedBox(boxKey, ks.privateKey, ids, box({ items }))).rejects.toBeInstanceOf(UnitBoxTooLargeError);
  });

  it('recusa caixa de outra tag, outra gen, outro condomínio, assinada por outra Ks, ou adulterada', async () => {
    const { ks, boxKey } = await setup();
    const s = await sealSignedBox(boxKey, ks.privateKey, ids, box());
    const other = await generateSigningKey(await kwOf(1), CONDO, KEY_ID);
    expect(await openSignedBox(boxKey, ks.ksPub, { condoId: CONDO, tag: seq(16) }, 1, 'A|101', s.blob, s.sig, NOW_MIN)).toBeNull();
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 2, 'A|101', s.blob, s.sig, NOW_MIN)).toBeNull();
    expect(await openSignedBox(boxKey, ks.ksPub, { condoId: OTHER_CONDO, tag: TAG }, 1, 'A|101', s.blob, s.sig, NOW_MIN)).toBeNull();
    expect(await openSignedBox(boxKey, other.ksPub, ids, 1, 'A|101', s.blob, s.sig, NOW_MIN)).toBeNull();
    const bad = Uint8Array.from(s.blob);
    bad[30] = bad[30]! ^ 1;
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|101', bad, s.sig, NOW_MIN)).toBeNull();
    // mesmo sem a assinatura, a AAD já impede abrir com outra tag ou gen
    expect(await openBoxUnverified(boxKey, { condoId: CONDO, tag: seq(16) }, 1, s.blob, NOW_MIN)).toBeNull();
    expect(await openBoxUnverified(boxKey, ids, 2, s.blob, NOW_MIN)).toBeNull();
    // K_u de outro apto
    expect(await openBoxUnverified((await deriveUnitKeys(seq(32, 8))).box, ids, 1, s.blob, NOW_MIN)).toBeNull();
  });

  it('assinatura high-s da caixa é recusada', async () => {
    const { ks, boxKey } = await setup();
    const s = await sealSignedBox(boxKey, ks.privateKey, ids, box());
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|101', s.blob, highS(s.sig), NOW_MIN)).toBeNull();
  });

  it('caixa com campo proibido, data futura ou gen interna errada é descartada', async () => {
    const { ks, boxKey } = await setup();
    const g3 = await sealSignedBox(boxKey, ks.privateKey, ids, box({ gen: 3 }));
    expect(await openBoxUnverified(boxKey, ids, 3, g3.blob, NOW_MIN)).not.toBeNull();
    const extra = await sealSignedBox(boxKey, ks.privateKey, ids, { ...box(), pickedUpBy: 'x' } as unknown as UnitBox);
    expect(await openBoxUnverified(boxKey, ids, 1, extra.blob, NOW_MIN)).toBeNull();
    const future = await sealSignedBox(boxKey, ks.privateKey, ids, box({ asOf: NOW_MIN + 25 * 60 }));
    expect(await openBoxUnverified(boxKey, ids, 1, future.blob, NOW_MIN)).toBeNull();
    // gen de dentro diferente da que foi usada na AAD
    const lying = await sealSignedBox(boxKey, ks.privateKey, ids, box({ gen: 9 }));
    expect(await openBoxUnverified(boxKey, ids, 1, lying.blob, NOW_MIN)).toBeNull();
  });
});

describe('convite', () => {
  it('derivações separadas por domínio e código muda com a pubKey', async () => {
    const k = await deriveInviteKeys(seq(32, 3));
    expect(k.auth.length).toBe(32);
    expect(toHex(k.auth)).not.toBe(toHex(k.bind));
    expect(k.confirm.extractable).toBe(false);
    const inviteId = '12121212-3434-4565-8787-989898989898';
    const tokenHash = seq(32, 9);
    const pubA = seq(65, 1);
    const c1 = await inviteConfirmationCode(k.confirm, inviteId, tokenHash, MEMBER, pubA);
    expect(c1).toMatch(/^\d{6}$/);
    expect(await inviteConfirmationCode(k.confirm, inviteId, tokenHash, MEMBER, pubA)).toBe(c1);
    // valores fixos: o resultado é determinístico, e 1 em 1 milhão de colisão por caso
    const others = await Promise.all([
      inviteConfirmationCode(k.confirm, inviteId, tokenHash, MEMBER, seq(65, 2)),
      inviteConfirmationCode(k.confirm, inviteId, seq(32, 10), MEMBER, pubA),
      inviteConfirmationCode(k.confirm, inviteId, tokenHash, OTHER_MEMBER, pubA),
      inviteConfirmationCode(k.confirm, '12121212-3434-4565-8787-989898989899', tokenHash, MEMBER, pubA),
      inviteConfirmationCode((await deriveInviteKeys(seq(32, 4))).confirm, inviteId, tokenHash, MEMBER, pubA),
    ]);
    for (const c of others) expect(c).not.toBe(c1);
  });
});

describe('chave ECDH do membro (B3)', () => {
  it('privada não extraível, pkcs8 zerado e reabertura', async () => {
    const wrap = await kwOf(5);
    const spy = vi.spyOn(crypto.subtle, 'exportKey');
    const m = await generateMemberKey(wrap, 'member-key:v1');
    const calls = spy.mock.calls.map((c, i) => ({ c, r: spy.mock.results[i]! })).filter((x) => x.c[0] === 'pkcs8');
    expect(calls).toHaveLength(1);
    const buf = await (calls[0]!.r.value as Promise<ArrayBuffer>);
    spy.mockRestore();
    expect(buf.byteLength).toBeGreaterThan(60);
    expect(new Uint8Array(buf).every((b) => b === 0)).toBe(true);
    expect(m.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', m.privateKey)).rejects.toThrow();
    expect(m.publicKey.length).toBe(65);
    const again = await openMemberKey(wrap, 'member-key:v1', m.wrapped);
    expect(again!.extractable).toBe(false);
    expect(await openMemberKey(wrap, 'outro', m.wrapped)).toBeNull();
    expect(await memberPkh(m.publicKey)).toHaveLength(32);
  });
});

describe('envelope', () => {
  async function world() {
    const kw = await kwOf(1);
    const ks = await generateSigningKey(kw, CONDO, KEY_ID);
    const checked: CheckedSigningKey = await checkedKsPub(kw, CONDO, KEY_ID, ks.sign, ks.ksPub);
    const member = await generateMemberKey(await kwOf(9), 'm');
    const { bind } = await deriveInviteKeys(seq(32, 70));
    const ku = unitKeyToText(newUnitKey());
    const ids: EnvelopeIds = { condoId: CONDO, tag: TAG, memberId: MEMBER, gen: 1 };
    const payload = { label: 'A|101', tag: toHex(TAG), gen: 1, ku, condoId: CONDO, apiOrigin: 'https://portaria.example.com' };
    const mem = { id: MEMBER, pkh: await memberPkh(member.publicKey), since: NOW_MIN, by: DEVICE };
    return { ks, checked, member, bind, ku, ids, payload, mem, revoked: [] as { pkh: string; on: number }[] };
  }

  it('primeira entrega: 605 B, sem assinatura, com ksPub; abre só com S', async () => {
    const w = await world();
    const e = await sealFirstEnvelope(w.ids, w.mem, w.revoked, w.member.publicKey, w.payload, w.bind, w.checked);
    expect(e.env.length).toBe(ENVELOPE_BLOB_BYTES);
    expect(ENVELOPE_BLOB_BYTES).toBe(605);
    expect(e.sig).toBeUndefined();
    const p = await openFirstEnvelope(w.member.privateKey, w.member.publicKey, w.ids, e.env, w.bind);
    expect(p!.ku).toBe(w.ku);
    expect(p!.ksPub).toBe(toBase64Url(w.ks.ksPub));
    expect(await openFirstEnvelope(w.member.privateKey, w.member.publicKey, w.ids, e.env, seq(32, 1))).toBeNull();
  });

  it('trocar memberId, tag, gen, condoId, memberPub ou ephPub faz falhar', async () => {
    const w = await world();
    const e = await sealFirstEnvelope(w.ids, w.mem, w.revoked, w.member.publicKey, w.payload, w.bind, w.checked);
    const open = (ids: EnvelopeIds, env: Bytes = e.env, pub: Bytes = w.member.publicKey) => openFirstEnvelope(w.member.privateKey, pub, ids, env, w.bind);
    expect(await open(w.ids)).not.toBeNull();
    expect(await open({ ...w.ids, memberId: OTHER_MEMBER })).toBeNull();
    expect(await open({ ...w.ids, tag: seq(16) })).toBeNull();
    expect(await open({ ...w.ids, gen: 2 })).toBeNull();
    expect(await open({ ...w.ids, condoId: OTHER_CONDO })).toBeNull();
    expect(await open(w.ids, e.env, seq(65, 4))).toBeNull();
    const eph = await generateMemberKey(await kwOf(9), 'm');
    const swapped = Uint8Array.from(e.env);
    swapped.set(eph.publicKey, 0);
    expect(await open(w.ids, swapped)).toBeNull();
    const flipped = Uint8Array.from(e.env);
    flipped[200] = flipped[200]! ^ 1;
    expect(await open(w.ids, flipped)).toBeNull();
    const other = await generateMemberKey(await kwOf(9), 'm');
    expect(await openFirstEnvelope(other.privateKey, other.publicKey, w.ids, e.env, w.bind)).toBeNull();
  });

  it('entregas seguintes: assinadas por Ks, sem ksPub; sem assinatura ou com outra Ks é recusada', async () => {
    const w = await world();
    const ids2 = { ...w.ids, gen: 2 };
    const p2 = { ...w.payload, gen: 2, ku: unitKeyToText(newUnitKey()) };
    const e = await sealNextEnvelope(ids2, w.mem, w.revoked, w.member.publicKey, p2, w.ks.privateKey);
    expect(e.sig!.length).toBe(64);
    const open = (sig: Bytes | null | undefined, pub: Bytes = w.ks.ksPub, ids: EnvelopeIds = ids2, env: Bytes = e.env) =>
      openNextEnvelope(w.member.privateKey, w.member.publicKey, ids, env, sig, pub);
    expect((await open(e.sig))!.ku).toBe(p2.ku);
    expect(await open(undefined)).toBeNull();
    expect(await open(null)).toBeNull();
    const other = await generateSigningKey(await kwOf(1), CONDO, KEY_ID);
    expect(await open(e.sig, other.ksPub)).toBeNull();
    const forged = await sealNextEnvelope(ids2, w.mem, w.revoked, w.member.publicKey, p2, other.privateKey);
    expect(await open(forged.sig)).toBeNull();
    expect(await open(e.sig, w.ks.ksPub, { ...ids2, gen: 3 })).toBeNull();
    expect(await open(e.sig, w.ks.ksPub, { ...ids2, memberId: OTHER_MEMBER })).toBeNull();
    expect(await open(e.sig, w.ks.ksPub, ids2, seq(ENVELOPE_BLOB_BYTES))).toBeNull();
    // a primeira entrega (que traz ksPub) não vale como troca de geração, nem com a assinatura de outra
    const first = await sealFirstEnvelope(w.ids, w.mem, w.revoked, w.member.publicKey, w.payload, w.bind, w.checked);
    expect(await openNextEnvelope(w.member.privateKey, w.member.publicKey, w.ids, first.env, e.sig, w.ks.ksPub)).toBeNull();
  });

  it('assinatura high-s da entrega é recusada', async () => {
    const w = await world();
    const ids2 = { ...w.ids, gen: 2 };
    const e = await sealNextEnvelope(ids2, w.mem, w.revoked, w.member.publicKey, { ...w.payload, gen: 2 }, w.ks.privateKey);
    expect(await openNextEnvelope(w.member.privateKey, w.member.publicKey, ids2, e.env, highS(e.sig!), w.ks.ksPub)).toBeNull();
  });

  it('conteúdo que não bate com o contexto não sela', async () => {
    const w = await world();
    await expect(sealNextEnvelope({ ...w.ids, gen: 2 }, w.mem, w.revoked, w.member.publicKey, w.payload, w.ks.privateKey)).rejects.toThrow();
    await expect(sealFirstEnvelope(w.ids, w.mem, w.revoked, w.member.publicKey, { ...w.payload, apiOrigin: 'javascript:x' }, w.bind, w.checked)).rejects.toThrow();
  });
});

describe('envelope: destinatário amarrado ao cartão', () => {
  async function setup() {
    const kw = await kwOf(1);
    const ks = await generateSigningKey(kw, CONDO, KEY_ID);
    const checked = await checkedKsPub(kw, CONDO, KEY_ID, ks.sign, ks.ksPub);
    const good = await generateMemberKey(await kwOf(9), 'm');
    const evil = await generateMemberKey(await kwOf(9), 'm');
    const { bind } = await deriveInviteKeys(seq(32, 70));
    const ids: EnvelopeIds = { condoId: CONDO, tag: TAG, memberId: MEMBER, gen: 1 };
    const payload = { label: 'A|101', tag: toHex(TAG), gen: 1, ku: unitKeyToText(newUnitKey()), condoId: CONDO, apiOrigin: 'https://portaria.example.com' };
    const mem = { id: MEMBER, pkh: await memberPkh(good.publicKey), since: NOW_MIN, by: DEVICE };
    return { ks, checked, good, evil, bind, ids, payload, mem };
  }

  it('servidor trocando a pubKey de um membro ativo pela de um ex-membro é recusado', async () => {
    const w = await setup();
    await expect(sealFirstEnvelope(w.ids, w.mem, [], w.evil.publicKey, w.payload, w.bind, w.checked)).rejects.toBeInstanceOf(UnitDeliveryRefusedError);
    await expect(sealNextEnvelope({ ...w.ids, gen: 2 }, w.mem, [], w.evil.publicKey, { ...w.payload, gen: 2 }, w.ks.privateKey)).rejects.toBeInstanceOf(UnitDeliveryRefusedError);
    expect((await sealFirstEnvelope(w.ids, w.mem, [], w.good.publicKey, w.payload, w.bind, w.checked)).env.length).toBe(605);
  });

  it('membro de outro id ou com pkh em revoked é recusado', async () => {
    const w = await setup();
    await expect(sealFirstEnvelope(w.ids, { ...w.mem, id: OTHER_MEMBER }, [], w.good.publicKey, w.payload, w.bind, w.checked)).rejects.toBeInstanceOf(UnitDeliveryRefusedError);
    await expect(sealFirstEnvelope(w.ids, w.mem, [{ pkh: w.mem.pkh, on: NOW_MIN }], w.good.publicKey, w.payload, w.bind, w.checked)).rejects.toBeInstanceOf(UnitDeliveryRefusedError);
    await expect(sealNextEnvelope({ ...w.ids, gen: 2 }, w.mem, [{ pkh: w.mem.pkh, on: NOW_MIN }], w.good.publicKey, { ...w.payload, gen: 2 }, w.ks.privateKey)).rejects.toBeInstanceOf(UnitDeliveryRefusedError);
  });

  it('prefixos distintos: primeira entrega não abre como troca e vice-versa', async () => {
    const w = await setup();
    const first = await sealFirstEnvelope(w.ids, w.mem, [], w.good.publicKey, w.payload, w.bind, w.checked);
    const next = await sealNextEnvelope(w.ids, w.mem, [], w.good.publicKey, { ...w.payload }, w.ks.privateKey);
    // troca assinada, aberta como primeira (com o bind certo ou sem ele): falha
    expect(await openFirstEnvelope(w.good.privateKey, w.good.publicKey, w.ids, next.env, w.bind)).toBeNull();
    expect(await openNextEnvelope(w.good.privateKey, w.good.publicKey, w.ids, first.env, next.sig, w.ks.ksPub)).toBeNull();
    expect(await openNextEnvelope(w.good.privateKey, w.good.publicKey, w.ids, next.env, next.sig, w.ks.ksPub)).not.toBeNull();
  });

  it('pior caso do conteúdo cabe nos 512 B (apiOrigin de 128, rótulo de 21, ksPub, gen máxima)', async () => {
    const w = await setup();
    const host = `${'a'.repeat(60)}.${'b'.repeat(60)}`;
    const apiOrigin = `https://${host}`.slice(0, 128).replace(/\.$/, 'c');
    expect(apiOrigin.length).toBeLessThanOrEqual(128);
    const ids = { ...w.ids, gen: 0xffffffff };
    const payload = { ...w.payload, label: 'ABCDEFGHIJ|ABCDEFGHIJ', gen: 0xffffffff, apiOrigin };
    const e = await sealFirstEnvelope(ids, w.mem, [], w.good.publicKey, payload, w.bind, w.checked);
    expect((await openFirstEnvelope(w.good.privateKey, w.good.publicKey, ids, e.env, w.bind))!.apiOrigin).toBe(apiOrigin);
    // bordas do enchimento de 512 B
    expect(padFrame(new Uint8Array(508), 512)).not.toBeNull();
    expect(padFrame(new Uint8Array(509), 512)).toBeNull();
  });

  it('apiOrigin: só https (http só em localhost e 127.0.0.1)', async () => {
    const w = await setup();
    const seal = (apiOrigin: string) => sealFirstEnvelope(w.ids, w.mem, [], w.good.publicKey, { ...w.payload, apiOrigin }, w.bind, w.checked);
    await expect(seal('https://portaria.example.com')).resolves.toBeTruthy();
    await expect(seal('http://localhost:5173')).resolves.toBeTruthy();
    await expect(seal('http://127.0.0.1:8443')).resolves.toBeTruthy();
    await expect(seal('http://portaria.example.com')).rejects.toBeInstanceOf(UnitFormatError);
    await expect(seal('ftp://portaria.example.com')).rejects.toBeInstanceOf(UnitFormatError);
    await expect(seal('https://portaria.example.com/x')).rejects.toBeInstanceOf(UnitFormatError);
  });

  it('condoId em maiúsculas no contexto é recusado antes de cifrar', async () => {
    const w = await setup();
    await expect(sealFirstEnvelope({ ...w.ids, condoId: CONDO.toUpperCase() }, w.mem, [], w.good.publicKey, w.payload, w.bind, w.checked)).rejects.toBeInstanceOf(UnitFormatError);
  });
});

describe('caixa: faixas e rótulo', () => {
  const ids = { condoId: CONDO, tag: TAG };

  function boxWithJsonLength(target: number): UnitBox {
    for (let m = 1; m < 400; m++) {
      const mk = (extra: number[]): UnitBox =>
        box({ items: Array.from({ length: m }, (_, i) => ({ p: toBase64Url(seq(16, i)), st: 'aguardando' as const, rcv: NOW_MIN - i, car: 'outra' as const, end: 'ABCD', nome: 'A'.repeat(1 + (extra[i] ?? 0)) })) });
      const base = JSON.stringify(mk([])).length;
      if (base <= target && target <= base + 15 * m) {
        let left = target - base;
        const extra = Array.from({ length: m }, () => {
          const k = Math.min(15, left);
          left -= k;
          return k;
        });
        const b = mk(extra);
        expect(JSON.stringify(b).length).toBe(target);
        return b;
      }
    }
    throw new Error('sem caixa para o tamanho');
  }

  it('cada faixa: n = tier-4 cabe, n = tier-3 sobe para a seguinte', async () => {
    const ks = await generateSigningKey(await kwOf(1), CONDO, KEY_ID);
    const { box: boxKey } = await deriveUnitKeys(seq(32, 7));
    const expected: [number, number][] = [
      [2048 - 4, 2076],
      [2048 - 3, 4124],
      [4096 - 4, 4124],
      [4096 - 3, 8220],
      [8192 - 4, 8220],
      [8192 - 3, 16412],
      [16384 - 4, 16412],
    ];
    for (const [n, size] of expected) {
      const b = boxWithJsonLength(n);
      const s = await sealSignedBox(boxKey, ks.privateKey, ids, b);
      expect(s.blob.length).toBe(size);
      expect(await openBoxUnverified(boxKey, ids, 1, s.blob, NOW_MIN)).toEqual(b);
      expect(await openBoxUnverified(boxKey, ids, 1, s.blob.slice(0, -1), NOW_MIN)).toBeNull();
      expect(await openBoxUnverified(boxKey, ids, 1, Uint8Array.from([...s.blob, 0]), NOW_MIN)).toBeNull();
    }
    await expect(sealSignedBox(boxKey, ks.privateKey, ids, boxWithJsonLength(16384 - 3))).rejects.toBeInstanceOf(UnitBoxTooLargeError);
    expect(boxTierFor(2044)).toBe(2048);
    expect(boxTierFor(2045)).toBe(4096);
    expect(boxTierFor(16380)).toBe(16384);
    expect(boxTierFor(16381)).toBeNull();
  });

  it('openSignedBox recusa rótulo diferente do esperado', async () => {
    const ks = await generateSigningKey(await kwOf(1), CONDO, KEY_ID);
    const { box: boxKey } = await deriveUnitKeys(seq(32, 7));
    const s = await sealSignedBox(boxKey, ks.privateKey, ids, box());
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|101', s.blob, s.sig, NOW_MIN)).not.toBeNull();
    expect(await openSignedBox(boxKey, ks.ksPub, ids, 1, 'A|102', s.blob, s.sig, NOW_MIN)).toBeNull();
  });
});

describe('deriveUseKeys: chaves antigas não mudaram', () => {
  it('data, rid, keyId e Kw batem com HKDF calculado fora do app', async () => {
    const M = seq(32, 11);
    const keys = await deriveUseKeys(await crypto.subtle.importKey('raw', M, 'HKDF', false, ['deriveKey', 'deriveBits']));
    const kdf = (info: string) => Buffer.from(hkdfSync('sha256', M, Buffer.alloc(0), info, 32));
    expect(toHex(keys.keyId)).toBe(Buffer.from(hkdfSync('sha256', M, Buffer.alloc(0), 'pe:keyid:v1', 16)).toString('hex'));
    const iv = seq(12, 1);
    const aad = Buffer.from('vetor');
    const plain = Buffer.from('texto fixo');
    const sealWith = (k: Buffer) => {
      const c = createCipheriv('aes-256-gcm', k, iv);
      c.setAAD(aad);
      const ct = Buffer.concat([c.update(plain), c.final()]);
      return Buffer.concat([ct, c.getAuthTag()]);
    };
    for (const [key, info] of [[keys.data, 'pe:data:v1'], [keys.unit, 'pe:unit-wrap:v1']] as const) {
      const got = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain));
      expect(got.toString('hex')).toBe(sealWith(kdf(info)).toString('hex'));
    }
    const mac = Buffer.from(await crypto.subtle.sign('HMAC', keys.rid, plain));
    expect(mac.toString('hex')).toBe(createHmac('sha256', kdf('pe:rid:v1')).update(plain).digest('hex'));
  });
});
