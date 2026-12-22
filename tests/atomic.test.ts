import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atomicWrite } from '../src/db/atomic';
import { openDatabase, wipe } from '../src/db/database';

let n = 0;
const freshDb = () => openDatabase(`atomic-${++n}`);
const rec = (id: string) => ({ id, iv: new Uint8Array(12), data: new ArrayBuffer(4) });

afterEach(() => vi.restoreAllMocks());

function failOnPut(nth: number) {
  const original = IDBObjectStore.prototype.put;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (++calls === nth) throw new Error('falha simulada');
    return original.apply(this, args as Parameters<typeof original>);
  });
}

describe('atomicWrite', () => {
  it('confirma todas as operações', async () => {
    const db = await freshDb();
    await atomicWrite(db, ['packages', 'signatures'], (tx, add) => {
      add(tx.objectStore('packages').put(rec('a')));
      add(tx.objectStore('packages').put(rec('b')));
      add(tx.objectStore('signatures').put(rec('s')));
    });
    expect((await db.getAll('packages')).map((r) => r.id).sort()).toEqual(['a', 'b']);
    expect(await db.count('signatures')).toBe(1);
  });

  it('erro síncrono no 2º put: rejeita com o erro original e nada é confirmado', async () => {
    const db = await freshDb();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    failOnPut(2);
    await expect(
      atomicWrite(db, ['packages'], (tx, add) => {
        add(tx.objectStore('packages').put(rec('a')));
        add(tx.objectStore('packages').put(rec('b')));
      }),
    ).rejects.toThrow('falha simulada');
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
    expect(await db.count('packages')).toBe(0);
  });

  it('erro assíncrono (chave duplicada com add): nada é confirmado', async () => {
    const db = await freshDb();
    await expect(
      atomicWrite(db, ['packages'], (tx, add) => {
        add(tx.objectStore('packages').add(rec('a')));
        add(tx.objectStore('packages').add(rec('a')));
      }),
    ).rejects.toBeDefined();
    expect(await db.count('packages')).toBe(0);
  });

  it('fill assíncrono é recusado e nada é gravado', async () => {
    const db = await freshDb();
    const fill = (async (tx: Parameters<Parameters<typeof atomicWrite>[2]>[0], add: (op: Promise<unknown>) => void) => {
      add(tx.objectStore('packages').put(rec('a')));
    }) as unknown as Parameters<typeof atomicWrite>[2];
    await expect(atomicWrite(db, ['packages'], fill)).rejects.toThrow('fill deve ser síncrono');
    expect(await db.count('packages')).toBe(0);
  });

  it('wipe com falha no 2º clear mantém o cabeçalho', async () => {
    const db = await freshDb();
    await db.put('meta', { failures: 1, lockedUntil: 0 }, 'lockout');
    await db.put('packages', rec('a'));
    const original = IDBObjectStore.prototype.clear;
    let calls = 0;
    vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      if (++calls === 2) throw new Error('falha simulada');
      return original.apply(this);
    });
    await expect(wipe(db)).rejects.toThrow('falha simulada');
    expect(await db.get('meta', 'lockout')).toEqual({ failures: 1, lockedUntil: 0 });
    expect(await db.count('packages')).toBe(1);
  });
});
