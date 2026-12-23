import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { closeAdmin, createLockedVault, createSharedLockVault, openAdminLock, openVaultLock, promoteFromShared, type VaultHeaderV4 } from '../src/crypto/locks';
import { decryptBytes, WrongPinError } from '../src/crypto/vault';
import { parseBackup, restoreIntoLocked } from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { pkgContext, staffContext } from '../src/db/contexts';
import { openDatabase, readLockout, type Db } from '../src/db/database';
import { attemptLogin, readLoginIndex } from '../src/db/login-index';
import { Session } from '../src/db/session';
import { sealSyncConfig } from '../src/db/sync-store';
import { ADMIN_ONLY_TEXT } from '../src/db/vault-admin';
import { readStoredHeader, sealVaultEpoch, useMarkerStorage, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { encryptJson } from '../src/crypto/vault';
import { rosterProblems } from '../src/domain/lock-roster';
import { UserError, VaultChangedError, VaultKeyMismatchError } from '../src/errors';
import { validSyncConfig } from './helpers/sync-config';

const C = passthroughCoordinator;
const NOW = () => 1_000_000;
const ADMIN = 'Ponte de vidro 4829!';
const ADMIN2 = 'Sol de inverno 7301!';
const BETO_PW = 'Lua cheia 7301!';
const BETO_NEW = 'Rio manso 1928!';
const DANI_PW = 'Vento sul 5566!';
const SHARED = 'Chuva fina 519374!';
let n = 0;

// Poucas iterações (o cabeçalho continua dizendo 600 mil) e contagem de derivações para provar "sem PBKDF2".
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
let derivations = 0;
/** Roda uma vez, na próxima derivação PBKDF2 (simula outra aba mexendo no banco durante a derivação). */
let onNextDerive: (() => Promise<void>) | null = null;
beforeAll(() => {
  crypto.subtle.deriveKey = (async (algorithm: Pbkdf2Params, ...rest: unknown[]) => {
    if (algorithm.name === 'PBKDF2') {
      derivations++;
      const hook = onNextDerive;
      onNextDerive = null;
      if (hook) await hook();
    }
    return (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm, ...rest);
  }) as typeof crypto.subtle.deriveKey;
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
afterEach(() => {
  onNextDerive = null;
  useMarkerStorage(undefined);
});

const stamp = '2026-01-01T00:00:00.000Z';
const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });
const headerOf = async (db: Db) => (await readStoredHeader(db)) as VaultHeaderV4;

type Role = 'sindico' | 'subsindico' | 'porteiro';
async function putPerson(db: Db, dataKey: CryptoKey, name: string, role: Role, number: number, username?: string) {
  const id = crypto.randomUUID();
  const rec = { id, name, role, number, active: true, updatedAt: stamp, ...(username && { username }) };
  await db.put('staff', { id, ...(await encryptJson(dataKey, rec, staffContext(id))) });
  return id;
}

/**
 * Cofre v4: síndica Ana (1, administração). Equipe: Caio subsíndico (3), Beto porteiro (2), Dani porteiro (4), todos sem senha.
 * `zero`: a fechadura 0 convive (sem administração, senha da portaria). `sync`: aparelho sincronizando.
 */
async function world(opts: { zero?: boolean; sync?: boolean; sharedOnly?: boolean } = {}) {
  const db = await openDatabase(`person-${++n}`);
  let header: VaultHeaderV4;
  let keys;
  if (opts.sharedOnly) {
    ({ header, keys } = await createSharedLockVault(SHARED));
  } else if (opts.zero) {
    const base = await createSharedLockVault(SHARED);
    const a0 = await openAdminLock(base.header, 0, SHARED);
    try {
      header = await promoteFromShared(base.header, a0, SHARED, { number: 1, pin: ADMIN }, { newPin: 'Chuva 519374!' });
    } finally {
      closeAdmin(a0);
    }
    keys = base.keys;
  } else {
    ({ header, keys } = await createLockedVault(1, ADMIN));
  }
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  if (opts.sync) await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
  const ana = await putPerson(db, keys.data, 'Ana Souza', 'sindico', 1, 'ana');
  const caio = await putPerson(db, keys.data, 'Caio Reis', 'subsindico', 3, 'caio');
  const beto = await putPerson(db, keys.data, 'Beto Lima', 'porteiro', 2, 'beto');
  const dani = await putPerson(db, keys.data, 'Dani Alves', 'porteiro', 4, 'dani');
  const open = async (lock: number, pin: string) => {
    if (opts.sharedOnly) lock = 0;
    const r = await attemptLogin(db, lock === 0 ? 'portaria' : ({ 1: 'ana', 2: 'beto', 3: 'caio', 4: 'dani' } as Record<number, string>)[lock]!, pin, NOW, C);
    if (!r.ok) throw new Error('deveria abrir');
    return Session.open(db, r.key, C);
  };
  const admin = await open(opts.sharedOnly ? 0 : 1, opts.sharedOnly ? SHARED : ADMIN);
  if (opts.sharedOnly) await admin.setOperator('Zeca');
  await admin.receive(input('PRM001'));
  return { db, keys, admin, open, ids: { ana, caio, beto, dani } };
}

async function rosterOk(db: Db, s: Session) {
  const h = await headerOf(db);
  return rosterProblems(await s.listStaff(), h.locks.map((l) => ({ number: l.number, admin: l.wrappedSigning !== undefined })));
}

describe('criar a senha de uma pessoa', () => {
  it('porteiro: regra comum (8+); entra por usuário e senha depois de bloquear; índice gravado na transação', async () => {
    const { db, admin, ids, open } = await world();
    await expect(admin.createPersonPin(ADMIN, ids.beto, 'curta7')).rejects.toThrow(/8/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1]);
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    const h = await headerOf(db);
    expect(h.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([[1, true], [2, false]]);
    expect(await rosterOk(db, admin)).toEqual([]);
    expect((await readLoginIndex(db))?.entries.map((e) => e.lock)).toEqual([1, 2]); // quem tem fechadura e usuário
    admin.dispose();

    const beto = await open(2, BETO_PW);
    expect(beto.lockNumber).toBe(2);
    expect(beto.operator).toBe('Beto Lima');
    expect(beto.list().map((p) => p.code)).toEqual(['PRM001']);
    // a senha errada não entra
    expect((await attemptLogin(db, 'beto', 'senha errada 123', NOW, C)).ok).toBe(false);
  });

  it('síndico/subsíndico: fechadura de administração, 12+', async () => {
    const { db, admin, ids } = await world();
    await expect(admin.createPersonPin(ADMIN, ids.caio, 'lua cheia 1')).rejects.toThrow(/12/);
    await admin.createPersonPin(ADMIN, ids.caio, ADMIN2);
    const h = await headerOf(db);
    expect(h.locks.find((l) => l.number === 3)?.wrappedSigning).toBeDefined();
    expect(await rosterOk(db, admin)).toEqual([]);
    await expect(admin.createPersonPin(ADMIN, ids.caio, ADMIN2)).rejects.toThrow(/já tem senha/);
  });

  it('com a 0 convivendo (sem administração) também cria; senha da administração errada conta no bloqueio', async () => {
    const { db, admin, ids } = await world({ zero: true });
    await expect(admin.createPersonPin('errada errada 12', ids.beto, BETO_PW)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0, 1, 2]);
  });

  it('pessoa sem usuário, inexistente ou já com senha é recusada antes de derivar', async () => {
    const { db, admin, ids, keys } = await world();
    const semUsuario = await putPerson(db, keys.data, 'Eva Sem', 'porteiro', 5);
    const before = derivations;
    await expect(admin.createPersonPin(ADMIN, semUsuario, BETO_PW)).rejects.toThrow(/usuário/);
    await expect(admin.createPersonPin(ADMIN, 'nao-existe', BETO_PW)).rejects.toThrow(/não encontrada/);
    await expect(admin.createPersonPin(ADMIN, ids.ana, ADMIN2)).rejects.toThrow(/já tem senha/);
    expect(derivations).toBe(before);
    expect((await readLockout(db)).failures).toBe(0);
  });

  it('não-administrador é recusado sem derivar e sem contar tentativa', async () => {
    const { db, admin, ids, open } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    const beto = await open(2, BETO_PW);
    const before = derivations;
    await expect(beto.createPersonPin(BETO_PW, ids.dani, DANI_PW)).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(beto.resetPersonPin(BETO_PW, ids.beto, BETO_NEW)).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(beto.removePersonPin(BETO_PW, ids.beto)).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(beto.removeStaff(ids.beto, BETO_PW)).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(beto.retireSharedPin(BETO_PW)).rejects.toThrow(ADMIN_ONLY_TEXT);
    expect(derivations).toBe(before);
    expect((await readLockout(db)).failures).toBe(0);
  });
});

describe('redefinir a senha', () => {
  it('par novo para o porteiro; a antiga deixa de abrir; administrador é recusado', async () => {
    const { db, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await admin.createPersonPin(ADMIN, ids.caio, ADMIN2);
    const keyId = (await headerOf(db)).keyId;
    await admin.resetPersonPin(ADMIN, ids.beto, BETO_NEW);
    const h = await headerOf(db);
    expect(Array.from(h.keyId)).toEqual(Array.from(keyId)); // M igual: nada recifrado
    await expect(openVaultLock(h, 2, BETO_PW)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(h, 2, BETO_NEW)).resolves.toBeDefined();
    await expect(admin.resetPersonPin(ADMIN, ids.caio, 'outra frase 99887')).rejects.toThrow(/Saída de administrador/);
    await expect(admin.resetPersonPin(ADMIN, ids.dani, BETO_NEW)).rejects.toThrow(/ainda não tem senha/);
  });
});

describe('remover a senha e a pessoa', () => {
  it('recusa a própria, a última administração e fechadura de administração', async () => {
    const { admin, ids } = await world();
    await expect(admin.removePersonPin(ADMIN, ids.ana)).rejects.toThrow(/último administrador/);
    await admin.createPersonPin(ADMIN, ids.caio, ADMIN2);
    await expect(admin.removePersonPin(ADMIN, ids.caio)).rejects.toThrow(/Saída de administrador/);
    await expect(admin.removePersonPin(ADMIN, ids.ana)).rejects.toThrow(/própria/);
    await expect(admin.removeStaff(ids.caio, ADMIN)).rejects.toThrow(/Saída de administrador/);
    await expect(admin.removePersonPin(ADMIN, ids.dani)).rejects.toThrow(/não tem senha/);
  });

  it('removeStaff de quem tem senha pede a senha do administrador', async () => {
    const { admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await expect(admin.removeStaff(ids.beto)).rejects.toThrow(/senha/);
    expect((await admin.listStaff()).some((p) => p.id === ids.beto)).toBe(true);
  });

  it('removeStaff com troca de chave: M novo, dados recifrados, registro e índice sem a pessoa, ela não entra mais', async () => {
    const { db, keys, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await admin.createPersonPin(ADMIN, ids.dani, DANI_PW);
    const before = await headerOf(db);
    await admin.removeStaff(ids.beto, ADMIN); // padrão: sem sync e sem a 0, troca a chave

    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual([1, 4]);
    expect(Array.from(after.keyId)).not.toEqual(Array.from(before.keyId));
    const stored = (await db.getAll('packages'))[0]!;
    await expect(decryptBytes(keys.data, stored, pkgContext(stored.id))).rejects.toBeDefined(); // M antigo não lê dado novo
    expect((await admin.listStaff()).some((p) => p.id === ids.beto)).toBe(false);
    expect(await db.get('staff', ids.beto)).toBeUndefined();
    expect((await readLoginIndex(db))?.entries.map((e) => e.lock)).toEqual([1, 4]);
    expect(await rosterOk(db, admin)).toEqual([]);
    expect(admin.list().map((p) => p.code)).toEqual(['PRM001']); // a sessão do administrador segue lendo

    const r = await attemptLogin(db, 'beto', BETO_PW, NOW, C);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('wrong');
    await expect(openVaultLock(after, 2, BETO_PW)).rejects.toBeInstanceOf(WrongPinError);
    // quem fica entra e vê os dados
    const dani = await attemptLogin(db, 'dani', DANI_PW, NOW, C);
    expect(dani.ok).toBe(true);
  });

  it('removePersonPin mantém a pessoa na equipe, sem senha', async () => {
    const { db, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await admin.removePersonPin(ADMIN, ids.beto);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1]);
    expect((await admin.listStaff()).some((p) => p.id === ids.beto && p.active)).toBe(true);
    expect((await readLoginIndex(db))?.entries.map((e) => e.lock)).toEqual([1]);
    expect((await admin.staffWithoutPin()).map((p) => p.name)).toContain('Beto Lima');
  });

  it('falha forçada na troca de chave deixa fechadura, pessoa e dados como estavam', async () => {
    const { db, keys, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    const before = await headerOf(db);
    // Registro auxiliar que não autentica: a recifragem recusa (VaultKeyMismatchError) antes de gravar qualquer coisa.
    await db.put('meta', { id: 'quarantine:x', iv: new Uint8Array(12), data: new Uint8Array(32).buffer } as never, 'quarantine:x');
    await expect(admin.removeStaff(ids.beto, ADMIN)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    const after = await headerOf(db);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
    expect(after.locks.map((l) => l.number)).toEqual([1, 2]);
    expect(await db.get('staff', ids.beto)).toBeDefined();
    const stored = (await db.getAll('packages'))[0]!;
    await expect(decryptBytes(keys.data, stored, pkgContext(stored.id))).resolves.toBeDefined();
    expect((await attemptLogin(db, 'beto', BETO_PW, NOW, C)).ok).toBe(true);
  });

  it('com sync a troca de chave fica indisponível; sem pedir, só o cabeçalho muda', async () => {
    const { db, admin, ids } = await world({ sync: true });
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await expect(admin.removePersonPin(ADMIN, ids.beto, { changeKey: true })).rejects.toThrow(/chave do condomínio/);
    const before = await headerOf(db);
    await admin.removeStaff(ids.beto, ADMIN);
    const after = await headerOf(db);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
    expect(after.locks.map((l) => l.number)).toEqual([1]);
    expect(await db.get('staff', ids.beto)).toBeUndefined();
  });

  it('com a 0 convivendo a troca de chave é recusada (R10); a remoção simples funciona', async () => {
    const { db, admin, ids } = await world({ zero: true });
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await expect(admin.removePersonPin(ADMIN, ids.beto, { changeKey: true })).rejects.toThrow(/portaria/);
    const before = await headerOf(db);
    await admin.removePersonPin(ADMIN, ids.beto);
    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual([0, 1]);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
  });
});

describe('aposentar a senha da portaria', () => {
  it('sem sync: tira a 0, M novo, a senha antiga não abre e lista quem ficou sem senha', async () => {
    const { db, keys, admin, ids } = await world({ zero: true });
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    expect(await admin.canRetireSharedPin()).toBe(true);
    const before = await headerOf(db);
    const without = await admin.retireSharedPin(ADMIN);
    expect(without.map((p) => p.name).sort()).toEqual(['Caio Reis', 'Dani Alves']);
    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual([1, 2]);
    expect(Array.from(after.keyId)).not.toEqual(Array.from(before.keyId));
    const stored = (await db.getAll('packages'))[0]!;
    await expect(decryptBytes(keys.data, stored, pkgContext(stored.id))).rejects.toBeDefined();
    expect((await attemptLogin(db, 'portaria', 'Chuva 519374!', NOW, C)).ok).toBe(false);
    expect((await attemptLogin(db, 'beto', BETO_PW, NOW, C)).ok).toBe(true);
    expect(await admin.canRetireSharedPin()).toBe(false);
    await expect(admin.retireSharedPin(ADMIN)).rejects.toThrow(/já foi aposentada/);
    expect(await rosterOk(db, admin)).toEqual([]);
  });

  it('com sync só muda o cabeçalho', async () => {
    const { db, admin } = await world({ zero: true, sync: true });
    const before = await headerOf(db);
    await admin.retireSharedPin(ADMIN);
    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual([1]);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
  });
});

describe('corridas e conferências do commit', () => {
  it('createPersonPin é recusado enquanto a 0 ainda é de administração', async () => {
    const { db, admin, ids } = await world({ sharedOnly: true });
    await expect(admin.createPersonPin(SHARED, ids.beto, BETO_PW)).rejects.toThrow(/acesso do síndico/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
  });

  it('outra sessão do mesmo usuário fica invalidada depois da primeira operação (CHANGED/VaultChanged), sem gravar', async () => {
    const { db, admin, open, ids } = await world();
    const outra = await open(1, ADMIN);
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    await expect(outra.createPersonPin(ADMIN, ids.dani, DANI_PW)).rejects.toBeInstanceOf(VaultChangedError);
    expect(outra.isDisposed).toBe(true);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1, 2]);
  });

  it('a equipe muda entre o plano e o commit: recusa sem gravar', async () => {
    const { db, keys, admin, ids } = await world();
    onNextDerive = async () => {
      await putPerson(db, keys.data, 'Eva Nova', 'porteiro', 9, 'eva');
    };
    await expect(admin.createPersonPin(ADMIN, ids.beto, BETO_PW)).rejects.toThrow(/mudaram/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1]);
  });

  it('clique duplo: duas criações em paralelo, só uma grava', async () => {
    const { db, admin, ids } = await world();
    const r = await Promise.allSettled([admin.createPersonPin(ADMIN, ids.beto, BETO_PW), admin.createPersonPin(ADMIN, ids.beto, BETO_PW)]);
    expect(r.filter((x) => x.status === 'fulfilled').length).toBe(1);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1, 2]);
  });

  it('com sync: porteiro precisa de 8+ e cria só o cabeçalho', async () => {
    const { db, admin, ids } = await world({ sync: true });
    await expect(admin.createPersonPin(ADMIN, ids.beto, 'curta7')).rejects.toBeInstanceOf(UserError);
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1, 2]);
  });

  it('rosterProblems falha no commit: papel que não combina com a fechadura existente', async () => {
    const { db, keys, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    const rec = { id: ids.beto, name: 'Beto Lima', role: 'subsindico', number: 2, active: true, updatedAt: stamp, username: 'beto' };
    await db.put('staff', { id: ids.beto, ...(await encryptJson(keys.data, rec, staffContext(ids.beto))) });
    await expect(admin.createPersonPin(ADMIN, ids.dani, DANI_PW)).rejects.toThrow(/não combina/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([1, 2]);
  });

  it('senha de administrador errada em removePersonPin e retireSharedPin conta no bloqueio', async () => {
    const a = await world();
    await a.admin.createPersonPin(ADMIN, a.ids.beto, BETO_PW);
    await expect(a.admin.removePersonPin('errada errada 12', a.ids.beto)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(a.db)).failures).toBe(1);
    const b = await world({ zero: true });
    await expect(b.admin.retireSharedPin('errada errada 12')).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(b.db)).failures).toBe(1);
    expect((await headerOf(b.db)).locks.map((l) => l.number)).toEqual([0, 1]);
  });

  it('retireSharedPin: com sync a troca pedida é recusada; sem pedir a troca, a chave fica', async () => {
    const a = await world({ zero: true, sync: true });
    await expect(a.admin.retireSharedPin(ADMIN, { changeKey: true })).rejects.toThrow(/chave do condomínio/);
    expect((await headerOf(a.db)).locks.map((l) => l.number)).toEqual([0, 1]);
    const b = await world({ zero: true });
    const before = await headerOf(b.db);
    await b.admin.retireSharedPin(ADMIN, { changeKey: false });
    const after = await headerOf(b.db);
    expect(after.locks.map((l) => l.number)).toEqual([1]);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
  });
});

describe('restoreIntoLocked e a lista da equipe (D10)', () => {
  async function source(betoRole: Role, betoUser: string) {
    const db = await openDatabase(`person-src-${++n}`);
    const { header, keys } = await createLockedVault(1, ADMIN2);
    await db.put('meta', header, 'vault');
    await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
    await putPerson(db, keys.data, 'Ana Souza', 'sindico', 1, 'ana');
    await putPerson(db, keys.data, 'Beto Outro', betoRole, 2, betoUser);
    const r = await attemptLogin(db, 'ana', ADMIN2, NOW, C);
    if (!r.ok) throw new Error('deveria abrir');
    const s = await Session.open(db, r.key, C);
    const blob = await s.backup(ADMIN2);
    return parseBackup(await blob.text());
  }

  it('pessoa do backup no mesmo número com papel de administração: a atual vence', async () => {
    const backup = await source('subsindico', 'beto'); // antes: o marcador de epoch é do aparelho todo
    const { db, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    admin.dispose();
    await restoreIntoLocked(db, backup, ADMIN2, { number: 1, pin: ADMIN, username: 'ana' }, C);
    const r = await attemptLogin(db, 'ana', ADMIN, NOW, C);
    if (!r.ok) throw new Error('deveria abrir');
    const s = await Session.open(db, r.key, C);
    const beto = (await s.listStaff()).find((p) => p.number === 2)!;
    expect(beto.role).toBe('porteiro');
    expect(beto.name).toBe('Beto Lima');
    expect(beto.id).toBe(ids.beto);
    expect(await rosterOk(db, s)).toEqual([]);
    expect((await readLoginIndex(db))?.entries.map((e) => e.lock)).toEqual([1, 2]);
    expect((await attemptLogin(db, 'beto', BETO_PW, NOW, C)).ok).toBe(true);
  });

  it('pessoa do backup no mesmo número com outro usuário: recusa sem apagar nada', async () => {
    const backup = await source('porteiro', 'zeca');
    const { db, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    admin.dispose();
    await expect(restoreIntoLocked(db, backup, ADMIN2, { number: 1, pin: ADMIN, username: 'ana' }, C)).rejects.toBeInstanceOf(UserError);
    expect(await db.get('staff', ids.beto)).toBeDefined();
    expect((await db.getAll('staff')).length).toBe(4);
  });

  it('dono atual sem usuário: o usuário do backup é copiado e o índice passa a achá-lo', async () => {
    const backup = await source('porteiro', 'beto');
    const { db, keys, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.beto, BETO_PW);
    const semUsuario = { id: ids.beto, name: 'Beto Lima', role: 'porteiro', number: 2, active: true, updatedAt: stamp };
    await db.put('staff', { id: ids.beto, ...(await encryptJson(keys.data, semUsuario, staffContext(ids.beto))) });
    admin.dispose();
    await restoreIntoLocked(db, backup, ADMIN2, { number: 1, pin: ADMIN, username: 'ana' }, C);
    const r = await attemptLogin(db, 'beto', BETO_PW, NOW, C);
    expect(r.ok).toBe(true);
    expect((await readLoginIndex(db))?.entries.map((e) => e.lock)).toEqual([1, 2]);
  });

  it('fechadura sem pessoa no backup nem no aparelho: recusa sem apagar', async () => {
    const backup = await source('porteiro', 'beto');
    const { db, admin, ids } = await world();
    await admin.createPersonPin(ADMIN, ids.dani, DANI_PW); // fechadura 4: o backup não tem o número 4
    admin.dispose();
    await expect(restoreIntoLocked(db, backup, ADMIN2, { number: 1, pin: ADMIN, username: 'ana' }, C)).rejects.toThrow(/não tem os usuários/);
    expect(await db.get('staff', ids.dani)).toBeDefined();
  });
});
