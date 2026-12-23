import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSharedLockVault, openVaultLock, unwrapLockMasterBytes, type VaultHeaderV4 } from '../src/crypto/locks';
import { decryptBytes, WrongPinError } from '../src/crypto/vault';
import { backupAdmins, parseBackup, restoreBackup } from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, readLockout, type Db } from '../src/db/database';
import { attemptLogin, readLoginIndex } from '../src/db/login-index';
import { attemptPin } from '../src/db/pin';
import { initializeVault, Session } from '../src/db/session';
import { sealSyncConfig } from '../src/db/sync-store';
import { pkgContext } from '../src/db/contexts';
import { readStoredHeader, useMarkerStorage, vaultV4MarkerEpoch, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { UserError, VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../src/errors';
import { validSyncConfig } from './helpers/sync-config';

const C = passthroughCoordinator;
const SHARED = 'Girassol azul 42!';
const SHARED_NEW = 'Lua cheia 7301!';
const SINDICO_PW = 'Ponte de vidro 4829!';
const NOW = () => 1_000_000;
let n = 0;

// Poucas iterações só aqui; o cabeçalho continua dizendo 600 mil (produção).
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
beforeAll(() => {
  crypto.subtle.deriveKey = ((algorithm: Pbkdf2Params, ...rest: unknown[]) =>
    (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(
      algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm,
      ...rest,
    )) as typeof crypto.subtle.deriveKey;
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
  useMarkerStorage(undefined);
  vi.restoreAllMocks();
});

const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });
const NEW_PERSON = { name: 'Ana Síndica', username: 'ana.sindica' };

async function device(opts: { sync?: boolean } = {}) {
  const db = await openDatabase(`promote-${++n}`);
  const keys = await initializeVault(db, SHARED, C);
  if (opts.sync) await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
  const session = await Session.open(db, keys, C);
  await session.setOperator('Zeca');
  await session.receive(input('PRM001'));
  return { db, keys, session };
}

const headerOf = async (db: Db) => (await readStoredHeader(db)) as VaultHeaderV4;

async function loginAs(db: Db, user: string, pw: string) {
  const r = await attemptLogin(db, user, pw, NOW, C);
  if (!r.ok) throw new Error('deveria abrir');
  return Session.open(db, r.key, C);
}

describe('promoteSindico', () => {
  it('sem sync: M novo, tudo decifra, a senha antiga da 0 não abre mais, canário e marcador sobem', async () => {
    const { db, keys, session } = await device();
    const before = await headerOf(db);
    const epochBefore = vaultV4MarkerEpoch()!;
    expect(session.isSharedAdmin).toBe(true);
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);

    const after = await headerOf(db);
    expect(after.locks.map((l) => l.number)).toEqual([1]);
    expect(after.locks[0]!.wrappedSigning).toBeDefined();
    expect(Array.from(after.keyId)).not.toEqual(Array.from(before.keyId)); // M novo
    expect(vaultV4MarkerEpoch()!).toBeGreaterThan(epochBefore);
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeDefined();
    // o M antigo não lê dado novo
    const stored = (await db.getAll('packages'))[0]!;
    await expect(decryptBytes(keys.data, stored, pkgContext(stored.id))).rejects.toBeDefined();
    // a senha antiga da 0 não abre nada
    await expect(openVaultLock(after, 0, SHARED)).rejects.toBeInstanceOf(WrongPinError);
    expect((await attemptLogin(db, 'portaria', SHARED, NOW, C)).ok).toBe(false);

    // o síndico entra por usuário + senha, vê os dados e a pessoa foi criada
    session.dispose();
    const s = await loginAs(db, 'ANA.sindica', SINDICO_PW);
    expect(s.lockNumber).toBe(1);
    expect(s.operator).toBe('Ana Síndica');
    expect(s.list().map((p) => p.code)).toEqual(['PRM001']);
    const staff = await s.listStaff();
    expect(staff.map((p) => [p.name, p.role, p.number, p.username])).toEqual([['Ana Síndica', 'sindico', 1, 'ana.sindica']]);
    expect((await readLoginIndex(db))?.entries.length).toBe(1);
    expect(s.isSharedAdmin).toBe(false);
  });

  it('com sync: só o cabeçalho, M do condomínio igual, dados intactos', async () => {
    const { db, keys, session } = await device({ sync: true });
    const before = await headerOf(db);
    const packBefore = JSON.stringify(Array.from(new Uint8Array((await db.getAll('packages'))[0]!.data)));
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);
    const after = await headerOf(db);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
    expect(after.locks.map((l) => l.number)).toEqual([1]);
    expect(JSON.stringify(Array.from(new Uint8Array((await db.getAll('packages'))[0]!.data)))).toBe(packBefore); // nada recifrado
    const stored = (await db.getAll('packages'))[0]!;
    await expect(decryptBytes(keys.data, stored, pkgContext(stored.id))).resolves.toBeDefined();
    session.dispose();
    const s = await loginAs(db, 'ana.sindica', SINDICO_PW);
    expect(s.list().map((p) => p.code)).toEqual(['PRM001']);
    expect(s.syncEnabled).toBe(true);
  });

  it('mantendo a 0: a senha nova abre a 0 sem administração e a renovação de chave é recusada', async () => {
    const { db, session } = await device();
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW, { newPin: SHARED_NEW });
    const h = await headerOf(db);
    expect(h.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([[0, false], [1, true]]);
    expect((await attemptPin(db, SHARED, NOW, C, { lock: 0 })).ok).toBe(false); // a antiga não abre
    session.dispose();
    const shared = await attemptPin(db, SHARED_NEW, NOW, C, { lock: 0 });
    if (!shared.ok) throw new Error('deveria abrir');
    const s0 = await Session.open(db, shared.key, C);
    expect(s0.lockNumber).toBe(0);
    expect(s0.isAdminLock).toBe(false);
    await expect(s0.saveStaff({ name: 'Bia', role: 'porteiro', number: 2 })).rejects.toBeInstanceOf(UserError);
    s0.dispose();
    const s1 = await loginAs(db, 'ana.sindica', SINDICO_PW);
    await expect(s1.renewLocalMaster(SINDICO_PW)).rejects.toThrow(/compartilhad/);
    // senha nova da portaria precisa ser diferente
    const d2 = await device();
    await expect(d2.session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW, { newPin: SHARED })).rejects.toBeInstanceOf(UserError);
    await expect(d2.session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW, { newPin: 'curta1' })).rejects.toBeInstanceOf(UserError);
  });

  it('com sync, mantendo a 0: a senha nova da portaria também é validada e o M continua o do condomínio', async () => {
    const { db, session } = await device({ sync: true });
    const before = await headerOf(db);
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW, { newPin: 'curta1' })).rejects.toBeInstanceOf(UserError);
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW, { newPin: SHARED_NEW });
    const after = await headerOf(db);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
    expect(after.locks.map((l) => l.number)).toEqual([0, 1]);
  });

  it('pessoa existente (síndico da equipe, sem usuário) recebe o usuário na mesma transação', async () => {
    const { db, session } = await device();
    const bia = await session.saveStaff({ name: 'Bia Lima', role: 'sindico', number: 7 });
    await expect(session.promoteSindico(SHARED, { staffId: bia.id }, SINDICO_PW)).rejects.toThrow(/usuário/i);
    await session.promoteSindico(SHARED, { staffId: bia.id, username: 'Bia.Lima' }, SINDICO_PW);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([7]);
    const s = await loginAs(db, 'bia.lima', SINDICO_PW);
    expect(s.operator).toBe('Bia Lima');
    expect(s.staffId).toBe(bia.id);
  });

  it('recusa quem não é síndico, senha curta, fácil ou igual à da portaria, sem contar tentativa', async () => {
    const { db, session } = await device();
    const por = await session.saveStaff({ name: 'Caio', role: 'porteiro', number: 3, username: 'caio.p' });
    await expect(session.promoteSindico(SHARED, { staffId: por.id }, SINDICO_PW)).rejects.toBeInstanceOf(UserError);
    await expect(session.promoteSindico(SHARED, NEW_PERSON, 'curta')).rejects.toBeInstanceOf(UserError);
    await expect(session.promoteSindico(SHARED, NEW_PERSON, 'Aaaaaaaaaaaa 7!')).rejects.toBeInstanceOf(UserError);
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SHARED)).rejects.toBeInstanceOf(UserError);
    await expect(session.promoteSindico(SHARED, { name: 'Dani', username: 'admin' }, SINDICO_PW)).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(0);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
  });

  it('senha da portaria errada conta no bloqueio global e nada é gravado', async () => {
    const { db, session } = await device();
    await expect(session.promoteSindico('senha errada 99', NEW_PERSON, SINDICO_PW)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
    expect(await session.listStaff()).toEqual([]);
  });

  it('falha no meio da gravação: nem cabeçalho, nem pessoa, nem índice', async () => {
    for (const sync of [false, true]) {
      const { db, session } = await device({ sync });
      const headerBefore = await headerOf(db);
      const real = IDBObjectStore.prototype.put;
      const failing = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
        if (args[1] === 'login-index') throw new Error('falha simulada');
        return real.apply(this, args);
      });
      await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW)).rejects.toThrow('falha simulada');
      failing.mockRestore();
      expect((await headerOf(db)).locks.map((l) => l.number)).toEqual(headerBefore.locks.map((l) => l.number));
      expect(Array.from((await headerOf(db)).keyId)).toEqual(Array.from(headerBefore.keyId));
      expect(await db.count('staff')).toBe(0);
      expect(await readLoginIndex(db)).toBeNull();
      expect((await attemptPin(db, SHARED, NOW, C, { lock: 0 })).ok).toBe(true); // a senha da portaria continua valendo
    }
  });

  it('cabeçalho trocado no meio da derivação: recusa e não grava', async () => {
    const { db, session } = await device();
    const other = await createSharedLockVault('Outro segredo 8812!');
    const real = crypto.subtle.deriveKey;
    let hit = false;
    crypto.subtle.deriveKey = ((...a: Parameters<typeof real>) => {
      if (!hit) {
        hit = true;
        return db.put('meta', other.header, 'vault').then(() => real.apply(crypto.subtle, a));
      }
      return real.apply(crypto.subtle, a);
    }) as typeof real;
    try {
      await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW)).rejects.toSatisfy((e: unknown) => e instanceof VaultChangedError || e instanceof UserError);
    } finally {
      crypto.subtle.deriveKey = real;
    }
    expect(await db.count('staff')).toBe(0);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
  });

  it('troca de chave pendente: recusa antes de qualquer derivação', async () => {
    const { db, session } = await device();
    await db.put('meta', { v: 1 } as never, 'pending-rotation');
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW)).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(0);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
  });

  it('depois de promovido, não há mais o que promover', async () => {
    const { session } = await device();
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);
    expect(session.isSharedAdmin).toBe(false);
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW)).rejects.toBeInstanceOf(UserError);
  });
});

describe('restauração em aparelho vazio com síndico (D4)', () => {
  /** Backup de um aparelho com equipe: síndica (com usuário), subsíndico (sem usuário) e porteiro. */
  async function backupWithStaff() {
    const { session } = await device();
    const sind = await session.saveStaff({ name: 'Ana Souza', role: 'sindico', number: 1, username: 'ana.souza' });
    const sub = await session.saveStaff({ name: 'Davi Reis', role: 'subsindico', number: 2 });
    const por = await session.saveStaff({ name: 'Caio Porteiro', role: 'porteiro', number: 3 });
    const text = await (await session.backup(SHARED)).text();
    return { text, sind, sub, por };
  }
  const empty = () => openDatabase(`promote-r-${++n}`);

  it('cria só a fechadura do síndico (sem a 0); ele entra por usuário e senha e os dados estão lá', async () => {
    const { text, sind } = await backupWithStaff();
    const db = await empty();
    const keys = await restoreBackup(db, parseBackup(text), SHARED, C, { v4: { username: 'Ana.Souza', password: SINDICO_PW, staffId: sind.id } });
    const h = await headerOf(db);
    expect(h.locks.map((l) => l.number)).toEqual([1]);
    expect(h.locks[0]!.wrappedSigning).toBeDefined();
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeDefined();
    expect((await readLoginIndex(db))?.entries.length).toBe(1);
    const s = await Session.open(db, keys, C);
    expect(s.lockNumber).toBe(1);
    expect(s.operator).toBe('Ana Souza');
    expect(s.list().map((p) => p.code)).toEqual(['PRM001']);
    s.dispose();
    expect((await attemptLogin(db, 'portaria', SHARED, NOW, C)).ok).toBe(false);
    expect((await attemptLogin(db, 'ana.souza', SHARED, NOW, C)).ok).toBe(false); // a senha do backup não entra
    await expect(loginAs(db, 'ana.souza', SINDICO_PW)).resolves.toBeDefined();
  });

  it('backup sem usuário: o síndico define o usuário ali; lista os síndicos/subsíndicos do backup', async () => {
    const { text, sub } = await backupWithStaff();
    const admins = await backupAdmins(parseBackup(text), SHARED);
    expect(admins.map((p) => p.name).sort()).toEqual(['Ana Souza', 'Davi Reis']);
    const db = await empty();
    const keys = await restoreBackup(db, parseBackup(text), SHARED, C, { v4: { username: 'davi.reis', password: SINDICO_PW, staffId: sub.id } });
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([2]);
    const s = await Session.open(db, keys, C);
    expect(s.operator).toBe('Davi Reis');
    const rec = (await s.listStaff()).find((p) => p.id === sub.id)!;
    expect(rec.username).toBe('davi.reis');
  });

  it('pessoa nova: criada com papel síndico, número livre e usuário, na mesma transação', async () => {
    const { text } = await backupWithStaff();
    const db = await empty();
    const keys = await restoreBackup(db, parseBackup(text), SHARED, C, { v4: { username: 'eva.nova', password: SINDICO_PW, newStaffName: 'Eva Nova' } });
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([4]);
    const s = await Session.open(db, keys, C);
    expect(s.operator).toBe('Eva Nova');
    const staff = await s.listStaff();
    expect(staff.find((p) => p.name === 'Eva Nova')).toMatchObject({ role: 'sindico', number: 4, username: 'eva.nova', active: true });
    expect(staff.length).toBe(4);
  });

  it('recusa sem apagar nada: senha igual à do backup, senha curta, pessoa sem papel de administração, usuário repetido', async () => {
    const { text, sind, por } = await backupWithStaff();
    const db = await empty();
    const go = (v4: Parameters<typeof restoreBackup>[4] & object) => restoreBackup(db, parseBackup(text), SHARED, C, v4);
    await expect(go({ v4: { username: 'ana.souza', password: SHARED, staffId: sind.id } })).rejects.toThrow(/diferente da senha do backup/);
    await expect(go({ v4: { username: 'ana.souza', password: 'curta', staffId: sind.id } })).rejects.toBeInstanceOf(UserError);
    await expect(go({ v4: { username: 'caio.p', password: SINDICO_PW, staffId: por.id } })).rejects.toBeInstanceOf(UserError);
    await expect(go({ v4: { username: 'ana.souza', password: SINDICO_PW, newStaffName: 'Eva Nova' } })).rejects.toBeInstanceOf(UserError); // usuário já é da Ana
    await expect(go({ v4: { username: 'outro.nome', password: SINDICO_PW, staffId: sind.id } })).rejects.toBeInstanceOf(UserError); // não é o usuário dela
    await expect(go({ v4: { username: 'x.y.z', password: SINDICO_PW } })).rejects.toBeInstanceOf(UserError); // ninguém escolhido
    expect(await readStoredHeader(db)).toBeUndefined();
    expect(await db.count('packages')).toBe(0);
  });

  it('com cofre já gravado, o caminho de aparelho vazio recusa', async () => {
    const { text, sind } = await backupWithStaff();
    const db = await empty();
    await restoreBackup(db, parseBackup(text), SHARED, C, { v4: { username: 'ana.souza', password: SINDICO_PW, staffId: sind.id } });
    await expect(restoreBackup(db, parseBackup(text), SHARED, C, { v4: { username: 'ana.souza', password: SINDICO_PW, staffId: sind.id } })).rejects.toBeInstanceOf(UserError);
  });
});

describe('promoteSindico: encerramento da sessão e ataques ao cabeçalho', () => {
  it('encerra a própria sessão depois do commit', async () => {
    for (const sync of [false, true]) {
      const { session } = await device({ sync });
      expect(session.isDisposed).toBe(false);
      await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);
      expect(session.isDisposed).toBe(true);
    }
  });

  it('não encerra a sessão se a promoção falha', async () => {
    const { session } = await device();
    await expect(session.promoteSindico('senha errada 99', NEW_PERSON, SINDICO_PW)).rejects.toBeInstanceOf(WrongPinError);
    expect(session.isDisposed).toBe(false);
  });

  it('cabeçalho novo com a assinatura da chave antiga é VaultTamperedError', async () => {
    const { db, session } = await device();
    const before = await headerOf(db);
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);
    const after = await headerOf(db);
    await db.put('meta', { ...after, signature: before.signature }, 'vault');
    await expect(attemptLogin(db, 'ana.sindica', SINDICO_PW, NOW, C)).rejects.toBeInstanceOf(VaultTamperedError);
  });

  it('sem sync: cabeçalho com o M velho e epoch maior é recusado pelo canário', async () => {
    const { db, session } = await device();
    const before = await headerOf(db);
    const oldM = await unwrapLockMasterBytes(before, 0, SHARED);
    await session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW);
    const forged = await createSharedLockVault(SHARED, { m: oldM, baseEpoch: 500 }); // assinatura válida, M antigo, epoch acima
    await db.put('meta', forged.header, 'vault');
    const r = await attemptPin(db, SHARED, NOW, C, { lock: 0 });
    if (!r.ok) throw new Error('o cabeçalho forjado abre com a senha antiga');
    await expect(Session.open(db, r.key, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
  });

  it('staffId cuja pessoa já tem outro usuário: recusa com mensagem, sem gravar', async () => {
    const { db, session } = await device();
    const ana = await session.saveStaff({ name: 'Ana Souza', role: 'sindico', number: 1, username: 'ana.souza' });
    await expect(session.promoteSindico(SHARED, { staffId: ana.id, username: 'outro.nome' }, SINDICO_PW)).rejects.toThrow(/não é o usuário/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
    expect((await readLockout(db)).failures).toBe(0);
  });

  it('equipe com registro ilegível recusa a promoção', async () => {
    const { db, session } = await device();
    await db.put('staff', { id: crypto.randomUUID(), iv: new Uint8Array(12), data: new ArrayBuffer(32) });
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SINDICO_PW)).rejects.toThrow(/corrompidos/);
    expect((await headerOf(db)).locks.map((l) => l.number)).toEqual([0]);
  });

  it('senha do síndico igual à da portaria: mensagem própria, sem contar tentativa', async () => {
    const { db, session } = await device();
    await expect(session.promoteSindico(SHARED, NEW_PERSON, SHARED)).rejects.toThrow('A senha do síndico não pode ser a senha da portaria.');
    expect((await readLockout(db)).failures).toBe(0);
  });
});
