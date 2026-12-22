import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { derivePairingKeys } from '../src/crypto/keys';
import { openPairingBlob, sealPairingBlob } from '../src/crypto/pairing';
import { createVaultFromMaster, keyIdOfMaster, openVault, unwrapMasterBytes, WrongPinError } from '../src/crypto/vault';
import { toBase64 } from '../src/domain/base64url';
import { buildPairingQr, checkPairingQr } from '../src/domain/pairing-qr';
import { condoShortId, encodePairingPayload, PAIRING_BLOB_MAX_BYTES, parsePairingPayload, parsePairingResult, parsePairingStatus } from '../src/domain/pairing-wire';

const ID = '3f2b8a40-7c1d-4e5a-9b6f-0a1b2c3d4e5f';
const CONDO = '11111111-1111-4111-8111-111111111111';
const EPOCH = '33333333-3333-4333-8333-333333333333';
const bytes = (n: number, v: number) => new Uint8Array(n).fill(v);

describe('checkPairingQr', () => {
  const secret = bytes(32, 3);
  it('separa "outro servidor" de "não é QR de pareamento"', () => {
    const qr = buildPairingQr('https://api.casa.lan', ID, secret);
    expect(checkPairingQr(qr, 'https://api.casa.lan').ok).toBe(true);
    expect(checkPairingQr(qr, 'https://outra.lan')).toEqual({ ok: false, reason: 'host' });
    expect(checkPairingQr('https://api.casa.lan/x', 'https://api.casa.lan')).toEqual({ ok: false, reason: 'format' });
    expect(checkPairingQr(qr.slice(0, -1), 'https://api.casa.lan')).toEqual({ ok: false, reason: 'format' });
  });
});

describe('conteúdo do blob', () => {
  it('formato binário fixo: ida e volta, sem string com M, e recusa de desvios', () => {
    const m = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
    const enc = encodePairingPayload({ m, condoId: CONDO, apiOrigin: 'https://sync.test' });
    expect(enc[0]).toBe(1); // versão
    expect(Array.from(enc.subarray(1, 33))).toEqual(Array.from(m));
    expect(enc.length).toBe(1 + 32 + 16 + 1 + 'https://sync.test'.length);
    // não é JSON nem texto: nenhuma representação em string carrega M
    expect(() => JSON.parse(new TextDecoder().decode(enc))).toThrow();
    const p = parsePairingPayload(enc);
    expect(p?.condoId).toBe(CONDO);
    expect(p?.apiOrigin).toBe('https://sync.test');
    expect(Array.from(p!.m)).toEqual(Array.from(m));
    const tweak = (f: (b: Uint8Array) => Uint8Array) => parsePairingPayload(f(new Uint8Array(enc)));
    expect(tweak((x) => { x[0] = 2; return x; })).toBeNull(); // versão
    expect(tweak((x) => x.subarray(0, x.length - 1))).toBeNull(); // truncado
    expect(tweak((x) => Uint8Array.from([...x, 65]))).toBeNull(); // lixo no fim
    expect(tweak((x) => { x[49] = 4; return x; })).toBeNull(); // tamanho de apiOrigin errado
    expect(parsePairingPayload(new TextEncoder().encode('{"m":"x"}'))).toBeNull();
    expect(() => encodePairingPayload({ m: new Uint8Array(31), condoId: CONDO, apiOrigin: 'https://a.b' })).toThrow();
    expect(() => encodePairingPayload({ m, condoId: 'x', apiOrigin: 'https://a.b' })).toThrow();
    const http = encodePairingPayload({ m, condoId: CONDO, apiOrigin: 'http://sync.test' });
    expect(parsePairingPayload(http)).toBeNull(); // só https
    // cabe no limite do servidor com folga (IV 12 + tag 16)
    expect(enc.length + 28).toBeLessThanOrEqual(PAIRING_BLOB_MAX_BYTES);
  });

  it('identificador curto do condomínio', () => {
    expect(condoShortId('ab12cd34-0000-4000-8000-000000000000')).toBe('AB12-CD34');
  });

  it('o blob só abre com o mesmo segredo e o mesmo pairingId (AAD)', async () => {
    const s = bytes(32, 1);
    const k = await derivePairingKeys(s, 'encrypt');
    const blob = await sealPairingBlob(k.wrap, ID, new TextEncoder().encode('segredo'));
    const open = await derivePairingKeys(s, 'decrypt');
    expect(new TextDecoder().decode((await openPairingBlob(open.wrap, ID, blob))!)).toBe('segredo');
    expect(await openPairingBlob(open.wrap, '3f2b8a40-7c1d-4e5a-9b6f-0a1b2c3d4e50', blob)).toBeNull(); // outro pareamento
    const other = await derivePairingKeys(bytes(32, 2), 'decrypt');
    expect(await openPairingBlob(other.wrap, ID, blob)).toBeNull(); // outro segredo
    const flipped = new Uint8Array(blob);
    flipped[20] = flipped[20]! ^ 1;
    expect(await openPairingBlob(open.wrap, ID, flipped)).toBeNull(); // adulterado
    expect(await openPairingBlob(open.wrap, ID, new Uint8Array(10))).toBeNull();
  });
});

describe('respostas do servidor', () => {
  it('status do pareamento', () => {
    expect(parsePairingStatus({ status: 'waiting', epoch: EPOCH })).toEqual({ status: 'waiting' });
    const th = toBase64(bytes(32, 4));
    const claimed = parsePairingStatus({ status: 'claimed', deviceId: CONDO, tokenHash: th });
    expect(claimed).toMatchObject({ status: 'claimed', deviceId: CONDO, tokenHashText: th });
    expect(parsePairingStatus({ status: 'claimed', deviceId: CONDO, tokenHash: toBase64(bytes(31, 4)) })).toBeNull();
    expect(parsePairingStatus({ status: 'claimed', deviceId: 'x', tokenHash: th })).toBeNull();
    expect(parsePairingStatus({ status: 'outro' })).toBeNull();
    expect(parsePairingStatus(null)).toBeNull();
  });

  it('resultado', () => {
    const ok = { blob: toBase64(bytes(100, 1)), condoId: CONDO, epoch: EPOCH, keyId: toBase64(bytes(16, 2)) };
    expect(parsePairingResult(ok)?.keyId).toHaveLength(16);
    expect(parsePairingResult({ ...ok, keyId: toBase64(bytes(15, 2)) })).toBeNull();
    expect(parsePairingResult({ ...ok, blob: toBase64(bytes(600, 1)) })).toBeNull();
    expect(parsePairingResult({ ...ok, epoch: 'x' })).toBeNull();
    expect(parsePairingResult({ ...ok, condoId: 'x' })).toBeNull();
  });
});

describe('cofre que adota o M do condomínio', () => {
  it('abre com o PIN novo, tem o keyId do M e o M volta com o PIN certo', async () => {
    const m = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const { header, keys } = await createVaultFromMaster('48291573', m);
    expect(Array.from(keys.keyId)).toEqual(Array.from(await keyIdOfMaster(m)));
    const reopened = await openVault('48291573', header);
    expect(Array.from(reopened.keyId!)).toEqual(Array.from(keys.keyId));
    expect(Array.from(await unwrapMasterBytes(header, '48291573'))).toEqual(Array.from(m));
    await expect(unwrapMasterBytes(header, '11223344')).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVault('11223344', header)).rejects.toBeInstanceOf(WrongPinError);
    await expect(createVaultFromMaster('48291573', new Uint8Array(31))).rejects.toThrow();
  });
});
