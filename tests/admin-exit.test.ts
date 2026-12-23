import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdmin, createLockedVault, createSharedLockVault, openAdminLock, openVaultLock, promoteFromShared, removeLock, type VaultHeaderV4 } from '../src/crypto/locks';
import { decryptBytes, encryptJson, WrongPinError } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { pkgContext, staffContext } from '../src/db/contexts';
import { openDatabase, readApprovalLockout, readLockout, type Db } from '../src/db/database';
import { attemptLogin, readLoginIndex } from '../src/db/login-index';
import { Session } from '../src/db/session';
import { sealSyncConfig } from '../src/db/sync-store';
import { ADMIN_ONLY_TEXT } from '../src/db/vault-admin';
import { readStoredHeader, sealVaultEpoch, useMarkerStorage, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { rosterProblems } from '../src/domain/lock-roster';
import { VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../src/errors';
import { validSyncConfig } from './helpers/sync-config';

const C = passthroughCoordinator;
const NOW = () => 1_000_000;
const ANA = 'Ponte de vidro 4829!';
const CAIO = 'Sol de inverno 7301!';
const LIA = 'Campo aberto 8842 ok!';
const ANA_NEW = 'Novo cais de pedra 17!';
const CAIO_NEW = 'Velho rio de prata 22!';
const BETO_PW = 'Lua cheia 7301!';
const SHARED = 'Chuva fina 519374!';
let n = 0;

const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
let derivations = 0;
beforeAll(() => {
  crypto.subtle.deriveKey = (async (algorithm: Pbkdf2Params, ...rest: unknown[]) => {
    if (algorithm.name === 'PBKDF2') derivations++;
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
afterEach(() => useMarkerStorage(undefined));

const stamp = '2026-01-01T00:00:00.000Z';
const headerOf = async (db: Db) => (await readStoredHeader(db)) as VaultHeaderV4;
const USERS: Record<number, string> = { 1: 'ana', 2: 'beto', 3: 'caio', 5: 'lia' };

type Role = 'sindico' | 'subsindico' | 'porteiro';
async function putPerson(db: Db, dataKey: CryptoKey, name: string, role: Role, number: number, username?: string) {
  const id = crypto.randomUUID();
  const rec = { id, name, role, number, active: true, updatedAt: stamp, ...(username && { username }) };
  await db.put('staff', { id, ...(await encryptJson(dataKey, rec, staffContext(id))) });
  return id;
}

/**
 * Cofre v4: Ana síndica (1), Caio subsíndico (3) e Lia subsíndica (5), todos com senha de administração; Beto porteiro (2) com senha;
 * Dani porteira (4) sem senha. `admins: 'ana'` deixa só a Ana (sem Caio e Lia). `zero`: a 0 convive. `sync`: sincronizando.
 */
async function world(opts: { zero?: boolean; sync?: boolean; admins?: 'ana' } = {}) {
  const db = await openDatabase(`exit-${++n}`);
  let header: VaultHeaderV4;
  let keys;
  if (opts.zero) {
    const base = await createSharedLockVault(SHARED);
    const a0 = await openAdminLock(base.header, 0, SHARED);
    try {
      header = await promoteFromShared(base.header, a0, SHARED, { number: 1, pin: ANA }, { newPin: 'Chuva 519374!' });
    } finally {
      closeAdmin(a0);
    }
    keys = base.keys;
  } else {
    ({ header, keys } = await createLockedVault(1, ANA));
  }
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  if (opts.sync) await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
  const ana = await putPerson(db, keys.data, 'Ana Souza', 'sindico', 1, 'ana');
  const caio = await putPerson(db, keys.data, 'Caio Reis', 'subsindico', 3, 'caio');
  const lia = await putPerson(db, keys.data, 'Lia Nunes', 'subsindico', 5, 'lia');
  const beto = await putPerson(db, keys.data, 'Beto Lima', 'porteiro', 2, 'beto');
  const dani = await putPerson(db, keys.data, 'Dani Alves', 'porteiro', 4, 'dani');
  const open = async (lock: number, pin: string) => {
    const r = await attemptLogin(db, USERS[lock]!, pin, NOW, C);
    if (!r.ok) throw new Error('deveria abrir');
    return Session.open(db, r.key, C);
  };
  const admin = await open(1, ANA);
  await admin.receive({ code: 'PRM001', carrier: 'mercado_livre', block: '', unit: '302', recipientName: 'Maria' });
  if (opts.admins !== 'ana') {
    await admin.createPersonPin(ANA, caio, CAIO);
    await admin.createPersonPin(ANA, lia, LIA);
  }
  await admin.createPersonPin(ANA, beto, BETO_PW);
  return { db, keys, admin, open, ids: { ana, caio, lia, beto, dani } };
}

type World = Awaited<ReturnType<typeof world>>;
const everyone = (w: World) => [
  { staffId: w.ids.ana, current: ANA, next: ANA_NEW },
  { staffId: w.ids.caio, current: CAIO, next: CAIO_NEW },
];
const rosterOk = async (w: World) => rosterProblems(await w.admin.listStaff(), (await headerOf(w.db)).locks.map((l) => ({ number: l.number, admin: l.wrappedSigning !== undefined })));

describe('saída de administrador: recusas antes de derivar', () => {
  it('não-administrador é recusado sem derivar e sem contar tentativa', async () => {
    const w = await world();
    const beto = await w.open(2, BETO_PW);
    const before = derivations;
    await expect(beto.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) })).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(beto.adminExitPlan(w.ids.lia)).rejects.toThrow(ADMIN_ONLY_TEXT);
    expect(derivations).toBe(before);
    expect((await readLockout(w.db)).failures).toBe(0);
  });

  it('último administrador é recusado sem derivar', async () => {
    const solo = await world({ admins: 'ana' });
    const before = derivations;
    await expect(solo.admin.adminExit({ leavingId: solo.ids.ana, after: 'remove', admins: [] })).rejects.toThrow(/último administrador/);
    await expect(solo.admin.adminExit({ leavingId: solo.ids.beto, after: 'remove', admins: [] })).rejects.toThrow(/não é administradora/);
    expect(derivations).toBe(before);
    expect((await readLockout(solo.db)).failures).toBe(0);
  });

  it('o próprio acesso e quem não é administrador são recusados sem derivar', async () => {
    const w = await world();
    const before = derivations;
    await expect(w.admin.adminExit({ leavingId: w.ids.ana, after: 'remove', admins: everyone(w) })).rejects.toThrow(/próprio acesso/);
    await expect(w.admin.adminExit({ leavingId: w.ids.dani, after: 'remove', admins: everyone(w) })).rejects.toThrow(/não é administradora/);
    await expect(w.admin.adminExit({ leavingId: w.ids.beto, after: 'remove', admins: everyone(w) })).rejects.toThrow(/não é administradora/);
    expect(derivations).toBe(before);
    expect((await readLockout(w.db)).failures).toBe(0);
  });

  it('exige TODOS os administradores que ficam, e senha nova válida e diferente', async () => {
    const w = await world();
    const before = derivations;
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: [{ staffId: w.ids.ana, current: ANA, next: ANA_NEW }] })).rejects.toThrow(/precisam confirmar/);
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: [...everyone(w), { staffId: w.ids.lia, current: LIA, next: 'qualquer frase longa 9' }] })).rejects.toThrow(/precisam confirmar/);
    const ruim = [{ staffId: w.ids.ana, current: ANA, next: 'curta' }, everyone(w)[1]!];
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: ruim })).rejects.toThrow(/12/);
    const igual = [{ staffId: w.ids.ana, current: ANA, next: ANA }, everyone(w)[1]!];
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: igual })).rejects.toThrow(/diferente/);
    expect(derivations).toBe(before);
    expect((await headerOf(w.db)).locks.map((l) => l.number)).toEqual([1, 2, 3, 5]);
  });
});

describe('saída de administrador: senhas de quem fica', () => {
  it('senha errada de quem inicia conta no bloqueio e nada muda', async () => {
    const w = await world();
    const before = await headerOf(w.db);
    const admins = everyone(w);
    admins[0] = { staffId: w.ids.ana, current: 'errada errada 12', next: ANA_NEW };
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(w.db)).failures).toBe(1);
    expect((await headerOf(w.db)).epoch).toBe(before.epoch);
  });

  it('senha errada de OUTRO administrador conta no global e no contador de confirmação, e nada muda', async () => {
    const w = await world();
    const before = await headerOf(w.db);
    const admins = everyone(w);
    admins[1] = { staffId: w.ids.caio, current: 'errada errada 12', next: CAIO_NEW };
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins })).rejects.toThrow(/Caio Reis não confere|senha atual de Caio Reis/);
    // a do iniciador acertou e zerou o global; a do Caio errou e contou de novo
    expect((await readLockout(w.db)).failures).toBe(1);
    expect((await readApprovalLockout(w.db)).failures).toBe(1);
    expect((await headerOf(w.db)).epoch).toBe(before.epoch);
    // acertar uma não zera a contagem da outra tentativa: o contador de confirmação só zera com TODAS conferidas
    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) });
    expect((await readApprovalLockout(w.db)).failures).toBe(0);
  });
});

describe('saída de administrador: resultado', () => {
  it('quem sai não entra; assinatura antiga inválida; M novo; dados legíveis; porteiros perdem a fechadura mas ficam na equipe', async () => {
    const w = await world();
    const before = await headerOf(w.db);
    const oldAdmin = await openAdminLock(before, 1, ANA);
    const p = await w.admin.adminExitPlan(w.ids.lia);
    expect(p.stays.map((s) => s.name).sort()).toEqual(['Ana Souza', 'Caio Reis']);
    expect(p.loses.map((s) => s.name)).toEqual(['Beto Lima']);
    expect(p.changeKey).toBe(true);
    const other = await w.open(1, ANA); // outra aba da mesma pessoa

    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) });
    expect(w.admin.isDisposed).toBe(true);
    const after = await headerOf(w.db);
    expect(after.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([[1, true], [3, true]]);
    expect(Array.from(after.keyId)).not.toEqual(Array.from(before.keyId));
    const stored = (await w.db.getAll('packages'))[0]!;
    await expect(decryptBytes(w.keys.data, stored, pkgContext(stored.id))).rejects.toBeDefined(); // M antigo não lê dado novo

    // a chave de assinatura antiga deixa de valer
    await expect(removeLock(after, oldAdmin, 3)).rejects.toBeInstanceOf(VaultTamperedError);
    closeAdmin(oldAdmin);
    // quem sai e a senha antiga de quem ficou não entram; as novas entram
    for (const [user, pw] of [['lia', LIA], ['beto', BETO_PW], ['ana', ANA], ['caio', CAIO]] as const) {
      const r = await attemptLogin(w.db, user, pw, NOW, C);
      expect(r.ok).toBe(false);
    }
    await expect(openVaultLock(after, 5, LIA)).rejects.toBeDefined();
    const ana = await attemptLogin(w.db, 'ana', ANA_NEW, NOW, C);
    const caio = await attemptLogin(w.db, 'caio', CAIO_NEW, NOW, C);
    expect(ana.ok && caio.ok).toBe(true);
    if (!ana.ok) return;
    const s = await Session.open(w.db, ana.key, C);
    expect(s.list().map((x) => x.code)).toEqual(['PRM001']);

    // equipe: Lia rebaixada (sem senha), Beto e Dani continuam, sem senha
    const staff = await s.listStaff();
    expect(staff.find((x) => x.id === w.ids.lia)?.role).toBe('porteiro');
    expect(staff.some((x) => x.id === w.ids.beto && x.active)).toBe(true);
    expect(await rosterOk({ ...w, admin: s })).toEqual([]);
    expect((await readLoginIndex(w.db))?.entries.map((e) => e.lock).sort()).toEqual([1, 3]);
    // outra aba invalidada
    await expect(other.adminExit({ leavingId: w.ids.caio, after: 'remove', admins: [{ staffId: w.ids.ana, current: ANA_NEW, next: 'mais uma frase 4455' }] })).rejects.toBeInstanceOf(VaultChangedError);
    expect(other.isDisposed).toBe(true);
  });

  it('remover da equipe: registro e índice sem a pessoa', async () => {
    const w = await world();
    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'remove', admins: everyone(w) });
    expect(await w.db.get('staff', w.ids.lia)).toBeUndefined();
    expect((await readLoginIndex(w.db))?.entries.map((e) => e.lock).sort()).toEqual([1, 3]);
    const ana = await attemptLogin(w.db, 'ana', ANA_NEW, NOW, C);
    if (!ana.ok) throw new Error('deveria abrir');
    const s = await Session.open(w.db, ana.key, C);
    expect((await s.listStaff()).some((x) => x.id === w.ids.lia)).toBe(false);
    expect(await rosterOk({ ...w, admin: s })).toEqual([]);
  });

  it('com dois administradores o que fica decide sozinho (subsíndico tira o síndico, risco aceito)', async () => {
    const w = await world({ admins: 'ana' });
    await w.admin.createPersonPin(ANA, w.ids.caio, CAIO);
    const caio = await w.open(3, CAIO);
    await caio.adminExit({ leavingId: w.ids.ana, after: 'demote', admins: [{ staffId: w.ids.caio, current: CAIO, next: CAIO_NEW }] });
    expect((await headerOf(w.db)).locks.map((l) => l.number)).toEqual([3]);
    expect((await attemptLogin(w.db, 'ana', ANA, NOW, C)).ok).toBe(false);
    expect((await attemptLogin(w.db, 'caio', CAIO_NEW, NOW, C)).ok).toBe(true);
  });

  it('com sync só o cabeçalho muda (M igual); a assinatura antiga também deixa de valer', async () => {
    const w = await world({ sync: true });
    const before = await headerOf(w.db);
    const oldAdmin = await openAdminLock(before, 1, ANA);
    expect((await w.admin.adminExitPlan(w.ids.lia)).changeKey).toBe(false);
    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) });
    const after = await headerOf(w.db);
    expect(Array.from(after.keyId)).toEqual(Array.from(before.keyId));
    expect(after.locks.map((l) => l.number)).toEqual([1, 3]);
    await expect(removeLock(after, oldAdmin, 3)).rejects.toBeInstanceOf(VaultTamperedError);
    closeAdmin(oldAdmin);
    const stored = (await w.db.getAll('packages'))[0]!;
    await expect(decryptBytes(w.keys.data, stored, pkgContext(stored.id))).resolves.toBeDefined(); // dados intactos
    expect((await attemptLogin(w.db, 'lia', LIA, NOW, C)).ok).toBe(false);
    expect((await attemptLogin(w.db, 'ana', ANA_NEW, NOW, C)).ok).toBe(true);
  });

  it('com a 0 convivendo ela sai nesta operação, então o R10 não vale: M novo e a senha da portaria não abre', async () => {
    const w = await world({ zero: true });
    const before = await headerOf(w.db);
    const p = await w.admin.adminExitPlan(w.ids.lia);
    expect(p.sharedLoses).toBe(true);
    expect(p.changeKey).toBe(true);
    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) });
    const after = await headerOf(w.db);
    expect(after.locks.map((l) => l.number)).toEqual([1, 3]);
    expect(Array.from(after.keyId)).not.toEqual(Array.from(before.keyId));
    const stored = (await w.db.getAll('packages'))[0]!;
    await expect(decryptBytes(w.keys.data, stored, pkgContext(stored.id))).rejects.toBeDefined();
    expect((await attemptLogin(w.db, 'portaria', 'Chuva 519374!', NOW, C)).ok).toBe(false);
  });

  it('fechadura comum sem pessoa ativa é recusada (não some da lista) sem derivar', async () => {
    const w = await world();
    await w.db.delete('staff', w.ids.beto); // a fechadura do Beto fica órfã
    const before = derivations;
    await expect(w.admin.adminExitPlan(w.ids.lia)).rejects.toThrow(/não bate/);
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) })).rejects.toThrow(/não bate/);
    expect(derivations).toBe(before);
  });

  it('senha errada identifica quem errou', async () => {
    const w = await world();
    const admins = everyone(w);
    admins[1] = { staffId: w.ids.caio, current: 'errada errada 12', next: CAIO_NEW };
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins })).rejects.toMatchObject({ who: 'Caio Reis' });
  });

  it('senha errada de quem inicia também traz o nome', async () => {
    const w = await world();
    const a = everyone(w);
    a[0] = { staffId: w.ids.ana, current: 'errada errada 12', next: ANA_NEW };
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: a })).rejects.toMatchObject({ who: 'Ana Souza' });
  });

  it('falha forçada na recifragem não altera nada', async () => {
    const w = await world();
    const before = await headerOf(w.db);
    await w.db.put('meta', { id: 'quarantine:x', iv: new Uint8Array(12), data: new Uint8Array(32).buffer } as never, 'quarantine:x');
    await expect(w.admin.adminExit({ leavingId: w.ids.lia, after: 'remove', admins: everyone(w) })).rejects.toBeInstanceOf(VaultKeyMismatchError);
    const after = await headerOf(w.db);
    expect(after.epoch).toBe(before.epoch);
    expect(after.locks.map((l) => l.number)).toEqual([1, 2, 3, 5]);
    expect(await w.db.get('staff', w.ids.lia)).toBeDefined();
    expect((await attemptLogin(w.db, 'lia', LIA, NOW, C)).ok).toBe(true);
    const stored = (await w.db.getAll('packages'))[0]!;
    await expect(decryptBytes(w.keys.data, stored, pkgContext(stored.id))).resolves.toBeDefined();
  });

  it('quem sai pode já nem estar presente: a senha dele nunca é pedida', async () => {
    const w = await world();
    await w.admin.adminExit({ leavingId: w.ids.lia, after: 'demote', admins: everyone(w) });
    expect((await readLockout(w.db)).failures).toBe(0);
  });
});

describe('saída de administrador: três administradores que ficam', () => {
  /** Ana (inicia), Caio, Lia e Mia (sai). Mia = subsíndica nº 6. */
  async function four() {
    const w = await world();
    const mia = await putPerson(w.db, w.keys.data, 'Mia Prado', 'subsindico', 6, 'mia');
    await w.admin.createPersonPin(ANA, mia, 'Trem azul de neve 6644!');
    return { ...w, mia };
  }
  const MIA = 'Trem azul de neve 6644!';
  const LIA_NEW = 'Rio fundo de areia 31!';
  const trio = (w: Awaited<ReturnType<typeof four>>) => [
    { staffId: w.ids.ana, current: ANA, next: ANA_NEW },
    { staffId: w.ids.lia, current: LIA, next: LIA_NEW },
    { staffId: w.ids.caio, current: CAIO, next: CAIO_NEW }, // fora de ordem de propósito: a ordem de entrada não importa
  ];

  it('conta uma confirmação por administrador que fica, erro só no último não grava e o contador só zera no fim', async () => {
    const w = await four();
    const bad = trio(w);
    bad[1] = { staffId: w.ids.lia, current: 'errada errada 12', next: LIA_NEW }; // conferem-se por número: Caio (3), depois Lia (5)
    const before = await headerOf(w.db);
    await expect(w.admin.adminExit({ leavingId: w.mia, after: 'demote', admins: bad })).rejects.toMatchObject({ who: 'Lia Nunes' });
    // Caio acertou antes e NÃO zerou a contagem de confirmação; Lia errou: 2 confirmações reservadas; o global: 1 erro
    expect((await readApprovalLockout(w.db)).failures).toBe(2);
    expect((await readLockout(w.db)).failures).toBe(1);
    expect((await headerOf(w.db)).epoch).toBe(before.epoch);

    await w.admin.adminExit({ leavingId: w.mia, after: 'demote', admins: trio(w) });
    expect((await readApprovalLockout(w.db)).failures).toBe(0);
    const after = await headerOf(w.db);
    expect(after.locks.map((l) => l.number)).toEqual([1, 3, 5]);
    for (const [u, pw] of [['ana', ANA_NEW], ['caio', CAIO_NEW], ['lia', LIA_NEW]] as const) expect((await attemptLogin(w.db, u, pw, NOW, C)).ok).toBe(true);
    expect((await attemptLogin(w.db, 'mia', MIA, NOW, C)).ok).toBe(false);
  });

  it('falta de um administrador que fica é recusada antes de derivar', async () => {
    const w = await four();
    const before = derivations;
    await expect(w.admin.adminExit({ leavingId: w.mia, after: 'remove', admins: trio(w).slice(0, 2) })).rejects.toThrow(/precisam confirmar/);
    expect(derivations).toBe(before);
  });
});

