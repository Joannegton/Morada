import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  addLock,
  closeAdmin,
  createSharedLockVault,
  openAdminLock,
  promoteFromShared,
  type VaultHeaderV4,
} from '../src/crypto/locks';
import { createBackupKey } from '../src/crypto/backup-key';
import { toHex } from '../src/crypto/keys';
import { encryptJson, WrongPinError, type VaultKeys } from '../src/crypto/vault';
import { exportBackup, parseBackup, restoreIntoLocked } from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { staffContext } from '../src/db/contexts';
import { openDatabase, readLockout, wipe, type Db } from '../src/db/database';
import {
  attemptLogin,
  buildLoginIndex,
  LOGIN_INDEX_KEY,
  lookupLock,
  readLoginIndex,
  rebuildLoginIndex,
  writeLoginIndex,
} from '../src/db/login-index';
import { attemptPin, attemptRound, openedLockOf } from '../src/db/pin';
import { scanUnreadable } from '../src/db/rekey';
import { initializeVault, Session } from '../src/db/session';
import { atomicWrite } from '../src/db/atomic';
import { sealVaultEpoch, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { MAX_STAFF_NUMBER, type StaffRecord } from '../src/domain/staff';
import { UserError } from '../src/errors';
import { readAllMeta } from './helpers/raw-db';

const C = passthroughCoordinator;
const NOW = () => 1_000_000;
const ZERO = 'Chuva 583907!';
const SIND = 'Ponte de vidro 4829!';
const BRUNO = 'Lua cheia 7301!';
const CARLA = 'Chuva 915372!';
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

const person = (number: number, name: string, username: string | undefined, role: StaffRecord['role'] = 'porteiro'): StaffRecord => ({
  id: crypto.randomUUID(),
  name,
  role,
  number,
  active: true,
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...(username !== undefined && { username }),
});

const ANA = () => person(3, 'Ana Lima', 'ana.lima', 'sindico');
const BRU = () => person(5, 'Bruno Reis', 'bruno.reis');
const CAR = () => person(6, 'Carla Dias', 'carla.dias');

interface Vault {
  db: Db;
  header: VaultHeaderV4;
  keys: VaultKeys;
  staff: StaffRecord[];
}

/**
 * Cofre v4 com a 0 comum (senha ZERO), o síndico na 3 (SIND) e porteiros nas fechaduras 5 e 6, montado com as primitivas do
 * 058a e a equipe cifrada no banco. `index`: grava o índice como o app faz (a equipe com usuário).
 */
const EXTRA_PINS = ['Chuva 846205!', 'Chuva 519384!', 'Chuva 672913!', 'Chuva 308571!', 'Chuva 745129!', '280946', 'Chuva 931057!'];

async function vault(opts: { index?: boolean; staff?: StaffRecord[]; pins?: Record<number, string>; extra?: number } = {}): Promise<Vault> {
  const db = await openDatabase(`login-${++n}`);
  const shared = await createSharedLockVault(ZERO);
  const admin0 = await openAdminLock(shared.header, 0, ZERO);
  let header: VaultHeaderV4;
  try {
    header = await promoteFromShared(shared.header, admin0, ZERO, { number: 3, pin: SIND }, { newPin: ZERO + '1' });
  } finally {
    closeAdmin(admin0);
  }
  const sind = await openAdminLock(header, 3, SIND);
  try {
    header = await addLock(header, sind, 5, opts.pins?.[5] ?? BRUNO);
    header = await addLock(header, sind, 6, opts.pins?.[6] ?? CARLA);
    for (let i = 0; i < (opts.extra ?? 0); i++) header = await addLock(header, sind, 7 + i, EXTRA_PINS[i]!); // comuns sem pessoa na equipe
  } finally {
    closeAdmin(sind);
  }
  const staff = opts.staff ?? [ANA(), BRU(), CAR()];
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(shared.keys.data, header), VAULT_EPOCH_KEY);
  for (const s of staff) await db.put('staff', { id: s.id, ...(await encryptJson(shared.keys.data, s, staffContext(s.id))) });
  const v = { db, header, keys: shared.keys, staff };
  if (opts.index !== false) await seedIndex(v);
  return v;
}

async function seedIndex(v: Vault): Promise<void> {
  const people = v.staff.filter((s) => s.username !== undefined).map((s) => ({ username: s.username!, lock: s.number }));
  const index = await buildLoginIndex(people);
  await atomicWrite(v.db, ['meta'], (tx, add) => writeLoginIndex(tx, add, index));
}

const login = (v: Vault, user: string, pw: string) => attemptLogin(v.db, user, pw, NOW, C);

/** Conta derivações PBKDF2 enquanto `fn` roda. */
async function countPbkdf2<T>(fn: () => Promise<T>): Promise<{ result: T; count: number }> {
  const spy = vi.spyOn(crypto.subtle, 'deriveKey');
  try {
    const result = await fn();
    return { result, count: spy.mock.calls.filter((c) => (c[0] as { name: string }).name === 'PBKDF2').length };
  } finally {
    spy.mockRestore();
  }
}

describe('entrada por usuário com o índice', () => {
  it('o usuário certo abre a fechadura certa com uma só derivação PBKDF2', async () => {
    const v = await vault();
    const { result, count } = await countPbkdf2(() => login(v, 'bruno.reis', BRUNO));
    expect(count).toBe(1);
    expect(result.ok).toBe(true);
    if (result.ok) expect(openedLockOf(result.key)).toBe(5);
    const carla = await login(v, '  Carla.Dias ', CARLA); // normaliza como na criação
    expect(carla.ok && openedLockOf(carla.key)).toBe(6);
  });

  it('senha errada do usuário certo: erro único e conta tentativa', async () => {
    const v = await vault();
    const r = await login(v, 'bruno.reis', CARLA);
    expect(r).toMatchObject({ ok: false, reason: 'wrong', failures: 1 });
    expect((await readLockout(v.db)).failures).toBe(1);
  });

  it('usuário desconhecido: mesma resposta, mesmo custo (1 PBKDF2) e conta tentativa', async () => {
    const v = await vault();
    const { result, count } = await countPbkdf2(() => login(v, 'fulano.tal', BRUNO));
    expect(count).toBe(1);
    expect(result).toMatchObject({ ok: false, reason: 'wrong', failures: 1 });
    expect((await readLockout(v.db)).failures).toBe(1);
    for (const bad of ['ab', 'admin', '1abc', 'a b c']) expect((await login(v, bad, BRUNO)).ok).toBe(false);
    expect((await readLockout(v.db)).failures).toBe(5);
  });

  it('usuário desconhecido + senha da fechadura 0 NÃO abre a 0; portaria abre', async () => {
    const v = await vault();
    const pin0 = ZERO + '1';
    for (const user of ['fulano.tal', 'zero', 'admin', 'sindico', '']) {
      const r = await login(v, user, pin0);
      expect(r.ok).toBe(false);
    }
    expect((await readLockout(v.db)).failures).toBe(5);
    const ok = await attemptLogin(v.db, 'Portaria', pin0, () => 9_999_999_999, C);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(openedLockOf(ok.key)).toBe(0);
  });

  it('portaria com a senha de outra pessoa não abre nada', async () => {
    const v = await vault();
    expect((await login(v, 'portaria', BRUNO)).ok).toBe(false);
    expect((await login(v, 'bruno.reis', ZERO + '1')).ok).toBe(false);
  });

  it('lookupLock devolve o número ou -1 (nunca undefined nem 0)', async () => {
    const v = await vault();
    expect(await lookupLock(v.db, 'bruno.reis')).toBe(5);
    expect(await lookupLock(v.db, 'carla.dias')).toBe(6);
    expect(await lookupLock(v.db, 'portaria')).toBe(-1);
    expect(await lookupLock(v.db, 'fulano.tal')).toBe(-1);
    const sem = await vault({ index: false });
    expect(await lookupLock(sem.db, 'bruno.reis')).toBe(-1);
  });

  it('v4 sem informar a fechadura é erro de programação e não conta tentativa', async () => {
    const v = await vault();
    await expect(attemptPin(v.db, ZERO, NOW, C)).rejects.toThrow('informe a fechadura');
    expect((await readLockout(v.db)).failures).toBe(0);
  });
});

describe('modo degradado (índice ausente, ilegível ou apontando fechadura que não existe)', () => {
  it('acha o usuário tentando as fechaduras pessoais, comuns antes da administração, nunca a 0', async () => {
    const v = await vault({ index: false });
    const spy = vi.spyOn(crypto.subtle, 'deriveKey');
    const r = await login(v, 'carla.dias', CARLA);
    const count = spy.mock.calls.filter((c) => (c[0] as { name: string }).name === 'PBKDF2').length;
    spy.mockRestore();
    expect(r.ok && openedLockOf(r.key)).toBe(6);
    expect(count).toBe(2); // 5 (errada) e 6 (certa); a 3 e a 0 nem foram tentadas
  });

  it('senha errada: uma falha por fechadura testada (5, 6 e 3), e a 0 nunca entra na conta', async () => {
    const v = await vault({ index: false });
    const { result, count } = await countPbkdf2(() => login(v, 'carla.dias', ZERO + '1'));
    expect(result.ok).toBe(false);
    expect(count).toBe(3);
    expect((await readLockout(v.db)).failures).toBe(3);
  });

  it('usuário que não existe: tenta todas e falha igual', async () => {
    const v = await vault({ index: false });
    const r = await login(v, 'fulano.tal', BRUNO);
    expect(r.ok).toBe(false);
    expect((await readLockout(v.db)).failures).toBe(3);
  });

  it('duas fechaduras com a mesma senha: recusa identidade trocada', async () => {
    const same = 'Chuva 846205!';
    const v = await vault({ index: false, pins: { 5: same, 6: same } });
    // Carla digita a senha que também abre a fechadura 5 (de Bruno): a 5 abre, mas o usuário não é o dela e a busca segue.
    const carla = await login(v, 'carla.dias', same);
    expect(carla.ok && openedLockOf(carla.key)).toBe(6);
    const bruno = await login(v, 'bruno.reis', same);
    expect(bruno.ok && openedLockOf(bruno.key)).toBe(5);
    // Um terceiro nome com a mesma senha não entra por nenhuma das duas.
    const intruso = await login(v, 'fulano.tal', same);
    expect(intruso.ok).toBe(false);
  });

  it('a identidade trocada (aberta mas de outro usuário) não zera o bloqueio', async () => {
    const same = 'Chuva 846205!';
    const v = await vault({ index: false, pins: { 5: same, 6: same } });
    await login(v, 'fulano.tal', same);
    expect((await readLockout(v.db)).failures).toBe(3);
  });

  it('entrada do índice apontando fechadura inexistente: usuário desconhecido (1 PBKDF2, conta); o índice é refeito no próximo desbloqueio', async () => {
    const v = await vault();
    const real = (await readLoginIndex(v.db))!;
    const idx = await buildLoginIndex([{ username: 'bruno.reis', lock: 99 }], real.key);
    await atomicWrite(v.db, ['meta'], (tx, add) => writeLoginIndex(tx, add, idx));
    const { result, count } = await countPbkdf2(() => login(v, 'bruno.reis', BRUNO));
    expect(result.ok).toBe(false);
    expect(count).toBe(1);
    expect((await readLockout(v.db)).failures).toBe(1);
    // Quem entra pela portaria refaz o índice e o Bruno volta a entrar.
    const porta = await login(v, 'portaria', ZERO + '1');
    if (!porta.ok) throw new Error('não abriu');
    const session = await Session.open(v.db, porta.key, C);
    expect(await rebuildLoginIndex(v.db, session, C)).toBe(true);
    session.dispose();
    const again = await login(v, 'bruno.reis', BRUNO);
    expect(again.ok && openedLockOf(again.key)).toBe(5);
  });

  it('índice ilegível (lixo, ou objeto que imita CryptoKey): modo degradado, e entra', async () => {
    const v = await vault({ index: false });
    await v.db.put('meta', { v: 1, key: 'x', entries: 'y' } as never, LOGIN_INDEX_KEY);
    expect(await readLoginIndex(v.db)).toBeNull();
    const r1 = await login(v, 'carla.dias', CARLA);
    expect(r1.ok && openedLockOf(r1.key)).toBe(6);
    const fake = { type: 'secret', extractable: false, algorithm: { name: 'HMAC' }, usages: ['sign'] };
    await v.db.put('meta', { v: 1, key: fake, entries: [{ tag: new Uint8Array(32), lock: 5 }] } as never, LOGIN_INDEX_KEY);
    expect(await readLoginIndex(v.db)).toBeNull();
    expect(await lookupLock(v.db, 'bruno.reis')).toBe(-1);
    const r2 = await login(v, 'bruno.reis', BRUNO);
    expect(r2.ok && openedLockOf(r2.key)).toBe(5);
  });

  it('tags trocadas (Bruno -> 6): a senha dele não abre a fechadura da Carla', async () => {
    const v = await vault();
    const real = (await readLoginIndex(v.db))!;
    const swapped = await buildLoginIndex([{ username: 'bruno.reis', lock: 6 }], real.key);
    await atomicWrite(v.db, ['meta'], (tx, add) => writeLoginIndex(tx, add, swapped));
    expect((await login(v, 'bruno.reis', BRUNO)).ok).toBe(false);
  });

  it('equipe grande: as N falhas são reservadas de uma vez e o síndico, por último, entra numa rodada com o contador zerado', async () => {
    const v = await vault({ index: false, extra: 5 }); // comuns 5..11 (7) e o síndico 3 por último: 8 fechaduras
    const ok = await login(v, 'ana.lima', SIND);
    expect(ok.ok && openedLockOf(ok.key)).toBe(3);
    expect((await readLockout(v.db)).failures).toBe(0);
  });

  it('duas rodadas simultâneas somam 2N falhas', async () => {
    const v = await vault({ index: false }); // N = 3 (5, 6 e 3)
    const [a, b] = await Promise.all([login(v, 'carla.dias', 'senha-errada-1'), login(v, 'bruno.reis', 'senha-errada-2')]);
    expect(a.ok || b.ok).toBe(false);
    expect((await readLockout(v.db)).failures).toBe(6);
  });

  it('erro interno depois de um WrongPinError devolve as N reservas (o contador volta ao anterior)', async () => {
    const v = await vault({ index: false });
    await v.db.put('meta', { failures: 2, lockedUntil: 0 }, 'lockout');
    let calls = 0;
    await expect(
      attemptRound(
        v.db,
        'qualquer',
        [5, 6],
        async () => {
          if (++calls === 1) throw new WrongPinError();
          throw new Error('falha interna');
        },
        NOW,
        C,
      ),
    ).rejects.toThrow('falha interna');
    expect(calls).toBe(2);
    expect((await readLockout(v.db)).failures).toBe(2);
  });

  it('equipe grande: o atacante paga N por rodada', async () => {
    const v = await vault({ index: false, extra: 5 });
    const { result, count } = await countPbkdf2(() => login(v, 'ana.lima', 'senha-errada-1'));
    expect(result).toMatchObject({ ok: false, reason: 'wrong', failures: 8 });
    expect(count).toBe(8);
    expect((await readLockout(v.db)).failures).toBe(8);
    // Bloqueado: a rodada seguinte nem deriva.
    const again = await countPbkdf2(() => login(v, 'ana.lima', SIND));
    expect(again.result).toMatchObject({ ok: false, reason: 'locked' });
    expect(again.count).toBe(0);
  });

  it('nunca vira erro de formato: índice ilegível sempre conta falha', async () => {
    const v = await vault({ index: false });
    await v.db.put('meta', 'lixo' as never, LOGIN_INDEX_KEY);
    const r = await login(v, 'fulano.tal', ZERO);
    expect(r).toMatchObject({ ok: false, reason: 'wrong' });
    expect((await readLockout(v.db)).failures).toBeGreaterThan(0);
  });

  it('o bloqueio global interrompe a busca', async () => {
    const v = await vault({ index: false });
    await v.db.put('meta', { failures: 5, lockedUntil: NOW() + 30_000 }, 'lockout');
    const r = await login(v, 'carla.dias', CARLA);
    expect(r).toMatchObject({ ok: false, reason: 'locked' });
  });
});

describe('rebuildLoginIndex', () => {
  async function opened(v: Vault, user: string, pw: string) {
    const r = await login(v, user, pw);
    if (!r.ok) throw new Error('não abriu');
    return Session.open(v.db, r.key, C);
  }

  it('depois do desbloqueio em modo degradado, o índice é refeito (e só uma vez)', async () => {
    const v = await vault({ index: false });
    const session = await opened(v, 'bruno.reis', BRUNO);
    expect(await readLoginIndex(v.db)).toBeNull();
    expect(await rebuildLoginIndex(v.db, session, C)).toBe(true);
    expect(await lookupLock(v.db, 'bruno.reis')).toBe(5);
    expect(await lookupLock(v.db, 'ana.lima')).toBe(3);
    expect(await lookupLock(v.db, 'carla.dias')).toBe(6);
    expect(await rebuildLoginIndex(v.db, session, C)).toBe(false); // não mudou: não regrava
    session.dispose();
  });

  it('muda quando a equipe muda (usuário renomeado ou pessoa sem fechadura fica fora)', async () => {
    const v = await vault();
    const session = await opened(v, 'bruno.reis', BRUNO);
    const bruno = v.staff[1]!;
    const renamed = { ...bruno, username: 'bruno.r', updatedAt: '2026-12-02T10:00:00.000Z' };
    await v.db.put('staff', { id: renamed.id, ...(await encryptJson(v.keys.data, renamed, staffContext(renamed.id))) });
    expect(await rebuildLoginIndex(v.db, session, C)).toBe(true);
    expect(await lookupLock(v.db, 'bruno.reis')).toBe(-1);
    expect(await lookupLock(v.db, 'bruno.r')).toBe(5);
    session.dispose();
  });

  it('só o cofre v4: v2 não ganha índice', async () => {
    const db = await openDatabase(`login-${++n}`);
    const keys = await initializeVault(db, ZERO, C); // hoje o app cria v4 com a 0; sem pessoas, nada a indexar
    const session = await Session.open(db, keys, C);
    expect(await rebuildLoginIndex(db, session, C)).toBe(false);
    expect(await db.get('meta', LOGIN_INDEX_KEY)).toBeUndefined();
    session.dispose();
  });
});

describe('o usuário nunca é gravado em claro', () => {
  const needle = 'bruno.reis';
  const bytesToText = (b: ArrayLike<number>) => Array.from(b as Uint8Array, (x) => String.fromCharCode(x)).join('');

  function mentions(value: unknown, seen = new Set<unknown>()): boolean {
    if (typeof value === 'string') return value.includes(needle);
    if (value instanceof Uint8Array) return bytesToText(value).includes(needle);
    if (value instanceof ArrayBuffer) return bytesToText(new Uint8Array(value)).includes(needle);
    if (typeof value !== 'object' || value === null || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some((x) => mentions(x, seen));
    return Object.entries(value).some(([k, x]) => k.includes(needle) || mentions(x, seen));
  }

  it('nem no meta, nem na equipe cifrada', async () => {
    const v = await vault({ index: false });
    const session = await Session.open(v.db, await attemptLoginKeys(v), C);
    await rebuildLoginIndex(v.db, session, C);
    session.dispose();
    expect(await lookupLock(v.db, needle)).toBe(5);
    const everything = [await readAllMeta(v.db), await v.db.getAll('staff'), await v.db.getAll('packages')];
    expect(mentions(everything)).toBe(false);
    const idx = await readLoginIndex(v.db);
    expect(idx!.key.extractable).toBe(false);
    expect(idx!.entries[0]!.tag.length).toBe(32);
  });

  async function attemptLoginKeys(v: Vault): Promise<VaultKeys> {
    const r = await login(v, 'bruno.reis', BRUNO);
    if (!r.ok) throw new Error('não abriu');
    return r.key;
  }

  it('o índice recusa usuário reservado ou fora da forma normalizada', async () => {
    for (const bad of ['portaria', 'admin', 'sindico', 'subsindico']) {
      await expect(buildLoginIndex([{ username: bad, lock: 4 }])).rejects.toBeInstanceOf(UserError);
    }
    await expect(buildLoginIndex([{ username: 'Ana.Lima', lock: 4 }])).rejects.toBeInstanceOf(UserError);
    await expect(buildLoginIndex([{ username: 'ana.lima', lock: 0 }])).rejects.toBeInstanceOf(UserError);
    await expect(buildLoginIndex([{ username: 'ana.lima', lock: MAX_STAFF_NUMBER + 1 }])).rejects.toBeInstanceOf(UserError);
    await expect(
      buildLoginIndex([
        { username: 'ana.lima', lock: 4 },
        { username: 'ana.lima', lock: 5 },
      ]),
    ).rejects.toBeInstanceOf(UserError);
  });
});

/** Aparelho v4 só com administração (síndico na 3) e um porteiro na 5, com um índice velho. Sem equipe gravada. */
async function adminDevice(staff: StaffRecord[] = []) {
  const dst = await openDatabase(`login-${++n}`);
  const shared = await createSharedLockVault(ZERO);
  const admin0 = await openAdminLock(shared.header, 0, ZERO);
  let header: VaultHeaderV4;
  try {
    header = await promoteFromShared(shared.header, admin0, ZERO, { number: 3, pin: SIND });
  } finally {
    closeAdmin(admin0);
  }
  const sind = await openAdminLock(header, 3, SIND);
  try {
    header = await addLock(header, sind, 5, BRUNO);
  } finally {
    closeAdmin(sind);
  }
  await dst.put('meta', header, 'vault');
  await dst.put('meta', await sealVaultEpoch(shared.keys.data, header), VAULT_EPOCH_KEY);
  const old = await buildLoginIndex([{ username: 'velho.nome', lock: 5 }]);
  await atomicWrite(dst, ['meta'], (tx, add) => writeLoginIndex(tx, add, old));
  for (const p of staff) await dst.put('staff', { id: p.id, ...(await encryptJson(shared.keys.data, p, staffContext(p.id))) });
  return dst;
}

async function backupOf(staff: StaffRecord[]) {
  const src = await vault({ index: false, staff });
  return parseBackup(await (await exportBackup(src.db, src.keys.data, await createBackupKey(BRUNO))).text());
}

describe('índice fora de backup, restauração e rotinas de varredura', () => {
  it('restoreIntoLocked recusa, sem apagar, backup sem usuário de quem tem fechadura neste aparelho', async () => {
    const dst = await adminDevice();
    const backup = await backupOf([ANA(), person(5, 'Bruno Reis', undefined)]); // o Bruno (fechadura 5) não tem usuário
    await expect(restoreIntoLocked(dst, backup, BRUNO, { number: 3, pin: SIND, username: 'ana.lima' }, C)).rejects.toThrow(/não tem os usuários/);
    expect(await lookupLock(dst, 'velho.nome')).toBe(5); // nada foi apagado
  });

  it('restoreIntoLocked recusa quando o dono atual da fechadura tem outro usuário que o do backup', async () => {
    const dst = await adminDevice([ANA(), person(5, 'Carla Dias', 'carla.dias')]); // a fechadura 5 é da Carla neste aparelho
    const backup = await backupOf([ANA(), BRU()]); // no backup a 5 é do Bruno
    await expect(restoreIntoLocked(dst, backup, BRUNO, { number: 3, pin: SIND, username: 'ana.lima' }, C)).rejects.toThrow(/não tem os usuários/);
    expect(await lookupLock(dst, 'velho.nome')).toBe(5); // nada foi apagado
  });

  it('restoreIntoLocked aceita quando o dono atual tem o mesmo usuário do backup', async () => {
    const dst = await adminDevice([ANA(), BRU()]);
    const backup = await backupOf([ANA(), BRU()]);
    await restoreIntoLocked(dst, backup, BRUNO, { number: 3, pin: SIND, username: 'ana.lima' }, C);
    expect(await lookupLock(dst, 'bruno.reis')).toBe(5);
  });

  it('restoreIntoLocked recusa número reutilizado por outra identidade', async () => {
    const dst = await adminDevice();
    const backup = await backupOf([person(3, 'Outra Pessoa', 'outra.pessoa', 'sindico'), BRU()]);
    await expect(restoreIntoLocked(dst, backup, BRUNO, { number: 3, pin: SIND, username: 'ana.lima' }, C)).rejects.toThrow(/não tem os usuários/);
    expect(await lookupLock(dst, 'velho.nome')).toBe(5);
  });

  it('restoreIntoLocked com número -1: conta a falha e é WrongPinError', async () => {
    const dst = await adminDevice();
    const backup = await backupOf([ANA(), BRU()]);
    await expect(restoreIntoLocked(dst, backup, BRUNO, { number: -1, pin: SIND }, C)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(dst)).failures).toBe(1);
  });

  it('o arquivo de backup não leva o índice', async () => {
    const v = await vault();
    const blob = await exportBackup(v.db, v.keys.data, await createBackupKey(BRUNO));
    const text = await blob.text();
    expect(text).not.toContain('login');
    expect(text).not.toContain('entries');
    expect(parseBackup(text).packages).toEqual([]); // o arquivo é lido normalmente e só traz dados
    expect(text).not.toContain(toHex((await readLoginIndex(v.db))!.entries[0]!.tag));
  });

  it('restoreIntoLocked grava o índice novo (das pessoas com fechadura e usuário) na mesma transação', async () => {
    // Aparelho de origem: gera o backup com a equipe com usuário.
    const src = await vault({ index: false });
    const backup = parseBackup(await (await exportBackup(src.db, src.keys.data, await createBackupKey(BRUNO))).text());

    // Aparelho de destino: cofre v4 só com a administração (a 0 já saiu) e um índice velho e diferente.
    const dst = await adminDevice();
    await restoreIntoLocked(dst, backup, BRUNO, { number: 3, pin: SIND, username: 'Ana.Lima' }, C);

    expect(await lookupLock(dst, 'velho.nome')).toBe(-1);
    expect(await lookupLock(dst, 'bruno.reis')).toBe(5);
    expect(await lookupLock(dst, 'ana.lima')).toBe(3);
    expect(await lookupLock(dst, 'carla.dias')).toBe(-1); // sem fechadura neste aparelho: fora do índice
    const again = await attemptLogin(dst, 'bruno.reis', BRUNO, NOW, C);
    expect(again.ok && openedLockOf(again.key)).toBe(5);
  });

  it('wipe apaga o índice (a chave nasce de novo no próximo uso)', async () => {
    const v = await vault();
    expect(await readLoginIndex(v.db)).not.toBeNull();
    await wipe(v.db);
    expect(await db_get(v.db)).toBeUndefined();
  });

  it('R8, recifragem e varredura de ilegíveis não percorrem o login-index', async () => {
    const db = await openDatabase(`login-${++n}`);
    const keys = await initializeVault(db, ZERO, C);
    const junk = { v: 1, lixo: 'nao-e-um-registro-cifrado' };
    await db.put('meta', junk as never, LOGIN_INDEX_KEY);
    const session = await Session.open(db, keys, C); // R8 estrito não tropeça no lixo
    expect(session.unreadableCount).toBe(0);
    expect((await scanUnreadable(db, keys.data)).length).toBe(0);
    await session.changePin(ZERO, 'Chuva 9153728460!'); // recifra tudo com M novo
    expect(await db.get('meta', LOGIN_INDEX_KEY)).toEqual(junk);
    session.dispose();
  });
});

const db_get = (db: Db) => db.get('meta', LOGIN_INDEX_KEY);
