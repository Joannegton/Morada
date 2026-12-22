import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptJson } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase } from '../src/db/database';
import { pkgContext } from '../src/db/contexts';
import { openVault } from '../src/crypto/vault';
import { UserError, VaultChangedError } from '../src/errors';
import { readVaultHeader } from '../src/db/database';
import { initializeVault, Session } from '../src/db/session';
import { createPackage } from '../src/domain/packages';

const PIN = '482915';
let n = 0;
const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });

afterEach(() => vi.restoreAllMocks());

// O que se prova aqui é contagem de decifragens, não o custo do PBKDF2. Só neste arquivo,
// o deriveKey roda com poucas iterações (o código de produção segue com KDF_ITERATIONS).
// Atribuição direta, e não vi.spyOn, para sobreviver ao restoreAllMocks do afterEach.
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
beforeAll(() => {
  crypto.subtle.deriveKey = ((algorithm: Pbkdf2Params, ...rest: unknown[]) =>
    (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)({ ...algorithm, iterations: 1000 }, ...rest)) as typeof crypto.subtle.deriveKey;
});
afterAll(() => {
  crypto.subtle.deriveKey = originalDeriveKey;
});

// Volume mínimo que separa "cache quente" (poucas decifragens) de "redecifrou tudo" (>= VOLUME).
const VOLUME = 200;

describe('cache de decifragem das encomendas', () => {
  it('toda gravação usa IV novo (premissa do cache: IV igual => conteúdo igual)', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const value = { a: 1 };
    const ivs = new Set<string>();
    for (let i = 0; i < 200; i++) ivs.add((await encryptJson(key, value, 'x')).iv.join(','));
    expect(ivs.size).toBe(200);

    const db = await openDatabase(`cache-iv-${++n}`);
    const coord = passthroughCoordinator;
    const s = await Session.open(db, await initializeVault(db, PIN, coord), coord);
    await s.setOperator('Ana');
    const p = await s.receive(input('AA1'));
    const first = (await db.get('packages', p.id))!.iv;
    await s.moveToUnit(p.id, '', '303');
    const second = (await db.get('packages', p.id))!.iv;
    expect(Array.from(second)).not.toEqual(Array.from(first));
  });

  it(`com ${VOLUME} encomendas, o receive seguinte quase não decifra (cache quente)`, async () => {
    const db = await openDatabase(`cache-perf-${++n}`);
    const coord = passthroughCoordinator;
    const key = await initializeVault(db, PIN, coord);
    const sealed = [];
    for (let i = 0; i < VOLUME; i++) {
      const p = createPackage(input(`C${i}`), 'Ana', new Date(), crypto.randomUUID());
      sealed.push({ id: p.id, ...(await encryptJson(key.data, p, pkgContext(p.id))) });
    }
    const tx = db.transaction('packages', 'readwrite');
    for (const r of sealed) void tx.store.put(r);
    await tx.done;

    const s = await Session.open(db, key, coord);
    await s.setOperator('Ana');
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');

    await s.receive(input('NOVO-1'));
    const afterFirst = decrypt.mock.calls.length;
    await s.receive(input('NOVO-2'));
    const second = decrypt.mock.calls.length - afterFirst;
    expect(afterFirst).toBeLessThanOrEqual(10);
    expect(second).toBeLessThanOrEqual(10);
    expect(s.list()).toHaveLength(VOLUME + 2);
  });

  it('refaz só o que outra aba regravou e esquece o que sumiu', async () => {
    const db = await openDatabase(`cache-diff-${++n}`);
    const coord = passthroughCoordinator;
    const key = await initializeVault(db, PIN, coord);
    const a = await Session.open(db, key, coord);
    await a.setOperator('Ana');
    const x = await a.receive(input('X1'));
    const y = await a.receive(input('Y1'));
    for (let i = 0; i < 10; i++) await a.receive(input(`K${i}`)); // intocadas: se redecifrar tudo, estoura o limite
    const b = await Session.open(db, key, coord);
    await b.setOperator('Beto');
    await b.moveToUnit(x.id, '', '999'); // regrava x com IV novo
    await db.delete('packages', y.id); // y some

    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    await a.receive(input('Z1'));
    const packagesDecrypted = decrypt.mock.calls.length;
    expect(packagesDecrypted).toBeLessThanOrEqual(5); // x refeito + verificador + ajustes
    expect(a.get(x.id)?.unit).toBe('999');
    expect(a.get(y.id)).toBeUndefined();
  });

  async function twoSessions(name: string) {
    const db = await openDatabase(`${name}-${++n}`);
    const coord = passthroughCoordinator;
    const key = await initializeVault(db, PIN, coord);
    const a = await Session.open(db, key, coord);
    await a.setOperator('Ana');
    const b = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), coord);
    await b.setOperator('Beto');
    return { db, a, b };
  }

  it('mesmo IV com texto cifrado adulterado é decifrado de novo, falha e sai da lista (ilegível)', async () => {
    const { db, a } = await twoSessions('cache-tamper');
    const x = await a.receive(input('T1'));
    const raw = (await db.get('packages', x.id))!;
    const data = new Uint8Array(raw.data.slice(0));
    data[data.length - 1] = data[data.length - 1]! ^ 1; // tag GCM
    await db.put('packages', { id: raw.id, iv: raw.iv, data: data.buffer });
    await a.receive(input('T2'));
    expect(a.list().map((p) => p.code)).toEqual(['T2']); // o adulterado não é aceito do cache
    expect(a.unreadableCount).toBe(1);
  });

  it('fresh: muda de apto em B e A age sobre o estado novo; apagado em B vira "não encontrada"', async () => {
    const { db, a, b } = await twoSessions('cache-fresh');
    const x = await a.receive(input('F1'));
    const x2 = await a.receive(input('F2'));
    const x3 = await a.receive(input('F3'));
    const y = await a.receive(input('F4'));
    await b.moveToUnit(x.id, '', '901');
    await a.moveToUnit(x.id, '', '902');
    expect(a.get(x.id)?.unit).toBe('902');
    expect(a.get(x.id)?.events.length).toBe(3); // criação + B + A (partiu do estado novo)

    await b.moveToUnit(x2.id, '', '911');
    await a.close(x2.id, 'cancelado', 'teste');
    expect(a.get(x2.id)).toMatchObject({ status: 'cancelado', unit: '911' });

    await b.moveToUnit(x3.id, '', '921');
    await a.deliver([x3.id], 'João', new Uint8Array([1, 2, 3]));
    expect(a.get(x3.id)).toMatchObject({ status: 'entregue', unit: '921' });

    await db.delete('packages', y.id);
    await expect(a.deliver([y.id], 'João', new Uint8Array([1]))).rejects.toThrow('Encomenda não encontrada');
    expect(a.get(y.id)).toBeUndefined();
    await expect(a.moveToUnit(y.id, '', '1')).rejects.toBeInstanceOf(UserError);
  });

  it('changePin: sessão segue correta, receive seguinte não redecifra tudo; outra instância trocando o PIN invalida A', async () => {
    const { a, b } = await twoSessions('cache-pin');
    for (let i = 0; i < 20; i++) await a.receive(input(`P${i}`));
    await a.changePin(PIN, '730164');
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    const r = await a.receive(input('POS'));
    expect(decrypt.mock.calls.length).toBeLessThanOrEqual(6);
    expect(a.list()).toHaveLength(21);
    expect(a.get(r.id)?.code).toBe('POS');
    decrypt.mockRestore();

    // B ainda tem a chave antiga: o cabeçalho do banco já é outro
    await expect(b.receive(input('B1'))).rejects.toBeInstanceOf(VaultChangedError);
    expect(b.list()).toHaveLength(0);
  });

  it('dispose esvazia as encomendas decifradas da memória', async () => {
    const { a } = await twoSessions('cache-dispose');
    await a.receive(input('D1'));
    a.dispose();
    expect(a.list()).toHaveLength(0);
  });
});
