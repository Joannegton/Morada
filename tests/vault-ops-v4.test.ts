import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  rewrapAllLocks,
  addLock,
  closeAdmin,
  createLockedVault,
  createSharedLockVault,
  isVaultHeaderV4,
  openAdminLock,
  openVaultLock,
  changeLockPin,
  type AdminAccess,
  type VaultHeaderV4,
} from '../src/crypto/locks';
import { decryptBytes, encryptBytes, encryptJson, keyIdOfMaster, randomBytes, WrongPinError } from '../src/crypto/vault';
import { InvalidBackupError, parseBackup, restoreBackup, restoreIntoLocked } from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, readLockout, writeLockout, type Db } from '../src/db/database';
import { attemptPin, bindSharedLock } from '../src/db/pin';
import { rekeyAll } from '../src/db/rekey';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { sealSyncConfig } from '../src/db/sync-store';
import { applyPendingRenewal } from '../src/db/sync-setup';
import { staffContext } from '../src/db/contexts';
import { assertCanChangeMaster, withAdmin } from '../src/db/vault-admin';
import {
  assertVaultEpoch,
  readStoredHeader,
  sealVaultEpoch,
  useMarkerStorage,
  vaultV4MarkerEpoch,
  VAULT_EPOCH_KEY,
} from '../src/db/vault-header';
import { UserError, WrongBackupPinError, VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../src/errors';
import { exportV3, legacyBackupText } from './helpers/backup-fixtures';
import { validSyncConfig } from './helpers/sync-config';

const C = passthroughCoordinator;
const PIN = 'Girassol azul 42!';
const NEW_PIN = 'Lua cheia 7301!';
const SYNC_PIN = 'Tomate verde 4829!';
const SYNC_NEW_PIN = 'Nuvem rosa 7301!';
const ADMIN_PIN = 'Ponte de vidro 4829!';
const ADMIN_NEW_PIN = 'Sol de inverno 7301!';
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

let marker: Map<string, string>;
const installMarker = () =>
  useMarkerStorage({
    getItem: (k: string) => marker.get(k) ?? null,
    setItem: (k: string, v: string) => void marker.set(k, v),
    removeItem: (k: string) => void marker.delete(k),
  } as Storage);
beforeEach(() => {
  marker = new Map<string, string>();
  installMarker();
});
afterEach(() => {
  useMarkerStorage(undefined);
});

const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });

/**
 * Banco com um portão no canário `vault-epoch`: com `arm(n)`, as `n` primeiras leituras dele (em `withAdmin`, depois de abrir a
 * fechadura e de ler o cabeçalho) esperam todas chegarem. Prende `n` operações na mesma janela, sem depender de tempo.
 * `hook` roda uma vez, quando o portão abre (outra aba mexendo no banco no meio).
 */
function gateOf(db: Db) {
  const state = { armed: 0, waiters: [] as Array<() => void>, hook: undefined as (() => Promise<void>) | undefined };
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'get') {
        return async (store: 'meta', key: string) => {
          if (state.armed > 0 && store === 'meta' && key === VAULT_EPOCH_KEY) {
            const first = state.waiters.length === 0;
            await new Promise<void>((resolve) => {
              state.waiters.push(resolve);
              if (state.waiters.length >= state.armed) {
                for (const r of state.waiters.splice(0)) r();
              }
            });
            if (first && state.hook) await state.hook();
          }
          return target.get(store, key as never);
        };
      }
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return {
    proxy,
    arm: (n: number, hook?: () => Promise<void>) => {
      state.armed = n;
      state.hook = hook;
    },
    disarm: () => {
      state.armed = 0;
    },
  };
}

/** Cofre v4 criado direto no banco (o app ainda não migra) e sessão aberta de verdade sobre ele, com 2 encomendas. */
async function fixture(pin = PIN, withSync = false, gated = false) {
  const db = await openDatabase(`ops-${++n}`);
  const { header, keys } = await createSharedLockVault(pin);
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  if (withSync) await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
  const gate = gateOf(db);
  const session = await Session.open(gated ? gate.proxy : db, bindSharedLock(keys), C);
  await session.setOperator('Ana');
  await session.receive(input('AB123'));
  await session.receive(input('CD456'));
  return { db, header, keys, session, gate };
}

/** Cofre com uma fechadura de administração nº 1 (e, se pedido, a nº 7 de porteiro), com a pessoa nº 1 cadastrada. */
async function adminFixture(extra = false) {
  const db = await openDatabase(`ops-${++n}`);
  let { header, keys } = await createLockedVault(1, ADMIN_PIN);
  if (extra) {
    const admin = await openAdminLock(header, 1, ADMIN_PIN);
    try {
      header = await addLock(header, admin, 7, PIN);
    } finally {
      closeAdmin(admin);
    }
  }
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  const id = crypto.randomUUID();
  const person = { id, name: 'Ana Souza', role: 'sindico', number: 1, active: true, updatedAt: '2026-01-01T00:00:00.000Z' };
  await db.put('staff', { id, ...(await encryptJson(keys.data, person, staffContext(id))) });
  const opened = await attemptPin(db, ADMIN_PIN, NOW, C, { lock: 1 });
  if (!opened.ok) throw new Error('deveria abrir');
  const session = await Session.open(db, opened.key, C);
  await session.receive(input('AB123'));
  return { db, header, session };
}

/**
 * Depois de toda operação: cabeçalho v4 válido, assinado (o PIN abre pela fechadura), epoch acima da anterior, canário que
 * bate, marcador local em dia e a sessão reabre. Devolve as chaves da fechadura.
 */
async function assertHealthy(db: Db, number: number, pin: string, epochBefore: number, minRise = 1) {
  const header = (await readStoredHeader(db)) as VaultHeaderV4;
  expect(header.version).toBe(4);
  expect(isVaultHeaderV4(header)).toBe(true);
  expect(header.epoch).toBeGreaterThanOrEqual(epochBefore + minRise);
  const keys = await openVaultLock(header, number, pin); // confere a assinatura
  await assertVaultEpoch(keys.data, header, (await db.get('meta', VAULT_EPOCH_KEY)) as never);
  expect(vaultV4MarkerEpoch()).toBe(header.epoch);
  const opened = await attemptPin(db, pin, NOW, C, { lock: number });
  if (!opened.ok) throw new Error('deveria abrir');
  const again = await Session.open(db, opened.key, C);
  return { header, keys, again };
}

const epochOf = async (db: Db) => ((await readStoredHeader(db)) as VaultHeaderV4).epoch;
const rowsOf = async (db: Db) => (await db.getAll('packages')).map((r) => `${r.id}:${Array.from(r.iv).join(',')}`).sort();

describe('withAdmin', () => {
  it('PIN errado conta no bloqueio; fechadura sem administração e cofre v2 não contam', async () => {
    const { db } = await adminFixture(true);
    await expect(withAdmin(db, 1, 'chuva 7301642850', async () => 1, C, NOW)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    await expect(withAdmin(db, 99, ADMIN_PIN, async () => 1, C, NOW)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(2);
    // PIN certo, mas a fechadura 7 é de porteiro: recusa sem somar tentativa (o erro não é de PIN).
    await expect(withAdmin(db, 7, PIN, async () => 1, C, NOW)).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(2);
    const v2 = await openDatabase(`ops-${++n}`);
    await initializeVaultV2(v2, PIN, C);
    await expect(withAdmin(v2, 0, PIN, async () => 1, C, NOW)).rejects.toBeInstanceOf(UserError);
  });

  it('zera o M ao terminar, com sucesso ou com erro dentro de fn (R13)', async () => {
    const { db } = await adminFixture();
    let seen: AdminAccess | undefined;
    await withAdmin(db, 1, ADMIN_PIN, async (admin, header) => {
      seen = admin;
      expect(header.version).toBe(4);
      expect(admin.m.some((b) => b !== 0)).toBe(true);
    }, C, NOW);
    expect(seen!.m.every((b) => b === 0)).toBe(true);

    seen = undefined;
    await expect(
      withAdmin(db, 1, ADMIN_PIN, async (admin) => {
        seen = admin;
        throw new Error('falha no meio');
      }, C, NOW),
    ).rejects.toThrow('falha no meio');
    expect(seen!.m.every((b) => b === 0)).toBe(true);
  });

  it('bloqueado: não deriva nem soma', async () => {
    const { db } = await adminFixture();
    await writeLockout(db, { failures: 5, lockedUntil: NOW() + 60_000 });
    await expect(withAdmin(db, 1, ADMIN_PIN, async () => 1, C, NOW)).rejects.toThrow(/Aguarde/);
    expect((await readLockout(db)).failures).toBe(5);
  });
});

describe('troca de PIN no v4 (fechadura 0)', () => {
  it('sem sincronização: M novo, tudo recifrado, PIN antigo e cabeçalho antigo não leem; PIN de 6 dígitos serve', async () => {
    const { db, header: before, keys: oldKeys, session } = await fixture();
    const oldKeyId = before.keyId;
    const rows = await rowsOf(db);
    await session.changePin(PIN, NEW_PIN);

    const { header, again } = await assertHealthy(db, 0, NEW_PIN, before.epoch, 2);
    expect(Array.from(header.keyId)).not.toEqual(Array.from(oldKeyId));
    expect(await rowsOf(db)).not.toEqual(rows);
    expect(again.list()).toHaveLength(2);
    // A sessão que trocou continua gravando.
    await session.receive(input('EF789'));
    expect((await db.getAll('packages')).length).toBe(3);
    // O PIN antigo não abre mais; a chave antiga não decifra o que é novo.
    expect(await attemptPin(db, PIN, NOW, C, { lock: 0 })).toMatchObject({ ok: false, reason: 'wrong' });
    await expect(Session.open(db, oldKeys, C)).rejects.toBeInstanceOf(VaultChangedError);
  });

  it('com sincronização: M igual, IVs intactos, só a fechadura muda; exige 8 caracteres', async () => {
    const { db, header: before, session } = await fixture(SYNC_PIN, true);
    const rows = await rowsOf(db);
    await expect(session.changePin(SYNC_PIN, '730164')).rejects.toThrow(/8/);
    expect(await epochOf(db)).toBe(before.epoch);
    await session.changePin(SYNC_PIN, SYNC_NEW_PIN);

    const { header, again } = await assertHealthy(db, 0, SYNC_NEW_PIN, before.epoch);
    expect(Array.from(header.keyId)).toEqual(Array.from(before.keyId));
    expect(await rowsOf(db)).toEqual(rows);
    expect(again.syncEnabled).toBe(true);
    expect(await attemptPin(db, SYNC_PIN, NOW, C, { lock: 0 })).toMatchObject({ ok: false, reason: 'wrong' });
  });

  it('a chave de assinatura antiga fica inútil (âncora nova)', async () => {
    const { db, header: before, session } = await fixture();
    const oldAdmin = await openAdminLock(before, 0, PIN);
    try {
      await session.changePin(PIN, NEW_PIN);
      const now = (await readStoredHeader(db)) as VaultHeaderV4;
      // Com a chave antiga não se autoriza nada sobre o cabeçalho novo.
      await expect(changeLockPin(now, oldAdmin, 0, 'Chuva 9153728460!')).rejects.toBeInstanceOf(VaultTamperedError);
      // Cabeçalho antigo reposto por inteiro (válido, assinado com a chave antiga): a epoch e o canário recusam.
      await db.put('meta', before, 'vault');
      const old = await openVaultLock(before, 0, PIN);
      await expect(Session.open(db, bindSharedLock(old), C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    } finally {
      closeAdmin(oldAdmin);
    }
  });

  it('cabeçalho forjado com a chave antiga (fechadura antiga inteira, epoch atual + 1, M do atacante) é recusado sem sync', async () => {
    const { db, header: before, session } = await fixture();
    await session.changePin(PIN, NEW_PIN);
    const current = await epochOf(db);
    // O atacante tem o cabeçalho e o PIN antigos: com a chave de assinatura antiga assina quantas alterações quiser.
    let forged = before;
    while (forged.epoch < current + 1) {
      const admin = await openAdminLock(forged, 0, PIN);
      try {
        forged = (await rewrapAllLocks(forged, admin, randomBytes(32), { keep: [0] })).header;
      } finally {
        closeAdmin(admin);
      }
    }
    expect(forged.epoch).toBe(current + 1);
    expect(await openVaultLock(forged, 0, PIN)).toBeDefined(); // o forjado é válido para o PIN antigo
    await db.put('meta', forged, 'vault');
    // Quem digitar o PIN antigo por hábito abre um cofre com o M do atacante: a sessão não pode abrir.
    const opened = await attemptPin(db, PIN, NOW, C, { lock: 0 });
    if (!opened.ok) throw new Error('deveria abrir');
    await expect(Session.open(db, opened.key, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    // E as operações de administração também recusam (nada é apagado).
    await expect(withAdmin(db, 0, PIN, async () => 1, C, NOW)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    expect((await db.getAll('packages')).length).toBe(2);
  });

  it('recusas: PIN igual, PIN atual errado (conta), PIN fraco, troca de chave pendente', async () => {
    const { db, header, session } = await fixture();
    await expect(session.changePin(PIN, PIN)).rejects.toThrow(/diferente/);
    await expect(session.changePin(PIN, '123456')).rejects.toBeInstanceOf(UserError);
    await expect(session.changePin('915372', NEW_PIN)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    await db.put('meta', {} as never, 'pending-rotation');
    await expect(session.changePin(PIN, NEW_PIN)).rejects.toBeInstanceOf(UserError);
    expect(await epochOf(db)).toBe(header.epoch);
    await writeLockout(db, { failures: 0, lockedUntil: 0 });
    expect((await attemptPin(db, PIN, NOW, C, { lock: 0 })).ok).toBe(true);
  });

  it('fechadura de administração com número diferente de 0 exige 12 caracteres', async () => {
    const { db, session } = await adminFixture();
    const before = await epochOf(db);
    await expect(session.changePin(ADMIN_PIN, 'rio azul 7')).rejects.toThrow(/12/);
    expect(await epochOf(db)).toBe(before);
    await session.changePin(ADMIN_PIN, ADMIN_NEW_PIN);
    await assertHealthy(db, 1, ADMIN_NEW_PIN, before, 2);
  });

  it('com outras fechaduras no cofre a troca fica para o síndico (ID-058)', async () => {
    const { db, session } = await adminFixture(true);
    const before = await epochOf(db);
    await expect(session.changePin(ADMIN_PIN, ADMIN_NEW_PIN)).rejects.toThrow(/síndico/);
    expect(await epochOf(db)).toBe(before);
  });
});

describe('renovação local no v4', () => {
  it('M novo em todas as fechaduras; dados e auditoria recifrados; a sessão reabre', async () => {
    const { db, header: before, keys, session } = await fixture();
    await db.put('meta', { id: 'a1', ...(await encryptBytes(keys.data, new Uint8Array([1, 2]), 'audit:a1')) }, 'audit:a1');
    const rows = await rowsOf(db);
    const out = await session.renewLocalMaster(PIN);
    expect(out.dropped).toEqual([]);

    const { header, again, keys: fresh } = await assertHealthy(db, 0, PIN, before.epoch);
    expect(Array.from(header.keyId)).not.toEqual(Array.from(before.keyId));
    expect(header.locks.map((l) => l.number)).toEqual([0]);
    expect(await rowsOf(db)).not.toEqual(rows);
    expect(again.list()).toHaveLength(2);
    // A auditoria antiga continua autenticando com a chave nova (o R8 estrito a confere).
    const audit = await db.get('meta', 'audit:a1');
    expect(audit).toBeDefined();
    await expect(Session.open(db, bindSharedLock(fresh), C)).resolves.toBeDefined();
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(Error); // chave antiga
  });

  it('PIN errado conta e nada muda; com sincronização ou troca pendente recusa', async () => {
    const { db, header, session } = await fixture();
    await expect(session.renewLocalMaster('Lua cheia 7301!')).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    expect(await epochOf(db)).toBe(header.epoch);
    await db.put('meta', {} as never, 'pending-rotation');
    await expect(session.renewLocalMaster(PIN)).rejects.toBeInstanceOf(UserError);
    expect(await epochOf(db)).toBe(header.epoch);

    const synced = await fixture(SYNC_PIN, true);
    await expect(synced.session.renewLocalMaster(SYNC_PIN)).rejects.toThrow(/sincroniza/);
    expect(await epochOf(synced.db)).toBe(synced.header.epoch);
  });

  it('applyPendingRenewal libera a troca para administração e recusa fechadura de porteiro', async () => {
    const { db, header, session } = await fixture();
    await db.put('meta', { pending: true }, 'master-renewal');
    await expect(applyPendingRenewal(session, PIN)).resolves.toBe('done');
    expect(await db.get('meta', 'master-renewal')).toBeUndefined();
    await assertHealthy(db, 0, PIN, header.epoch);

    // Fechadura de porteiro (nº 7): não é administração, a troca espera.
    const two = await adminFixture(true);
    const staffId = crypto.randomUUID();
    const keys = (await attemptPin(two.db, ADMIN_PIN, NOW, C, { lock: 1 })) as { ok: true; key: Awaited<ReturnType<typeof openVaultLock>> };
    await two.db.put('staff', {
      id: staffId,
      ...(await encryptJson(keys.key.data, { id: staffId, name: 'Beto', role: 'porteiro', number: 7, active: true, updatedAt: '2026-01-01T00:00:00.000Z' }, staffContext(staffId))),
    });
    const opened = await attemptPin(two.db, PIN, NOW, C, { lock: 7 });
    if (!opened.ok) throw new Error('deveria abrir');
    const porter = await Session.open(two.db, opened.key, C);
    expect(porter.isAdminLock).toBe(false);
    await two.db.put('meta', { pending: true }, 'master-renewal');
    await expect(applyPendingRenewal(porter, PIN)).resolves.toBe('refused');
    expect(await two.db.get('meta', 'master-renewal')).toBeDefined();
  });
});

describe('pareamento no v4', () => {
  it('masterForPairing entrega o M da fechadura da sessão (confere o keyId) e o PIN errado conta', async () => {
    const { db, header, session } = await fixture();
    const m = await session.masterForPairing(PIN);
    try {
      expect(Array.from(await keyIdOfMaster(m))).toEqual(Array.from(header.keyId));
    } finally {
      m.fill(0);
    }
    await expect(session.masterForPairing('Lua cheia 7301!')).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    expect(await epochOf(db)).toBe(header.epoch); // só lê: não grava
  });

  it('com a fechadura de uma pessoa, usa o PIN dela', async () => {
    const { session } = await adminFixture();
    const m = await session.masterForPairing(ADMIN_PIN);
    expect(m.length).toBe(32);
    m.fill(0);
    await expect(session.masterForPairing(PIN)).rejects.toBeInstanceOf(WrongPinError);
  });
});

describe('entrar num condomínio com dados no v4', () => {
  it('M do condomínio em todas as fechaduras, config gravada, canário regravado, sessão reabre', async () => {
    const { db, header: before, session } = await fixture(SYNC_PIN);
    const master = randomBytes(32);
    let saved = 0;
    await session.joinCondoWithData(SYNC_PIN, master, validSyncConfig(), {
      saveBackup: async () => {
        saved++;
      },
    });
    expect(saved).toBe(1);
    expect(session.syncEnabled).toBe(true);

    const { header, again } = await assertHealthy(db, 0, SYNC_PIN, before.epoch);
    expect(Array.from(header.keyId)).toEqual(Array.from(await keyIdOfMaster(master)));
    expect(header.locks.map((l) => l.number)).toEqual([0]);
    expect(again.list()).toHaveLength(2);
    expect(again.syncEnabled).toBe(true);
  });

  it('preserva os números das fechaduras; PIN errado conta e nada muda; PIN curto recusa', async () => {
    const { db, session } = await adminFixture(true);
    const before = await epochOf(db);
    await expect(session.joinCondoWithData('chuva 9153728461', randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    expect(await epochOf(db)).toBe(before);
    await expect(session.joinCondoWithData('123', randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined })).rejects.toBeInstanceOf(UserError);

    await session.joinCondoWithData(ADMIN_PIN, randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined });
    const { header } = await assertHealthy(db, 1, ADMIN_PIN, before);
    expect(header.locks.map((l) => l.number)).toEqual([1, 7]);
    expect((await openVaultLock(header, 7, PIN)).data).toBeDefined(); // a fechadura 7 também recebeu o M novo
  });
});

describe('reparar no v4', () => {
  it('nunca no lugar: M novo, ilegíveis descartados, canário regravado, sessão reabre', async () => {
    const { db, header: before, keys, session } = await fixture();
    // Decifra, mas não é uma encomenda: ilegível por esquema (não é divergência de chave).
    await db.put('packages', { id: 'xyz', ...(await encryptJson(keys.data, { lixo: true }, 'pkg:xyz')) });
    const reopened = await Session.open(db, bindSharedLock((await openVaultLock(before, 0, PIN))), C);
    expect(reopened.unreadableCount).toBe(1);

    await session.repair(PIN);
    const { header, again } = await assertHealthy(db, 0, PIN, before.epoch);
    expect(Array.from(header.keyId)).not.toEqual(Array.from(before.keyId));
    expect(again.unreadableCount).toBe(0);
    expect(again.list()).toHaveLength(2);
    expect(await db.get('packages', 'xyz')).toBeUndefined();
  });

  it('exige administração e PIN certo; com sincronização recusa', async () => {
    const { db, header, session } = await fixture();
    await expect(session.repair('Lua cheia 7301!')).rejects.toBeInstanceOf(WrongPinError);
    expect(await epochOf(db)).toBe(header.epoch);
    const synced = await fixture(SYNC_PIN, true);
    await expect(synced.session.repair(SYNC_PIN)).rejects.toThrow(/sincroniza/);
    expect(await epochOf(synced.db)).toBe(synced.header.epoch);
  });
});

describe('restauração com cofre v4 (R3)', () => {
  /** Backup de outro aparelho (v3, PIN do backup). */
  async function backupText(code = 'ZZ999', pin = '915372') {
    // O aparelho de origem é v2 de outro lugar: sem o marcador deste aparelho v4.
    useMarkerStorage(undefined);
    try {
      const src = await openDatabase(`ops-${++n}`);
      const keys = await initializeVaultV2(src, pin, C);
      const s = await Session.open(src, keys, C);
      await s.setOperator('Zeca');
      await s.receive(input(code));
      return { text: await (await exportV3(src, pin)).text(), pin };
    } finally {
      installMarker();
    }
  }

  it('só administração; M novo com as mesmas fechaduras; lockout e canário preservados; sai do condomínio', async () => {
    const { db, header: before, session } = await fixture(SYNC_PIN, true);
    const { text, pin: bpin } = await backupText();
    await db.put('meta', { id: 'a1', ...(await encryptBytes((await attemptKeys(db, SYNC_PIN)).data, new Uint8Array([1]), 'audit:a1')) }, 'audit:a1');
    await writeLockout(db, { failures: 2, lockedUntil: 0 });
    void session;

    const keys = await restoreIntoLocked(db, parseBackup(text), bpin, { number: 0, pin: SYNC_PIN }, C);
    const { header, again } = await assertHealthy(db, 0, SYNC_PIN, before.epoch);
    // Mesmas fechaduras (número, par e salt); M e chaves novos.
    expect(header.locks.map((l) => [l.number, Array.from(l.publicKey), Array.from(l.salt)])).toEqual(
      before.locks.map((l) => [l.number, Array.from(l.publicKey), Array.from(l.salt)]),
    );
    expect(Array.from(header.keyId)).not.toEqual(Array.from(before.keyId));
    expect(again.list().map((p) => p.code)).toEqual(['ZZ999']);
    expect(await db.get('meta', 'lockout')).toBeDefined();
    expect(await db.get('meta', 'sync-config')).toBeUndefined();
    expect(await db.get('meta', 'master-renewal')).toBeUndefined();
    expect(await db.get('meta', 'audit:a1')).toBeUndefined();
    expect(await db.getAll('sync')).toEqual([]);
    expect(again.syncEnabled).toBe(false);
    // As chaves devolvidas abrem a sessão.
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();
  });

  it('fechadura sem administração é recusada e nada é apagado', async () => {
    const { db, header } = await adminFixture(true);
    const { text, pin: bpin } = await backupText();
    const packages = await rowsOf(db);
    await expect(restoreIntoLocked(db, parseBackup(text), bpin, { number: 7, pin: PIN }, C)).rejects.toBeInstanceOf(UserError);
    expect(await rowsOf(db)).toEqual(packages);
    expect(await epochOf(db)).toBe(header.epoch);
  });

  it('PIN do aparelho errado conta no bloqueio e nada é apagado', async () => {
    const { db, header } = await fixture();
    const { text, pin: bpin } = await backupText();
    const packages = await rowsOf(db);
    await expect(restoreIntoLocked(db, parseBackup(text), bpin, { number: 0, pin: 'Lua cheia 7301!' }, C)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    expect(await rowsOf(db)).toEqual(packages);
    expect(await epochOf(db)).toBe(header.epoch);
  });

  it('backup corrompido ou com PIN errado: nada é apagado, nem o cabeçalho', async () => {
    const { db, header } = await fixture();
    const { text, pin: bpin } = await backupText();
    const packages = await rowsOf(db);
    const file = JSON.parse(text) as { packages: Array<{ data: string }> };
    file.packages[0]!.data = file.packages[0]!.data.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    await expect(restoreIntoLocked(db, parseBackup(JSON.stringify(file)), bpin, { number: 0, pin: PIN }, C)).rejects.toBeInstanceOf(InvalidBackupError);
    await expect(restoreIntoLocked(db, parseBackup(text), 'Lua cheia 7301!', { number: 0, pin: PIN }, C)).rejects.toBeInstanceOf(WrongBackupPinError);
    expect((await readLockout(db)).failures).toBe(0); // PIN do backup errado não é tentativa do aparelho
    expect(await rowsOf(db)).toEqual(packages);
    expect(await epochOf(db)).toBe(header.epoch);
    expect((await db.getAll('packages')).length).toBe(2);
  });

  it('cabeçalho trocado no meio da operação: VaultChangedError e nada é apagado', async () => {
    const { db } = await fixture();
    const { text, pin: bpin } = await backupText();
    const packages = await rowsOf(db);
    // Troca real: depois do withAdmin, antes da gravação, o cabeçalho muda (a conferência está dentro da transação).
    const other = await createSharedLockVault(PIN);
    const hook = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (stores: string[], mode?: string) => {
            if (mode === 'readwrite' && stores.includes('packages')) void target.put('meta', other.header, 'vault');
            return (target.transaction as (...a: unknown[]) => unknown)(stores, mode);
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(restoreIntoLocked(hook, parseBackup(text), bpin, { number: 0, pin: PIN }, C)).rejects.toBeInstanceOf(VaultChangedError);
    expect(await rowsOf(db)).toEqual(packages);
  });

  it('arquivo v2 dizendo cofre v4 é recusado (R11)', async () => {
    const { text } = await backupText();
    const file = JSON.parse(text) as Record<string, unknown>;
    const v2 = { ...file, version: 2, vault: { version: 4, salt: 'AA==', iterations: 600000, verifier: { iv: 'AA==', data: 'AA==' } } };
    expect(() => parseBackup(JSON.stringify(v2))).toThrow(InvalidBackupError);
    expect(() => parseBackup(JSON.stringify({ ...file, version: 4 }))).toThrow(InvalidBackupError);
  });

  it('backup v3 com senha alfanumérica (qualquer formato bem formado) restaura em aparelho vazio, sem regra de senha fácil no backup', async () => {
    for (const senha of ['Girassol azul 42!', 'Portaria1!', 'portaria1', 'abc']) {
      const { text } = await backupText('ZZ998', senha);
      const db = await openDatabase(`ops-${++n}`);
      await restoreBackup(db, parseBackup(text), senha, C, { v4: { username: 'ana.sindica', password: ADMIN_PIN, newStaffName: 'Ana Sindica' } });
      await assertHealthy(db, 1, ADMIN_PIN, 0, 0);
    }
    const { text } = await backupText('ZZ997', 'ok');
    await expect(restoreBackup(await openDatabase(`ops-${++n}`), parseBackup(text), 'ok\uD800', C, { v4: { username: 'ana.sindica', password: ADMIN_PIN, newStaffName: 'Ana Sindica' } })).rejects.toThrow();
  });

  it('em aparelho vazio cria v4 só com a fechadura do síndico (sem a 0); com cofre gravado recusa', async () => {
    const { text, pin: bpin } = await backupText();
    const db = await openDatabase(`ops-${++n}`);
    const keys = await restoreBackup(db, parseBackup(text), bpin, C, { v4: { username: 'ana.sindica', password: ADMIN_PIN, newStaffName: 'Ana Sindica' } });
    const header = (await readStoredHeader(db)) as VaultHeaderV4;
    expect(header.version).toBe(4);
    expect(header.locks.map((l) => l.number)).toEqual([1]);
    expect(header.locks[0]!.wrappedSigning).toBeDefined();
    await assertHealthy(db, 1, ADMIN_PIN, 0, 0);
    const s = await Session.open(db, keys, C);
    expect(s.vaultVersion).toBe(4);
    expect(s.list().map((p) => p.code)).toEqual(['ZZ999']);

    // Já há cofre (v4): o caminho de aparelho vazio não grava por cima.
    await expect(restoreBackup(db, parseBackup(text), bpin, C, { v4: { username: 'ana.sindica', password: ADMIN_PIN, newStaffName: 'Ana Sindica' } })).rejects.toBeInstanceOf(UserError);
    // A restauração comum (v2) continua recusando cofre v4.
    await expect(restoreBackup(db, parseBackup(text), bpin, C)).rejects.toBeInstanceOf(UserError);
  });
});

async function attemptKeys(db: Db, pin: string) {
  const r = await attemptPin(db, pin, NOW, C, { lock: 0 });
  if (!r.ok) throw new Error('deveria abrir');
  return r.key;
}

describe('rekeyAll: v4 só sobre v4', () => {
  it('cabeçalho v4 novo sobre cofre v2 gravado é recusado e nada muda', async () => {
    const db = await openDatabase(`ops-${++n}`);
    const keys = await initializeVaultV2(db, PIN, C);
    const v2 = (await readStoredHeader(db))!;
    const v4 = await createSharedLockVault(PIN);
    await expect(
      rekeyAll({ db, oldKey: keys.data, expected: v2, next: v4, dropUnreadable: false, onHeaderMismatch: () => new VaultChangedError() }),
    ).rejects.toBeInstanceOf(VaultChangedError);
    expect((await readStoredHeader(db))!.version).toBe(2);
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeUndefined();
  });
});

describe('revisão do 057b: cabeçalho reposto, auxiliares e corridas', () => {
  it('restoreIntoLocked com cabeçalho antigo reposto: VaultKeyMismatchError e nada é apagado (marcador e canário)', async () => {
    const { db, header: old, session } = await fixture();
    await session.changePin(PIN, NEW_PIN);
    const rows = await rowsOf(db);
    const { text, pin: bpin } = await backupTextOf();
    // O atacante repõe o cabeçalho antigo (válido, assinado) e conhece o PIN antigo.
    await db.put('meta', old, 'vault');
    await expect(restoreIntoLocked(db, parseBackup(text), bpin, { number: 0, pin: PIN }, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    expect(await rowsOf(db)).toEqual(rows);
    expect(((await readStoredHeader(db)) as VaultHeaderV4).epoch).toBe(old.epoch);
    expect((await readLockout(db)).failures).toBe(0); // divergência de chave não conta tentativa
    // Sem o marcador local (aparelho sem localStorage), o canário do banco ainda pega.
    marker.clear();
    await expect(restoreIntoLocked(db, parseBackup(text), bpin, { number: 0, pin: PIN }, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    expect(await rowsOf(db)).toEqual(rows);
  });

  it('auxiliar que não autentica no rekey v4: VaultKeyMismatchError e nada é gravado', async () => {
    const { db, header, session } = await fixture();
    const other = await createSharedLockVault(PIN);
    await db.put('meta', { id: 'a1', ...(await encryptBytes(other.keys.data, new Uint8Array([1]), 'audit:a1')) }, 'audit:a1');
    const rows = await rowsOf(db);
    await expect(session.renewLocalMaster(PIN)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    expect(await rowsOf(db)).toEqual(rows);
    expect(await epochOf(db)).toBe(header.epoch);
  });

  it('rekey v4: auxiliares recifrados sobrevivem (inclusive os que não são JSON); falha forçada não grava nada (atomicidade)', async () => {
    const { db, header, keys, session } = await fixture(SYNC_PIN, true);
    const put = async (key: string, bytes: number[]) =>
      db.put('meta', { id: key.split(':').pop()!, ...(await encryptBytes(keys.data, new Uint8Array(bytes), key)) } as never, key as never);
    await put('audit:a1', [1, 2]);
    await put('quarantine:pkg:q1', [3]);
    await put('prev:pkg:p1', [4]);
    await put('pending-activation', [5]);
    void session;
    const admin = await openAdminLock(header, 0, SYNC_PIN);
    let next: Awaited<ReturnType<typeof rewrapAllLocks>>;
    try {
      next = await rewrapAllLocks(header, admin, randomBytes(32), { keep: [0] });
    } finally {
      closeAdmin(admin);
    }
    const snapshot = async () => JSON.stringify(await Promise.all(['audit:a1', 'quarantine:pkg:q1', 'prev:pkg:p1', 'pending-activation', 'sync-config'].map(async (k) => Array.from(((await db.get('meta', k as never)) as { iv: Uint8Array }).iv))));
    const before = await snapshot();
    const rows = await rowsOf(db);
    await expect(
      rekeyAll({ db, oldKey: keys.data, expected: header, next, dropUnreadable: false, onHeaderMismatch: () => new VaultChangedError(), beforeCommit: () => { throw new Error('falha forçada'); } }),
    ).rejects.toThrow('falha forçada');
    expect(await snapshot()).toBe(before);
    expect(await rowsOf(db)).toEqual(rows);
    expect(await epochOf(db)).toBe(header.epoch);
    expect(vaultV4MarkerEpoch()).toBe(header.epoch);

    await rekeyAll({ db, oldKey: keys.data, expected: header, next, dropUnreadable: false, onHeaderMismatch: () => new VaultChangedError() });
    for (const [k, bytes] of [['audit:a1', [1, 2]], ['quarantine:pkg:q1', [3]], ['prev:pkg:p1', [4]], ['pending-activation', [5]]] as const) {
      const rec = (await db.get('meta', k as never)) as { iv: Uint8Array; data: ArrayBuffer };
      expect(Array.from(await decryptBytes(next.keys.data, rec as never, k))).toEqual(bytes);
    }
    const cfg = (await db.get('meta', 'sync-config')) as { iv: Uint8Array; data: ArrayBuffer };
    await expect(decryptBytes(next.keys.data, cfg as never, 'sync-config')).resolves.toBeDefined();
    expect(vaultV4MarkerEpoch()).toBe(next.header.epoch);
  });

  it('com o store sync populado, sem sync-config, ou com ativação pendente: renovar, reparar e trocar PIN recusam', async () => {
    for (const setup of [
      async (db: Db, keys: { data: CryptoKey }) => db.put('sync', { rev: 1, dirty: false, info: await encryptBytes(keys.data, new Uint8Array([1]), 'syncinfo:abcd') }, 'abcd'),
      async (db: Db, keys: { data: CryptoKey }) => db.put('meta', { id: 'pending-activation', ...(await encryptBytes(keys.data, new Uint8Array([1]), 'pending-activation')) } as never, 'pending-activation'),
    ]) {
      const { db, header, keys, session } = await fixture();
      await setup(db, keys);
      for (const run of [() => session.renewLocalMaster(PIN), () => session.repair(PIN), () => session.changePin(PIN, NEW_PIN)]) {
        await expect(run()).rejects.toThrow(/sincronização/);
      }
      expect(await epochOf(db)).toBe(header.epoch);
      expect((await readLockout(db)).failures).toBe(0);
    }
  });

  it('sync que liga entre a primeira conferência e a gravação (corrida): a fila recusa', async () => {
    const { db, header, keys, session, gate } = await fixture(PIN, false, true);
    gate.arm(1, async () => {
      await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
    });
    await expect(session.renewLocalMaster(PIN)).rejects.toThrow(/sincronização/);
    gate.disarm();
    expect(await epochOf(db)).toBe(header.epoch);
  });

  it('duas renovações em paralelo: uma falha e a epoch sobe exatamente 1', async () => {
    const { db, header, session, gate } = await fixture(PIN, false, true);
    gate.arm(2);
    const out = await Promise.allSettled([session.renewLocalMaster(PIN), session.renewLocalMaster(PIN)]);
    gate.disarm();
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toMatch(/mudaram durante a operação/);
    expect(await epochOf(db)).toBe(header.epoch + 1);
    await assertHealthy(db, 0, PIN, header.epoch);
  });

  it('renovação e entrada no condomínio em paralelo: uma falha e a epoch sobe exatamente 1', async () => {
    const { db, header, session, gate } = await fixture(SYNC_PIN, false, true);
    gate.arm(2);
    const out = await Promise.allSettled([
      session.renewLocalMaster(SYNC_PIN),
      session.joinCondoWithData(SYNC_PIN, randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined }),
    ]);
    gate.disarm();
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toMatch(/mudaram durante a operação/);
    expect(await epochOf(db)).toBe(header.epoch + 1);
    await assertHealthy(db, 0, SYNC_PIN, header.epoch);
  });

  it('duas trocas de PIN em paralelo: uma falha e a epoch sobe 2 (rotação e troca de M) uma vez só', async () => {
    const { db, header, session, gate } = await fixture(PIN, false, true);
    gate.arm(2);
    const out = await Promise.allSettled([session.changePin(PIN, NEW_PIN), session.changePin(PIN, 'Chuva 915372!')]);
    gate.disarm();
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toMatch(/mudaram durante/);
    expect(await epochOf(db)).toBe(header.epoch + 2);
  });

  it('R10: a troca de M recusa com o PIN compartilhado (nº 0) convivendo com outras fechaduras', () => {
    const hand = (...numbers: number[]) => ({ locks: numbers.map((number) => ({ number })) }) as unknown as VaultHeaderV4;
    expect(() => assertCanChangeMaster(hand(0, 1))).toThrow(/PIN compartilhado/);
    expect(() => assertCanChangeMaster(hand(0, 7, 9))).toThrow(UserError);
    expect(() => assertCanChangeMaster(hand(0))).not.toThrow();
    expect(() => assertCanChangeMaster(hand(1, 7))).not.toThrow();
  });

  it('sessão v4 com o cabeçalho rebaixado para v2 no banco: troca de PIN, renovação e Reparar recusam sem contar nem gravar', async () => {
    for (const run of [
      (s: Session) => s.changePin(PIN, NEW_PIN),
      (s: Session) => s.renewLocalMaster(PIN),
      (s: Session) => s.repair(PIN),
    ]) {
      const { db, session } = await fixture();
      useMarkerStorage(undefined); // o outro cofre v2 nasce sem o marcador deste aparelho
      const dir = await openDatabase(`ops-${++n}`);
      await initializeVaultV2(dir, PIN, C);
      const v2 = (await readStoredHeader(dir))!;
      installMarker();
      marker.set('pe:cofre-v4', '1');
      await db.put('meta', v2, 'vault');
      await expect(run(session)).rejects.toBeInstanceOf(VaultTamperedError);
      expect((await readLockout(db)).failures).toBe(0);
      expect((await readStoredHeader(db))!.version).toBe(2);
    }
  });

  it('masterForPairing recusa com troca de chave pendente', async () => {
    const { db, session } = await fixture();
    await db.put('meta', {} as never, 'pending-rotation');
    await expect(session.masterForPairing(PIN)).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(0);
  });
});

describe('revisão do 057b: restauração', () => {
  it('sem ajustes no backup, de arquivo v2 antigo e v3, e com fechadura nº 1 (sessão abre com a pessoa da equipe)', async () => {
    useMarkerStorage(undefined);
    const src = await openDatabase(`ops-${++n}`);
    const srcKeys = await initializeVaultV2(src, '915372', C);
    const s = await Session.open(src, srcKeys, C);
    await s.setOperator('Zeca');
    await s.receive(input('ZZ999'));
    await s.saveStaff({ name: 'Ana Souza', role: 'sindico', number: 1, username: 'ana.souza' });
    const v3 = await (await exportV3(src, '915372')).text();
    const v2 = await legacyBackupText(src);
    await src.delete('meta', 'settings');
    const noSettings = await (await exportV3(src, '915372')).text();
    installMarker();

    // Aparelho com a fechadura de administração nº 1.
    for (const [text, hasStaff] of [[noSettings, true], [v3, true], [v2, false]] as const) {
      marker.clear(); // cada aparelho é um cofre novo
      const { db, header } = await adminFixture();
      if (!hasStaff) {
        // Backup sem a pessoa nº 1: recusa antes de apagar (quem restaura ficaria sem poder entrar).
        await expect(restoreIntoLocked(db, parseBackup(text), '915372', { number: 1, pin: ADMIN_PIN }, C)).rejects.toThrow(/equipe/);
        expect(await epochOf(db)).toBe(header.epoch);
        expect((await db.getAll('packages')).length).toBe(1);
        continue;
      }
      const keys = await restoreIntoLocked(db, parseBackup(text), '915372', { number: 1, pin: ADMIN_PIN, username: 'Ana.Souza' }, C);
      const { header: now } = await assertHealthy(db, 1, ADMIN_PIN, header.epoch);
      expect(now.locks.map((l) => l.number)).toEqual([1]);
      expect((await db.getAll('packages')).length).toBe(1);
      const opened = await Session.open(db, keys, C); // lock 1 + pessoa nº 1 restaurada
      expect(opened.lockNumber).toBe(1);
      expect(opened.operator).toBe('Ana Souza');
    }
  });

  it('restoreBackup v4 em aparelho vazio aceita backup com PIN fraco (121212) e abre só com a senha do síndico', async () => {
    useMarkerStorage(undefined);
    const src = await openDatabase(`ops-${++n}`);
    await initializeVaultV2(src, '121212', C);
    const text = await (await exportV3(src, '121212')).text();
    installMarker();
    const db = await openDatabase(`ops-${++n}`);
    const keys = await restoreBackup(db, parseBackup(text), '121212', C, { v4: { username: 'ana.sindica', password: ADMIN_PIN, newStaffName: 'Ana Sindica' } });
    expect(((await readStoredHeader(db)) as VaultHeaderV4).locks.map((l) => l.number)).toEqual([1]);
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();
    await assertHealthy(db, 1, ADMIN_PIN, 0, 0);
  });
});

/** Backup v3 de um aparelho v2 qualquer (PIN do backup devolvido). */
async function backupTextOf(pin = '915372') {
  useMarkerStorage(undefined);
  try {
    const src = await openDatabase(`ops-${++n}`);
    const keys = await initializeVaultV2(src, pin, C);
    const s = await Session.open(src, keys, C);
    await s.setOperator('Zeca');
    await s.receive(input('ZZ999'));
    return { text: await (await exportV3(src, pin)).text(), pin };
  } finally {
    installMarker();
  }
}
