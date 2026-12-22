import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aadFor,
  MAX_LIVE_BLOB,
  MIN_LIVE_BLOB,
  openEnvelope,
  sealEnvelope,
  sealTombstone,
  TOMBSTONE_BLOB,
  type LiveEnvelope,
} from '../src/crypto/envelope';
import {
  confirmationCodeFor,
  confirmationMac,
  derivePairingKeys,
  deriveRecoveryKeys,
  fromHex,
  hmacRid,
  pairingAad,
  recoveryAad,
  sha256,
  toHex,
} from '../src/crypto/keys';
import { createVault, decryptBytes, deriveUseKeys, encryptBytes, openVault, WrongPinError, type Bytes } from '../src/crypto/vault';
import { isLiveLength, liveTierFor, MAX_SIGNATURE_PLAINTEXT, TOMBSTONE_PLAINTEXT } from '../src/domain/sync-envelope';
import { toBase64Url } from '../src/domain/base64url';

/*
 * Origem dos vetores: calculados fora da implementação, com node:crypto (HKDF-SHA256 sem salt, HMAC-SHA256,
 * AES-256-GCM), a partir de entradas fixas (M = 00..1f, S = ff..e0, R = 64..73, IV = 01..0c). A segurança os
 * recalculou com OpenSSL e todos bateram. O teste "recalcula com node:crypto" repete a conta a cada execução.
 */
const seq = (n: number, from = 0): Bytes => Uint8Array.from({ length: n }, (_, i) => (i + from) & 0xff);
const hex = (s: string): Bytes => fromHex(s)!;
const ID = '11111111-1111-4111-8111-111111111111';
const DEV = '22222222-2222-4222-9222-222222222222';
const PAIR = '33333333-3333-4333-a333-333333333333';
const CONDO = 'condo-1';
const M = seq(32);
const S = seq(32).map((_, i) => 255 - i);
const IV = seq(12, 1);
const RID = hex('6a28f9edf2bbcc9d5fd08d2e36641d42');
const AUDIT_BODY = { type: 'device-added', at: '2026-03-01T10:00:00.000Z', by: 'Ana', deviceLabel: 'Portaria' };
const AUDIT: LiveEnvelope = { kind: 'audit', id: ID, deviceId: DEV, body: AUDIT_BODY };

afterEach(() => vi.restoreAllMocks());

/** Fixa o IV: randomBytes (vault.ts) chama crypto.getRandomValues. */
function fixIv(iv: Bytes = IV) {
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(a: T): T => {
    (a as unknown as Uint8Array).set(iv);
    return a;
  });
}

async function fixedKeys() {
  return deriveUseKeys(await crypto.subtle.importKey('raw', M, 'HKDF', false, ['deriveKey', 'deriveBits']));
}

const nodeHkdf = (ikm: Uint8Array, info: string, n = 32) => Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), info, n));
function nodeSeal(key: Buffer, iv: Uint8Array, aad: string, plain: Uint8Array): Buffer {
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
}
function nodeFrame(json: string, size: number): Buffer {
  const b = Buffer.from(json);
  const p = Buffer.alloc(size);
  p.writeUInt32BE(b.length, 0);
  b.copy(p, 4);
  return p;
}

/** Cifra um texto claro já enquadrado, sem passar pelo parse do seal (para montar blobs inválidos). */
async function rawBlob(plain: Bytes, iv: Bytes = IV): Promise<Bytes> {
  const k = await fixedKeys();
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadFor(CONDO, RID) }, k.data, plain));
  return Uint8Array.from([...iv, ...ct]);
}
const framed = (obj: unknown, size: number): Bytes => Uint8Array.from(nodeFrame(JSON.stringify(obj), size));

describe('keys.ts: vetores fixos', () => {
  it('HKDF de M: keyId e rid', async () => {
    const k = await fixedKeys();
    expect(toHex(k.keyId)).toBe('66af709cab1cc29622fc7b4b91b1cf4a');
    expect(toHex(await hmacRid(k.rid, 'audit', ID))).toBe('6a28f9edf2bbcc9d5fd08d2e36641d42');
  });

  it('recalcula com node:crypto (HKDF, HMAC, AES-GCM) e compara com a implementação', async () => {
    const k = await fixedKeys();
    expect(toHex(k.keyId)).toBe(nodeHkdf(M, 'pe:keyid:v1', 16).toString('hex'));
    const ridKey = nodeHkdf(M, 'pe:rid:v1');
    expect(toHex(await hmacRid(k.rid, 'pkg', ID))).toBe(createHmac('sha256', ridKey).update(`pkg:${ID}`).digest().subarray(0, 16).toString('hex'));
  });

  it('SHA-256 (texto e bytes)', async () => {
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(toHex(await sha256('abc'))).toBe(abc);
    expect(toHex(await sha256(new TextEncoder().encode('abc')))).toBe(abc);
  });

  it('pareamento: auth, mac e código de confirmação (vetor + node)', async () => {
    const pk = await derivePairingKeys(S, 'encrypt');
    expect(toHex(pk.auth)).toBe('e7771ba4b226255cf7f8022dccd519463950938a1254af8d56a4241510389c75');
    expect(toHex(pk.auth)).toBe(nodeHkdf(S, 'pe:pair-auth:v1').toString('hex'));
    const tokenHash = await sha256('token-de-teste');
    expect(toHex(tokenHash)).toBe('20fd0ba9f641280a22f72a1145a0892b225fb0b2fdd75a53ba4f83f4596c72ae');
    const mac = await confirmationMac(pk.confirm, PAIR, tokenHash, DEV);
    expect(toHex(mac)).toBe('f034b5541da773d7a607efd289e760e8ba675070a496ceb522ec75b6ef80e4bb');
    const u = (s: string) => Buffer.from(s.replace(/-/g, ''), 'hex');
    const nodeMac = createHmac('sha256', nodeHkdf(S, 'pe:pair-confirm:v1')).update(Buffer.concat([u(PAIR), Buffer.from(tokenHash), u(DEV)])).digest();
    expect(toHex(mac)).toBe(nodeMac.toString('hex'));
    expect(await confirmationCodeFor(pk.confirm, PAIR, tokenHash, DEV)).toBe('986132');
  });

  it('código muda se deviceId ou tokenHash mudarem', async () => {
    const pk = await derivePairingKeys(seq(32), 'decrypt');
    const th = await sha256('t');
    const base = toHex(await confirmationMac(pk.confirm, PAIR, th, DEV));
    expect(toHex(await confirmationMac(pk.confirm, PAIR, th, ID))).not.toBe(base);
    expect(toHex(await confirmationMac(pk.confirm, PAIR, await sha256('u'), DEV))).not.toBe(base);
    await expect(confirmationMac(pk.confirm, PAIR, th.slice(1), DEV)).rejects.toThrow();
    await expect(confirmationMac(pk.confirm, 'x', th, DEV)).rejects.toThrow();
  });

  it('pair-wrap: vetor com node, ida e volta, AAD pair:v1:<pairingId>', async () => {
    const plain = new TextEncoder().encode('{"M":"x","condoId":"c","apiOrigin":"o"}');
    fixIv();
    const enc = await derivePairingKeys(S, 'encrypt');
    const blob = await encryptBytes(enc.wrap, plain, pairingAad(PAIR));
    const expected = nodeSeal(nodeHkdf(S, 'pe:pair-wrap:v1'), IV, `pair:v1:${PAIR}`, plain);
    expect(toHex(Uint8Array.from([...blob.iv, ...new Uint8Array(blob.data)]))).toBe(expected.toString('hex'));
    const dec = await derivePairingKeys(S, 'decrypt');
    expect(toHex(await decryptBytes(dec.wrap, blob, pairingAad(PAIR)))).toBe(toHex(plain));
    await expect(decryptBytes(dec.wrap, blob, pairingAad(ID))).rejects.toBeDefined();
  });

  it('recovery-wrap: vetor com node, ida e volta, AAD recovery:v1:<condoId>', async () => {
    const R = seq(16, 100);
    const plain = new TextEncoder().encode('{"M":"x"}');
    fixIv();
    const enc = await deriveRecoveryKeys(R, 'encrypt');
    expect(toHex(enc.auth)).toBe('bc4f02a2a296218dd007ca0db1e9c7ccca5ff5c85304574850534976961edf4e');
    expect(toHex(enc.auth)).toBe(nodeHkdf(R, 'pe:recovery-auth:v1').toString('hex'));
    const blob = await encryptBytes(enc.wrap, plain, recoveryAad(CONDO));
    const expected = nodeSeal(nodeHkdf(R, 'pe:recovery-wrap:v1'), IV, `recovery:v1:${CONDO}`, plain);
    expect(toHex(Uint8Array.from([...blob.iv, ...new Uint8Array(blob.data)]))).toBe(expected.toString('hex'));
    const dec = await deriveRecoveryKeys(R, 'decrypt');
    expect(toHex(await decryptBytes(dec.wrap, blob, recoveryAad(CONDO)))).toBe(toHex(plain));
    await expect(decryptBytes(dec.wrap, blob, recoveryAad('condo-2'))).rejects.toBeDefined();
    await expect(deriveRecoveryKeys(seq(15), 'encrypt')).rejects.toThrow();
  });

  it('segredo de pareamento com tamanho errado falha', async () => {
    await expect(derivePairingKeys(seq(31), 'encrypt')).rejects.toThrow();
  });
});

describe('keys.ts: chaves não extraíveis e usos mínimos', () => {
  it('chaves de uso, pareamento e recuperação', async () => {
    const k = await fixedKeys();
    const pk = await derivePairingKeys(seq(32), 'encrypt');
    const rk = await deriveRecoveryKeys(seq(16), 'decrypt');
    for (const key of [k.data, k.rid, pk.wrap, pk.confirm, rk.wrap]) {
      expect(key.extractable).toBe(false);
      await expect(crypto.subtle.exportKey('raw', key)).rejects.toBeDefined();
    }
    expect(k.rid.usages).toEqual(['sign']);
    expect(pk.confirm.usages).toEqual(['sign']);
    expect(pk.wrap.usages).toEqual(['encrypt']);
    expect(rk.wrap.usages).toEqual(['decrypt']);
    expect([...k.data.usages].sort()).toEqual(['decrypt', 'encrypt']);
  });

  it('PIN errado falha no unwrapKey do cofre (HKDF)', async () => {
    const { header, keys } = await createVault('482915');
    expect(keys.data.extractable).toBe(false);
    await expect(openVault('111222', header)).rejects.toBeInstanceOf(WrongPinError);
    const ok = await openVault('482915', header);
    expect(toHex(ok.keyId!)).toBe(toHex(header.keyId));
  });
});

describe('envelope.ts', () => {
  it('vetor fixo do tombstone (IV fixo): 284 B, igual ao do node', async () => {
    const k = await fixedKeys();
    fixIv();
    const blob = await sealTombstone(k.data, CONDO, RID, { kind: 'audit', id: ID, deviceId: DEV });
    expect(blob).toHaveLength(284);
    expect(toHex(await sha256(blob))).toBe('c7e7567359461ab4e2fa261ecdcc015790775a3bc1f3eb64b476cb53c137eecc');
    const expected = nodeSeal(nodeHkdf(M, 'pe:data:v1'), IV, `sync:v1:${CONDO}:${toHex(RID)}`, nodeFrame(JSON.stringify({ v: 1, kind: 'audit', id: ID, deleted: true, deviceId: DEV }), 256));
    expect(toHex(blob)).toBe(expected.toString('hex'));
    expect(await openEnvelope(k.data, k.rid, CONDO, RID, blob)).toEqual({
      ok: true,
      item: { kind: 'tombstone', tombstoneOf: 'audit', id: ID, deviceId: DEV },
    });
  });

  it('vetor fixo de registro vivo (IV fixo): 540 B, igual ao do node', async () => {
    const k = await fixedKeys();
    fixIv();
    const blob = await sealEnvelope(k.data, CONDO, RID, AUDIT);
    expect(blob).toHaveLength(540);
    expect(toHex(await sha256(blob))).toBe('4e678db372573b179bb219184f98f7b9e39d306278a24abed9e00a1d5c0997ba');
    const expected = nodeSeal(nodeHkdf(M, 'pe:data:v1'), IV, `sync:v1:${CONDO}:${toHex(RID)}`, nodeFrame(JSON.stringify({ v: 1, kind: 'audit', id: ID, body: AUDIT_BODY, deviceId: DEV }), 512));
    expect(toHex(blob)).toBe(expected.toString('hex'));
    expect(await openEnvelope(k.data, k.rid, CONDO, RID, blob)).toEqual({
      ok: true,
      item: { kind: 'audit', id: ID, deviceId: DEV, body: AUDIT_BODY },
    });
  });

  it('IV aleatório por padrão', async () => {
    const k = await fixedKeys();
    const a = await sealEnvelope(k.data, CONDO, RID, AUDIT);
    const b = await sealEnvelope(k.data, CONDO, RID, AUDIT);
    expect(toHex(a)).not.toBe(toHex(b));
  });

  it('troca de AAD (condomínio ou rid) falha; adulteração falha', async () => {
    const k = await fixedKeys();
    const blob = await sealEnvelope(k.data, CONDO, RID, AUDIT);
    expect((await openEnvelope(k.data, k.rid, 'condo-2', RID, blob)).ok).toBe(false);
    expect((await openEnvelope(k.data, k.rid, CONDO, seq(16), blob)).ok).toBe(false);
    const bad = blob.slice();
    bad[100] = bad[100]! ^ 1;
    expect((await openEnvelope(k.data, k.rid, CONDO, RID, bad)).ok).toBe(false);
    const tomb = await sealTombstone(k.data, CONDO, RID, { kind: 'pkg', id: ID, deviceId: DEV });
    expect((await openEnvelope(k.data, k.rid, 'condo-2', RID, tomb)).ok).toBe(false);
    expect(toHex(aadFor(CONDO, RID))).toBe(toHex(new TextEncoder().encode(`sync:v1:condo-1:${toHex(RID)}`)));
  });

  it('rid que não é HMAC(tipo:id) é recusado com reason "rid" (mesmo com AAD coerente)', async () => {
    const k = await fixedKeys();
    const other = seq(16, 50);
    const blob = await sealEnvelope(k.data, CONDO, other, AUDIT);
    expect(await openEnvelope(k.data, k.rid, CONDO, other, blob)).toEqual({ ok: false, reason: 'rid' });
    const tomb = await sealTombstone(k.data, CONDO, other, { kind: 'audit', id: ID, deviceId: DEV });
    expect(await openEnvelope(k.data, k.rid, CONDO, other, tomb)).toEqual({ ok: false, reason: 'rid' });
    // rid de outro tipo para o mesmo id
    const pkgRid = await hmacRid(k.rid, 'pkg', ID);
    expect(await openEnvelope(k.data, k.rid, CONDO, pkgRid, await sealEnvelope(k.data, CONDO, pkgRid, AUDIT))).toEqual({ ok: false, reason: 'rid' });
  });

  it('tamanhos fora das regras são recusados antes de decifrar', async () => {
    const k = await fixedKeys();
    for (const n of [0, 100, 283, 285, 539, MAX_LIVE_BLOB + 1, 700]) {
      expect(await openEnvelope(k.data, k.rid, CONDO, RID, new Uint8Array(n))).toEqual({ ok: false, reason: 'tamanho' });
    }
  });

  it('registro vivo enquadrado em 256 B de texto claro não é aceito como vivo', async () => {
    const k = await fixedKeys();
    const blob = await rawBlob(framed({ v: 1, kind: 'audit', id: ID, body: AUDIT_BODY, deviceId: DEV }, TOMBSTONE_PLAINTEXT));
    expect(blob).toHaveLength(TOMBSTONE_BLOB);
    expect((await openEnvelope(k.data, k.rid, CONDO, RID, blob)).ok).toBe(false);
  });

  it('abertura canônica: vivo precisa estar na menor faixa', async () => {
    const k = await fixedKeys();
    const obj = { v: 1, kind: 'audit', id: ID, body: AUDIT_BODY, deviceId: DEV };
    for (const tier of [1024, 4096, 16384, 32768]) {
      const r = await openEnvelope(k.data, k.rid, CONDO, RID, await rawBlob(framed(obj, tier)));
      expect(r.ok).toBe(false);
    }
    expect((await openEnvelope(k.data, k.rid, CONDO, RID, await rawBlob(framed(obj, 512)))).ok).toBe(true);
  });

  it('sealEnvelope e sealTombstone lançam para o que não abririam', async () => {
    const k = await fixedKeys();
    const big = { ...AUDIT, body: { ...AUDIT_BODY, deviceLabel: 'x'.repeat(20 * 1024) } };
    await expect(sealEnvelope(k.data, CONDO, RID, big)).rejects.toThrow();
    await expect(sealEnvelope(k.data, CONDO, RID, { ...AUDIT, body: { type: 'x' } })).rejects.toThrow();
    await expect(sealEnvelope(k.data, CONDO, RID, { ...AUDIT, id: 'nao-uuid' })).rejects.toThrow();
    await expect(sealTombstone(k.data, CONDO, RID, { kind: 'pkg', id: 'nao-uuid', deviceId: DEV })).rejects.toThrow();
    await expect(sealTombstone(k.data, CONDO, RID, { kind: 'pkg', id: ID, deviceId: 'x' })).rejects.toThrow();
  });

  it('rid com tamanho errado lança', async () => {
    const k = await fixedKeys();
    await expect(sealEnvelope(k.data, CONDO, seq(15), AUDIT)).rejects.toThrow();
  });

  it('faixas: 512 B a 16 KiB, depois múltiplos de 16 KiB', () => {
    expect([1, 512, 513, 1024, 1025, 2049, 4097, 8193, 16384].map(liveTierFor)).toEqual([512, 512, 1024, 1024, 2048, 4096, 8192, 16384, 16384]);
    expect(liveTierFor(16385)).toBe(32768);
    expect(liveTierFor(MAX_SIGNATURE_PLAINTEXT)).toBe(MAX_SIGNATURE_PLAINTEXT);
    expect(liveTierFor(MAX_SIGNATURE_PLAINTEXT + 1)).toBeNull();
  });

  it('exaustivo: nenhuma faixa viva tem o tamanho do tombstone', () => {
    expect(TOMBSTONE_BLOB).toBe(284);
    expect(MIN_LIVE_BLOB).toBe(540);
    expect(MAX_LIVE_BLOB).toBe(262172);
    for (let needed = 0; needed <= MAX_SIGNATURE_PLAINTEXT; needed++) {
      const t = liveTierFor(needed);
      if (t === null || t === TOMBSTONE_PLAINTEXT || t + 28 === TOMBSTONE_BLOB || t < 512 || !isLiveLength(t)) {
        throw new Error(`faixa inválida para ${needed}: ${t}`);
      }
    }
    for (let plain = 0; plain <= MAX_SIGNATURE_PLAINTEXT; plain++) {
      if (isLiveLength(plain) && plain + 28 === TOMBSTONE_BLOB) throw new Error(`faixa viva ${plain} = tombstone`);
    }
  });

  it('assinaturas de vários tamanhos: nunca 284 B, sempre faixa viva, e abrem de volta', async () => {
    const k = await fixedKeys();
    const sigRid = await hmacRid(k.rid, 'sig', ID);
    for (const n of [45, 150, 300, 700, 1500, 3000, 6000, 12000, 16000, 20000, 190_000]) {
      const png = new Uint8Array(n);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 88, 0, 0, 0, 220]);
      png.set([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], n - 12);
      const blob = await sealEnvelope(k.data, CONDO, sigRid, { kind: 'sig', id: ID, deviceId: DEV, body: { png: toBase64Url(png) } });
      expect(blob.length).not.toBe(TOMBSTONE_BLOB);
      expect(isLiveLength(blob.length - 28)).toBe(true);
      expect((await openEnvelope(k.data, k.rid, CONDO, sigRid, blob)).ok).toBe(true);
    }
  });
});

describe('guarda', () => {
  it('nenhum arquivo de src/ expõe IV injetável (testIv)', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const offenders = walk(join(__dirname, '..', 'src')).filter((f) => readFileSync(f, 'utf8').includes('testIv'));
    expect(offenders).toEqual([]);
  });
});
