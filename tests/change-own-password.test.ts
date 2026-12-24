import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLockedVault, type VaultHeaderV4 } from '../src/crypto/locks';
import { encryptJson, WrongPinError } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { staffContext } from '../src/db/contexts';
import { openDatabase, readApprovalLockout, readLockout, type Db } from '../src/db/database';
import { attemptLogin, readLoginIndex } from '../src/db/login-index';
import { Session } from '../src/db/session';
import { APPROVER_WRONG_TEXT } from '../src/db/staff-locks';
import { sealSyncConfig } from '../src/db/sync-store';
import { readStoredHeader, sealVaultEpoch, useMarkerStorage, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { UserError, VaultChangedError } from '../shared/errors.ts';
import { validSyncConfig } from './helpers/sync-config';

const C = passthroughCoordinator;
const NOW = () => 1_000_000;
// Depois de uma falha contada o bloqueio progressivo vale por um tempo: as conferências de entrada usam um relógio bem adiante.
const LATER = () => 9_000_000_000_000;
const ADMIN = 'Ponte de vidro 4829!';
const ADMIN_NEW = 'Sol de inverno 7301!';
const BETO_PW = 'Lua cheia 7301!';
const BETO_NEW = 'Rio manso 1928!';
let n = 0;

const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
beforeAll(() => {
  crypto.subtle.deriveKey = (async (algorithm: Pbkdf2Params, ...rest: unknown[]) =>
    (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm, ...rest)) as typeof crypto.subtle.deriveKey;
});
afterAll(() => {
  crypto.subtle.deriveKey = originalDeriveKey;
});
beforeEach(() => {
  const map = new Map<string, string>();
  useMarkerStorage({
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  } as Storage);
});
afterEach(() => useMarkerStorage(undefined));

const stamp = '2026-01-01T00:00:00.000Z';
const headerOf = async (db: Db) => (await readStoredHeader(db)) as VaultHeaderV4;
const USERS: Record<number, string> = { 1: 'ana', 2: 'beto', 3: 'caio' };

async function putPerson(db: Db, dataKey: CryptoKey, name: string, role: 'sindico' | 'subsindico' | 'porteiro', number: number, username: string) {
  const id = crypto.randomUUID();
  const rec = { id, name, role, number, active: true, updatedAt: stamp, username };
  await db.put('staff', { id, ...(await encryptJson(dataKey, rec, staffContext(id))) });
  return id;
}

/** Cofre v4 com Ana (síndica, 1) e, se `beto`, Beto (porteiro, 2) com senha; `caio`: subsíndico (3) com senha. */
async function world(opts: { beto?: boolean; caio?: boolean; sync?: boolean } = {}) {
  const db = await openDatabase(`own-${++n}`);
  const { header, keys } = await createLockedVault(1, ADMIN);
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  if (opts.sync) await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
  await putPerson(db, keys.data, 'Ana Souza', 'sindico', 1, 'ana');
  const caio = await putPerson(db, keys.data, 'Caio Reis', 'subsindico', 3, 'caio');
  const beto = await putPerson(db, keys.data, 'Beto Lima', 'porteiro', 2, 'beto');
  const open = async (lock: number, pin: string) => {
    const r = await attemptLogin(db, USERS[lock]!, pin, NOW, C);
    if (!r.ok) throw new Error('deveria abrir');
    return Session.open(db, r.key, C);
  };
  const ana = await open(1, ADMIN);
  await ana.receive({ code: 'OWN001', carrier: 'mercado_livre', block: '', unit: '302', recipientName: 'Maria' });
  if (opts.caio) await ana.createPersonPin(ADMIN, caio, ADMIN_NEW);
  if (opts.beto) await ana.createPersonPin(ADMIN, beto, BETO_PW);
  return { db, ana, open, ids: { caio, beto } };
}

describe('porteiro troca a própria senha com o síndico presente', () => {
  it('sem confirmação do síndico é recusado, e nada muda', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW)).rejects.toThrow(/síndico/);
    expect((await readLockout(db)).failures).toBe(0);
    expect((await attemptLogin(db, 'beto', BETO_PW, NOW, C)).ok).toBe(true);
  });

  it('senha do síndico errada conta no bloqueio e não grava; usuário que não é de administração tem a mesma resposta', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    const before = await headerOf(db);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: 'errada errada 12' } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    expect((await readLockout(db)).failures).toBe(1);
    // o próprio porteiro como "síndico", usuário desconhecido e a portaria: mesma mensagem, contam
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'beto', password: BETO_PW } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ninguem', password: ADMIN } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'portaria', password: ADMIN } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    expect((await readLockout(db)).failures).toBeGreaterThanOrEqual(4);
    expect((await headerOf(db)).locks).toEqual(before.locks);
  });

  it('a senha atual errada conta no bloqueio', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    await expect(beto.changeOwnPassword('errada errada 12', BETO_NEW, { approver: { username: 'ana', password: ADMIN } })).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(1);
    expect((await attemptLogin(db, 'beto', BETO_PW, LATER, C)).ok).toBe(true);
  });

  it('a mesma senha e a senha fraca são recusadas antes de contar tentativa', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    const approver = { username: 'ana', password: ADMIN };
    await expect(beto.changeOwnPassword(BETO_PW, BETO_PW, { approver })).rejects.toThrow(/diferente da atual/);
    await expect(beto.changeOwnPassword(BETO_PW, 'curta7', { approver })).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(0);
  });

  it('com o síndico: par novo, mesmo usuário e índice; a senha antiga deixa de abrir; dados seguem', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    const index = (await readLoginIndex(db))?.entries.map((e) => [e.lock]);
    const before = await headerOf(db);
    await beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: ADMIN } });
    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual(before.locks.map((l) => l.number));
    expect(after.locks.find((l) => l.number === 2)).not.toEqual(before.locks.find((l) => l.number === 2));
    expect(after.locks.find((l) => l.number === 1)).toEqual(before.locks.find((l) => l.number === 1));
    expect((await readLoginIndex(db))?.entries.map((e) => [e.lock])).toEqual(index);
    expect((await readLockout(db)).failures).toBe(0);

    const old = await attemptLogin(db, 'beto', BETO_PW, NOW, C);
    expect(old.ok).toBe(false);
    const fresh = await attemptLogin(db, 'beto', BETO_NEW, NOW, C);
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect((await Session.open(db, fresh.key, C)).list().map((p) => p.code)).toEqual(['OWN001']);
    // a senha antiga já não vale nem como "senha atual"
    await expect(beto.changeOwnPassword(BETO_PW, 'Outra senha 9921!', { approver: { username: 'ana', password: ADMIN } })).rejects.toThrow(/não confere/);
  });

  it('outra aba do mesmo usuário fica invalidada depois da troca', async () => {
    const { open } = await world({ beto: true });
    const a = await open(2, BETO_PW);
    const b = await open(2, BETO_PW);
    await a.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: ADMIN } });
    await expect(b.changeOwnPassword(BETO_PW, 'Outra senha 9921!', { approver: { username: 'ana', password: ADMIN } })).rejects.toBeInstanceOf(VaultChangedError);
    expect(b.isDisposed).toBe(true);
  });

  it('contador de confirmação separado: o acerto do porteiro zera o bloqueio global mas não ele; só o síndico zera', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    const wrong = { approver: { username: 'ana', password: 'errada errada 12' } };
    for (let i = 0; i < 4; i++) await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, wrong)).rejects.toThrow(APPROVER_WRONG_TEXT);
    expect((await beto.checkPin(BETO_PW)).ok).toBe(true); // a própria senha certa zera o global...
    expect((await readLockout(db)).failures).toBe(0);
    expect((await readApprovalLockout(db)).failures).toBe(4); // ...e não o de confirmação
    // usuário falso conta igual
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ninguem', password: 'errada errada 12' } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    expect((await readApprovalLockout(db)).failures).toBe(5);
    // atraso ativo: nem a senha certa do síndico passa, e nada é derivado nem gravado
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: ADMIN } })).rejects.toThrow(/Muitas tentativas/);
    expect((await attemptLogin(db, 'beto', BETO_NEW, LATER, C)).ok).toBe(false);
  });

  it('o acerto do síndico zera o contador de confirmação', async () => {
    const { db, open } = await world({ beto: true });
    const beto = await open(2, BETO_PW);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: 'errada errada 12' } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    await expect(beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: 'errada errada 13' } })).rejects.toThrow(APPROVER_WRONG_TEXT);
    expect((await readApprovalLockout(db)).failures).toBe(2);
    await beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'ana', password: ADMIN } });
    expect((await readApprovalLockout(db)).failures).toBe(0);
  });

  it('isOnlyLock: só com uma fechadura no cofre', async () => {
    const one = await world();
    expect(one.ana.isOnlyLock).toBe(true);
    const many = await world({ beto: true });
    expect(many.ana.isOnlyLock).toBe(false);
  });

  it('um subsíndico também confirma', async () => {
    const { db, open } = await world({ beto: true, caio: true });
    const beto = await open(2, BETO_PW);
    await beto.changeOwnPassword(BETO_PW, BETO_NEW, { approver: { username: 'caio', password: ADMIN_NEW } });
    expect((await attemptLogin(db, 'beto', BETO_NEW, NOW, C)).ok).toBe(true);
  });
});

describe('administrador troca a própria senha', () => {
  it('exige 12+ e recusa a mesma; a atual errada conta', async () => {
    const { db, ana } = await world();
    await expect(ana.changeOwnPassword(ADMIN, 'curta 12345')).rejects.toThrow(/12/);
    await expect(ana.changeOwnPassword(ADMIN, ADMIN)).rejects.toThrow(/diferente da atual/);
    expect((await readLockout(db)).failures).toBe(0);
    await expect(ana.changeOwnPassword('errada errada 12', ADMIN_NEW)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
  });

  it('única fechadura: âncora nova; a antiga não entra; com changeKey o M muda e os dados seguem legíveis', async () => {
    const { db, ana } = await world();
    await ana.changeOwnPassword(ADMIN, ADMIN_NEW);
    const mid = await headerOf(db);
    expect(mid.locks.map((l) => l.number)).toEqual([1]);
    expect((await attemptLogin(db, 'ana', ADMIN, LATER, C)).ok).toBe(false);
    const r = await attemptLogin(db, 'ana', ADMIN_NEW, LATER, C);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s2 = await Session.open(db, r.key, C);
    await s2.changeOwnPassword(ADMIN_NEW, 'Rio manso 77 azul!', { changeKey: true });
    const r2 = await attemptLogin(db, 'ana', 'Rio manso 77 azul!', LATER, C);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect((await Session.open(db, r2.key, C)).list().map((p) => p.code)).toEqual(['OWN001']);
  });

  it('com sync não troca a chave junto, só o cabeçalho', async () => {
    const synced = await world({ sync: true });
    await expect(synced.ana.changeOwnPassword(ADMIN, ADMIN_NEW, { changeKey: true })).rejects.toThrow(/sincroniza/);
    await synced.ana.changeOwnPassword(ADMIN, ADMIN_NEW);
    expect((await attemptLogin(synced.db, 'ana', ADMIN_NEW, LATER, C)).ok).toBe(true);
  });

  it('com outras fechaduras: changeAdminPin, só o changeKey é recusado e a do porteiro segue valendo', async () => {
    const many = await world({ beto: true });
    await expect(many.ana.changeOwnPassword(ADMIN, ADMIN_NEW, { changeKey: true })).rejects.toThrow(/única/);
    await many.ana.changeOwnPassword(ADMIN, ADMIN_NEW);
    const h = await headerOf(many.db);
    expect(h.locks.map((l) => l.number)).toEqual([1, 2]);
    expect((await attemptLogin(many.db, 'ana', ADMIN, LATER, C)).ok).toBe(false);
    expect((await attemptLogin(many.db, 'ana', ADMIN_NEW, LATER, C)).ok).toBe(true);
    expect((await attemptLogin(many.db, 'beto', BETO_PW, LATER, C)).ok).toBe(true); // a do porteiro segue valendo
  });
});
