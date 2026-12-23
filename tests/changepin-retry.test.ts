import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openVault } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';

let n = 0;
const PIN = '482915';
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
const PHONE = '11987654321';
const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });

afterEach(() => vi.restoreAllMocks());

async function twoSessions() {
  const db = await openDatabase(`retry-${++n}`);
  const key = await initializeVaultV2(db, PIN, passthroughCoordinator);
  const a = await Session.open(db, key, passthroughCoordinator);
  await a.setOperator('Ana');
  const b = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), passthroughCoordinator);
  await b.setOperator('Beto');
  return { db, a, b };
}

const reopen = async (db: Db, pin: string) =>
  Session.open(db, await openVault(pin, (await readVaultHeader(db))!), passthroughCoordinator);

/**
 * Depois que a recifragem leu o store contacts (a última leitura), injeta uma gravação concorrente
 * antes da primeira cifragem seguinte. `times` limita quantas tentativas recebem a gravação.
 */
function injectDuringRekey(write: () => Promise<unknown>, times: number) {
  let contactsRead = false;
  let injecting = false;
  let injected = 0;
  const getAll = IDBObjectStore.prototype.getAll as (...a: unknown[]) => IDBRequest;
  vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    const req = getAll.apply(this, args);
    if (this.name === 'contacts' && !injecting) contactsRead = true;
    return req;
  } as never);
  const original = crypto.subtle.encrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<typeof original>) => {
    if (contactsRead && !injecting && injected < times) {
      contactsRead = false;
      injecting = true;
      try {
        injected++;
        await write();
      } finally {
        injecting = false;
      }
    }
    return original(...args);
  });
  return () => injected;
}

const variants: [string, (b: Session, k: number) => Promise<unknown>][] = [
  ['contato', (b, k) => b.saveContact('', String(100 + k), [{ phone: PHONE }])],
  ['encomenda', (b, k) => b.receive(input(`NEW${k}`))],
  ['ajustes', (b, k) => b.updateSettings({ retentionDays: 100 + k })],
];

describe('M local novo (recifragem): gravação concorrente durante a operação', () => {
  it.each(variants)('uma gravação (%s) no meio: a tentativa seguinte passa e recifra o dado novo', async (_name, write) => {
    const { db, a, b } = await twoSessions();
    await a.receive(input('OLD1'));
    await a.saveContact('', '1', [{ phone: PHONE }]);
    let k = 0;
    const count = injectDuringRekey(() => write(b, ++k), 1);
    await expect(a.renewLocalMaster(PIN)).resolves.toEqual({ droppedContacts: 0, droppedStaff: 0, dropped: [] });
    vi.restoreAllMocks();
    expect(count()).toBe(1);

    const again = await reopen(db, PIN);
    if (_name === 'contato') expect((await again.listContacts()).map((c) => c.unit).sort()).toEqual(['1', '101']);
    if (_name === 'encomenda') expect(again.list().map((p) => p.code).sort()).toEqual(['NEW1', 'OLD1']);
    if (_name === 'ajustes') expect(again.settings.retentionDays).toBe(101);
    expect(a.list().length).toBe(again.list().length);
  }, 30_000);

  it('assinatura (baixa) no meio: recifrada e legível com o PIN novo', async () => {
    const { db, a, b } = await twoSessions();
    const p = await a.receive(input('SIG1'));
    const count = injectDuringRekey(() => b.deliver([p.id], 'João', PNG), 1);
    await a.renewLocalMaster(PIN);
    vi.restoreAllMocks();
    expect(count()).toBe(1);
    const again = await reopen(db, PIN);
    const sigId = again.get(p.id)!.signatureId!;
    expect((await again.loadSignature(sigId)).size).toBe(PNG.byteLength);
  }, 30_000);

  it('mudança em toda tentativa: rejeita e o cabeçalho/chave antigos seguem valendo', async () => {
    const { db, a, b } = await twoSessions();
    await a.receive(input('KEEP1'));
    const header = await readVaultHeader(db);
    let k = 0;
    const count = injectDuringRekey(() => b.saveContact('', String(200 + ++k), [{ phone: PHONE }]), 5);
    await expect(a.renewLocalMaster(PIN)).rejects.toThrow('Os dados mudaram durante a operação. Tente de novo.');
    vi.restoreAllMocks();
    expect(count()).toBe(2);
    expect(await readVaultHeader(db)).toEqual(header);
    const again = await reopen(db, PIN);
    expect(again.list()).toHaveLength(1);
    await a.receive(input('KEEP2')); // a sessão segue com a chave antiga
  }, 30_000);
});
