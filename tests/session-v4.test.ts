import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLockedVault, createSharedLockVault, openVaultLock, type VaultHeaderV4 } from '../src/crypto/locks';
import { createVault, encryptBytes, encryptJson, randomBytes } from '../src/crypto/vault';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, readLockout, wipe, type Db } from '../src/db/database';
import { migrateVault } from '../src/db/migration';
import { attemptPin, bindSharedLock } from '../src/db/pin';
import { rekeyAll } from '../src/db/rekey';
import { applyPendingRenewal } from '../src/db/sync-setup';
import { joinReceived, startJoin, type ReceivedEnv } from '../src/db/sync-join';
import { planRecoveryJoin } from '../src/db/sync-recovery';
import { validSyncConfig } from './helpers/sync-config';
import { staffContext } from '../src/db/contexts';
import { initializeVault, Session } from '../src/db/session';
import {
  assertNotDowngraded,
  clearVaultV4Marker,
  markVaultV4,
  readStoredHeader,
  sameStoredHeader,
  sealVaultEpoch,
  useMarkerStorage,
  V4_MARKER,
  VAULT_EPOCH_KEY,
  vaultV4MarkerEpoch,
} from '../src/db/vault-header';
import { UserError, VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../src/errors';
import { exportV3 } from './helpers/backup-fixtures';

const C = passthroughCoordinator;
const PIN = '482915';
const ADMIN_PIN = '4829153076';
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

/** localStorage de mentira (o ambiente é node). */
function fakeStorage() {
  const map = new Map<string, string>();
  useMarkerStorage({
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  } as Storage);
  return map;
}
afterEach(() => {
  useMarkerStorage(undefined);
});

/** Cofre v4 criado direto no banco (o app ainda não migra): fechadura 0 com PIN, canário gravado. */
async function v4Db() {
  const db = await openDatabase(`v4-${++n}`);
  const { header, keys } = await createSharedLockVault(PIN);
  await db.put('meta', header, 'vault');
  await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
  return { db, header, keys: bindSharedLock(keys) };
}

const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });

describe('leitura do cabeçalho (R6)', () => {
  it('v4 válido lê; v4 com chave extra ou blob truncado é VaultTamperedError; v5 pede recarregar', async () => {
    const { db, header } = await v4Db();
    expect((await readStoredHeader(db))!.version).toBe(4);

    await db.put('meta', { ...header, extra: 1 } as unknown as VaultHeaderV4, 'vault');
    await expect(readStoredHeader(db)).rejects.toBeInstanceOf(VaultTamperedError);

    const cut = structuredClone(header);
    cut.verifier = { iv: cut.verifier.iv, data: cut.verifier.data.slice(0, 4) };
    await db.put('meta', cut, 'vault');
    await expect(readStoredHeader(db)).rejects.toBeInstanceOf(VaultTamperedError);

    await db.put('meta', { ...header, version: 5 } as unknown as VaultHeaderV4, 'vault');
    await expect(readStoredHeader(db)).rejects.toThrow(/Recarregue/);
    expect(await readStoredHeader(await openDatabase(`v4-vazio-${++n}`))).toBeUndefined();
  });

  it('sameStoredHeader: v2 nunca é igual a v4; v4 compara byte a byte', async () => {
    const { header } = await v4Db();
    const other = await createSharedLockVault(PIN);
    const dir = await openDatabase(`v2-${++n}`);
    await initializeVault(dir, PIN, C);
    const v2 = (await readStoredHeader(dir))!;
    expect(sameStoredHeader(v2, header)).toBe(false);
    expect(sameStoredHeader(header, v2)).toBe(false);
    expect(sameStoredHeader(header, structuredClone(header))).toBe(true);
    expect(sameStoredHeader(header, other.header)).toBe(false);
    expect(sameStoredHeader(v2, v2)).toBe(true);
  });
});

describe('desbloqueio v4 (attemptPin)', () => {
  it('abre pela fechadura 0; PIN errado e número inexistente somam 1; o bloqueio é global', async () => {
    const { db } = await v4Db();
    const ok = await attemptPin(db, PIN, NOW, C, { lock: 0 });
    expect(ok.ok).toBe(true);
    const wrong = await attemptPin(db, '730164', NOW, C, { lock: 0 });
    expect(wrong).toMatchObject({ ok: false, reason: 'wrong', failures: 1 });
    const missing = await attemptPin(db, PIN, NOW, C, { lock: 9 });
    expect(missing).toMatchObject({ ok: false, reason: 'wrong', failures: 2 });
    for (let i = 0; i < 3; i++) await attemptPin(db, '730164', NOW, C, { lock: 9 });
    // 5 erros: bloqueou também o número 0.
    expect(await attemptPin(db, PIN, NOW, C, { lock: 0 })).toMatchObject({ ok: false, reason: 'locked' });
    expect((await readLockout(db)).failures).toBe(5);
  });

  it('assinatura adulterada e erro de formato lançam e NÃO contam tentativa', async () => {
    const { db, header } = await v4Db();
    const bad = structuredClone(header);
    bad.signature[3]! ^= 1;
    await db.put('meta', bad, 'vault');
    await expect(attemptPin(db, PIN, NOW, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError);
    expect((await readLockout(db)).failures).toBe(0);

    // Formato inválido (lido antes de reservar a tentativa).
    await db.put('meta', { ...header, extra: 1 } as unknown as VaultHeaderV4, 'vault');
    await expect(attemptPin(db, PIN, NOW, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError);
    expect((await readLockout(db)).failures).toBe(0);

    // Assinatura inválida só descoberta na abertura (formato ok): a reserva é desfeita.
    await db.put('meta', bad, 'vault');
    await expect(attemptPin(db, PIN, NOW, C)).rejects.toBeInstanceOf(VaultTamperedError);
    expect((await readLockout(db)).failures).toBe(0);
  });

  it('v1/v2 com o marcador local ou o canário gravado: VaultTamperedError sem contar tentativa (R3)', async () => {
    fakeStorage();
    const db = await openDatabase(`v2-${++n}`);
    await initializeVault(db, PIN, C);
    markVaultV4(3);
    await expect(attemptPin(db, PIN, NOW, C)).rejects.toBeInstanceOf(VaultTamperedError);
    expect((await readLockout(db)).failures).toBe(0);
    clearVaultV4Marker();
    expect((await attemptPin(db, PIN, NOW, C)).ok).toBe(true);
    await db.put('meta', { id: VAULT_EPOCH_KEY, iv: new Uint8Array(12), data: new ArrayBuffer(16) }, VAULT_EPOCH_KEY);
    await expect(attemptPin(db, PIN, NOW, C)).rejects.toBeInstanceOf(VaultTamperedError);
  });
});

describe('Session.open com cofre v4', () => {
  it('banco vazio abre; registros decifram e voltam ao reabrir', async () => {
    const { db, keys } = await v4Db();
    const s = await Session.open(db, keys, C);
    expect(s.vaultVersion).toBe(4);
    await s.setOperator('Ana');
    await s.receive(input('AB123'));
    const again = await Session.open(db, bindSharedLock(await openVaultLock((await readStoredHeader(db)) as VaultHeaderV4, 0, PIN)), C);
    expect(again.list()).toHaveLength(1);
  });

  it('R15: canário ausente, de outra epoch ou ilegível recusa; igual abre', async () => {
    const { db, header, keys } = await v4Db();
    await Session.open(db, keys, C);
    await db.delete('meta', VAULT_EPOCH_KEY);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);

    const ahead = { ...header, epoch: header.epoch + 1 };
    await db.put('meta', await sealVaultEpoch(keys.data, ahead), VAULT_EPOCH_KEY);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    const behind = { ...header, epoch: header.epoch - 1 };
    await db.put('meta', await sealVaultEpoch(keys.data, behind), VAULT_EPOCH_KEY);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);

    // Canário de outro M não decifra.
    const other = await createSharedLockVault(PIN);
    await db.put('meta', await sealVaultEpoch(other.keys.data, header), VAULT_EPOCH_KEY);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);

    await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();
  });

  it('R15: marcador local com epoch maior que a do cabeçalho recusa; a abertura atualiza o marcador', async () => {
    const map = fakeStorage();
    const { db, header, keys } = await v4Db();
    await Session.open(db, keys, C);
    expect(vaultV4MarkerEpoch()).toBe(header.epoch);
    markVaultV4(header.epoch + 5);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    map.set(V4_MARKER, String(header.epoch));
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();
    markVaultV4(1); // nunca diminui
    expect(vaultV4MarkerEpoch()).toBe(header.epoch);
  });

  it('R8 estrito: registro que não autentica recusa, mesmo havendo outros legíveis; esquema inválido não conta', async () => {
    const { db, keys } = await v4Db();
    const s = await Session.open(db, keys, C);
    await s.setOperator('Ana');
    await s.receive(input('AB123'));
    await s.receive(input('CD456'));
    const rows = await db.getAll('packages');
    const tampered = { ...rows[0]!, data: rows[0]!.data.slice(0) };
    new Uint8Array(tampered.data)[0]! ^= 1;
    await db.put('packages', tampered);
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);

    // Decifra, mas não é uma encomenda: segue o caminho de "corrompido" de hoje.
    const fixed = await openDatabase(`v4-${++n}`);
    const fresh = await createSharedLockVault(PIN);
    await fixed.put('meta', fresh.header, 'vault');
    await fixed.put('meta', await sealVaultEpoch(fresh.keys.data, fresh.header), VAULT_EPOCH_KEY);
    const blob = await encryptJson(fresh.keys.data, { lixo: true }, 'pkg:xyz');
    await fixed.put('packages', { id: 'xyz', ...blob });
    const ok = await Session.open(fixed, bindSharedLock(fresh.keys), C);
    expect(ok.unreadableCount).toBe(1);
  });

  it('R8 estrito: auditoria ou sync-config que não autentica recusa; todos ilegíveis recusa', async () => {
    const { db, keys } = await v4Db();
    const other = await createSharedLockVault(PIN);
    await db.put('meta', { id: 'a1', ...(await encryptBytes(other.keys.data, new Uint8Array([1]), 'audit:a1')) }, 'audit:a1');
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
    await db.delete('meta', 'audit:a1');
    await db.put('meta', { id: 'sync-config', ...(await encryptBytes(other.keys.data, new Uint8Array([1]), 'sync-config')) }, 'sync-config');
    await expect(Session.open(db, keys, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
  });

  it('v2 imposto sobre um aparelho v4 (canário ou marcador) é recusado', async () => {
    fakeStorage();
    const { db, keys } = await v4Db();
    await Session.open(db, keys, C);
    const dir = await openDatabase(`v2-${++n}`);
    const v2keys = await initializeVault(dir, PIN, C);
    await db.put('meta', (await readStoredHeader(dir))!, 'vault');
    await expect(Session.open(db, v2keys, C)).rejects.toBeInstanceOf(VaultTamperedError);
    await expect(assertNotDowngraded(db, (await readStoredHeader(db))!)).rejects.toBeInstanceOf(VaultTamperedError);
  });

  it('v1/v2 abre como hoje (sem R8 estrito)', async () => {
    const db = await openDatabase(`v2-${++n}`);
    const keys = await initializeVault(db, PIN, C);
    const s = await Session.open(db, keys, C);
    await s.setOperator('Ana');
    await s.receive(input('AB123'));
    await s.receive(input('CD456'));
    const rows = await db.getAll('packages');
    const bad = { ...rows[0]!, data: rows[0]!.data.slice(0) };
    new Uint8Array(bad.data)[0]! ^= 1;
    await db.put('packages', bad);
    const again = await Session.open(db, keys, C);
    expect(again.unreadableCount).toBe(1);
  });
});

const staffRow = async (key: CryptoKey, number: number, id: string = crypto.randomUUID(), active = true) => ({
  id,
  ...(await encryptJson(key, { id, name: 'Ana Souza', role: 'porteiro', number, active, updatedAt: '2026-01-01T00:00:00.000Z' }, staffContext(id))),
});

describe('fechadura da pessoa (amarrada às chaves)', () => {
  async function lockedDb(lockNumber: number) {
    const db = await openDatabase(`v4-${++n}`);
    const { header, keys } = await createLockedVault(lockNumber, ADMIN_PIN);
    await db.put('meta', header, 'vault');
    await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
    return { db, header, keys };
  }

  it('fechadura 5 com exatamente 1 pessoa ativa nº 5 preenche operador, staffId e lockNumber; setOperator é recusado', async () => {
    const { db, keys } = await lockedDb(5);
    const row = await staffRow(keys.data, 5);
    await db.put('staff', row);
    const opened = await attemptPin(db, ADMIN_PIN, NOW, C, { lock: 5 });
    if (!opened.ok) throw new Error('deveria abrir');
    const s = await Session.open(db, opened.key, C);
    expect(s.operator).toBe('Ana Souza');
    expect(s.staffId).toBe(row.id);
    expect(s.lockNumber).toBe(5);
    await expect(s.setOperator('Outro')).rejects.toBeInstanceOf(UserError);
    // Depois de recifrar o operador continua o da fechadura.
    expect(s.operator).toBe('Ana Souza');
  });

  it('sem a pessoa, com a pessoa inativa ou com duas ativas de mesmo número: recusa', async () => {
    const { db, keys } = await lockedDb(5);
    const open = async () => {
      const r = await attemptPin(db, ADMIN_PIN, NOW, C, { lock: 5 });
      if (!r.ok) throw new Error('deveria abrir');
      return Session.open(db, r.key, C);
    };
    await expect(open()).rejects.toBeInstanceOf(UserError);
    await db.put('staff', await staffRow(keys.data, 5, undefined, false));
    await expect(open()).rejects.toBeInstanceOf(UserError);
    await db.put('staff', await staffRow(keys.data, 5));
    await db.put('staff', await staffRow(keys.data, 5));
    await expect(open()).rejects.toBeInstanceOf(UserError);
  });

  it('chaves sem fechadura amarrada, fechadura fora do cabeçalho e lock >= 1 em v1/v2 são recusados; reamarrar é recusado', async () => {
    const { db, header, keys } = await v4Db();
    const raw = await openVaultLock(header, 0, PIN); // sem attemptPin: não amarrada
    await expect(Session.open(db, raw, C)).rejects.toBeInstanceOf(UserError);
    expect(() => bindSharedLock(keys)).toThrow(); // já amarrada
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();

    // Chaves da fechadura 0 diante de um cofre que só tem a fechadura 5.
    const only5 = await lockedDb(5);
    await expect(Session.open(only5.db, bindSharedLock(await openVaultLock(header, 0, PIN)), C)).rejects.toBeInstanceOf(UserError);

    // Chaves da fechadura 5 (via attemptPin) diante de um cofre v2.
    await only5.db.put('staff', await staffRow(only5.keys.data, 5));
    const five = await attemptPin(only5.db, ADMIN_PIN, NOW, C, { lock: 5 });
    if (!five.ok) throw new Error('deveria abrir');
    const old = await openDatabase(`v2-${++n}`);
    await initializeVault(old, PIN, C);
    await expect(Session.open(old, five.key, C)).rejects.toBeInstanceOf(UserError);
  });

  it('fechadura 0 mantém o fluxo de operador', async () => {
    const shared = await v4Db();
    const s = await Session.open(shared.db, shared.keys, C);
    expect(s.staffId).toBeUndefined();
    expect(s.lockNumber).toBe(0);
    await s.setOperator('Beto');
    expect(s.operator).toBe('Beto');
  });

  it('checkPin da sessão usa a fechadura que abriu (e conta no bloqueio global)', async () => {
    const { db, keys } = await v4Db();
    const s = await Session.open(db, keys, C);
    expect(await s.checkPin(PIN)).toEqual({ ok: true });
    expect(await s.checkPin('730164')).toMatchObject({ ok: false, reason: 'wrong' });
    expect((await readLockout(db)).failures).toBe(1);
  });
});

describe('R8 estrito: grupos auxiliares', () => {
  const foreign = () => createSharedLockVault(PIN);
  const bad = async (context: string) => ({ id: 'x', ...(await encryptBytes((await foreign()).keys.data, new Uint8Array([1]), context)) });

  it('quarantine:*, prev:*, pending-activation e blobs info do store sync que não autenticam recusam', async () => {
    for (const [name, put] of [
      ['quarantine', async (db: Db) => db.put('meta', await bad('quarantine:x'), 'quarantine:x')],
      ['prev', async (db: Db) => db.put('meta', await bad('prev:x'), 'prev:x')],
      ['pending-activation', async (db: Db) => db.put('meta', await bad('pending-activation'), 'pending-activation')],
      ['sync info', async (db: Db) => {
        const { iv, data } = await bad('syncinfo:abcd');
        await db.put('sync', { rev: 1, dirty: false, info: { iv, data } }, 'abcd');
      }],
    ] as const) {
      const { db, keys } = await v4Db();
      await put(db);
      await expect(Session.open(db, keys, C), name).rejects.toBeInstanceOf(VaultKeyMismatchError);
    }
  });

  it('esses grupos legíveis com a chave certa abrem', async () => {
    const { db, keys } = await v4Db();
    await db.put('meta', { id: 'x', ...(await encryptBytes(keys.data, new Uint8Array([1]), 'quarantine:x')) }, 'quarantine:x');
    await db.put('meta', { id: 'x', ...(await encryptBytes(keys.data, new Uint8Array([1]), 'prev:x')) }, 'prev:x');
    const info = await encryptBytes(keys.data, new Uint8Array([1]), 'syncinfo:abcd');
    await db.put('sync', { rev: 1, dirty: false, info }, 'abcd');
    await expect(Session.open(db, keys, C)).resolves.toBeDefined();
  });
});

describe('corrida na abertura', () => {
  it('cabeçalho trocado durante a leitura vira VaultChangedError, nunca VaultKeyMismatchError', async () => {
    const { db, keys } = await v4Db();
    const other = await createSharedLockVault(PIN);
    // Divergência real (canário ausente), mas outra aba troca o cofre justo quando o canário é lido.
    await db.delete('meta', VAULT_EPOCH_KEY);
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'get') {
          return async (store: 'meta', key: string) => {
            if (key === VAULT_EPOCH_KEY) await db.put('meta', other.header, 'vault');
            return target.get(store, key as never);
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(Session.open(racing, keys, C)).rejects.toBeInstanceOf(VaultChangedError);
  });
});

describe('marcador local', () => {
  it('nunca diminui, valor ilegível conta como presente e storage que lança vira null', () => {
    const map = fakeStorage();
    markVaultV4(5);
    markVaultV4(2);
    expect(vaultV4MarkerEpoch()).toBe(5);
    map.set(V4_MARKER, 'lixo');
    expect(vaultV4MarkerEpoch()).toBe(0);
    useMarkerStorage({
      getItem: () => {
        throw new Error('bloqueado');
      },
      setItem: () => {
        throw new Error('bloqueado');
      },
      removeItem: () => {
        throw new Error('bloqueado');
      },
    } as unknown as Storage);
    expect(vaultV4MarkerEpoch()).toBeNull();
    expect(() => markVaultV4(1)).not.toThrow();
    expect(() => clearVaultV4Marker()).not.toThrow();
  });
});

describe('createSharedLockVault: PIN existente', () => {
  it('recusa PIN com letra mesmo com existingPin', async () => {
    await expect(createSharedLockVault('12345a', { existingPin: true })).rejects.toBeInstanceOf(UserError);
    await expect(createSharedLockVault('12345', { existingPin: true })).rejects.toBeInstanceOf(UserError);
  });
});

describe('fail-closed: nada grava v2 por cima de um cofre v4', () => {
  /** Sessão v4 de verdade (aberta pela fechadura 0). */
  async function v4Session() {
    const f = await v4Db();
    const s = await Session.open(f.db, f.keys, C);
    await s.setOperator('Ana');
    await s.receive(input('AB123'));
    return { ...f, s };
  }
  /** Sessão v2 aberta; depois o cabeçalho gravado vira v4 (mesmo PIN). */
  async function v2ThenV4() {
    const db = await openDatabase(`fc-${++n}`);
    const keys = await initializeVault(db, PIN, C);
    const s = await Session.open(db, keys, C);
    await s.setOperator('Ana');
    await s.receive(input('AB123'));
    const v4 = await createSharedLockVault(PIN);
    await db.put('meta', v4.header, 'vault');
    return { db, s, keys, v4 };
  }
  const stillV4 = async (db: Db, v4: VaultHeaderV4) => {
    const now = (await db.get('meta', 'vault')) as VaultHeaderV4;
    expect(sameStoredHeader(now, v4)).toBe(true);
  };

  it('sessão v4: changePin, renewLocalMaster e repair recusam e o cabeçalho segue v4', async () => {
    for (const run of [
      (s: Session) => s.changePin(PIN, '730164'),
      (s: Session) => s.renewLocalMaster(PIN),
      (s: Session) => s.repair(PIN),
    ]) {
      const { db, header, s } = await v4Session();
      await expect(run(s)).rejects.toBeInstanceOf(UserError);
      await stillV4(db, header);
      await expect(Session.open(db, (await attemptKeys(db)), C)).resolves.toBeDefined(); // o aparelho continua abrindo
    }
  });

  it('sessão v4 com a marca master-renewal: applyPendingRenewal recusa e não regrava o cabeçalho', async () => {
    const { db, header, s } = await v4Session();
    await db.put('meta', { pending: true }, 'master-renewal');
    await expect(applyPendingRenewal(s, PIN)).resolves.toBe('refused');
    await stillV4(db, header);
    expect(await db.get('meta', 'master-renewal')).toBeDefined();
  });

  it('rekeyAll com cofre v4 gravado recusa "no lugar" e recusa um cabeçalho v2 novo', async () => {
    const { db, header, keys } = await v4Db();
    const v2 = await createVault(PIN);
    for (const next of [undefined, v2]) {
      await expect(
        rekeyAll({ db, oldKey: keys.data, expected: header, next, dropUnreadable: false, onHeaderMismatch: () => new VaultChangedError() }),
      ).rejects.toBeInstanceOf(VaultChangedError);
      await stillV4(db, header);
    }
  });

  it('sessão v2 sobre v4 gravado: changePin, renewLocalMaster, repair, adoptRotatedMaster e joinCondoWithData recusam', async () => {
    const runs: Array<(s: Session) => Promise<unknown>> = [
      (s) => s.changePin(PIN, '730164'),
      (s) => s.renewLocalMaster(PIN),
      (s) => s.repair(PIN),
      async (s) => s.adoptRotatedMaster(await createVault(PIN), async () => () => undefined),
      (s) => s.joinCondoWithData('48291573', randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined }),
    ];
    for (const run of runs) {
      const { db, s, v4 } = await v2ThenV4();
      await expect(run(s)).rejects.toBeInstanceOf(Error);
      await stillV4(db, v4.header);
    }
  });

  it('restoreBackup recusa com v4 gravado e não apaga nada', async () => {
    const src = await openDatabase(`fc-${++n}`);
    await initializeVault(src, PIN, C);
    const text = await (await exportV3(src, PIN)).text();
    const { db, v4 } = await v2ThenV4();
    await expect(restoreBackup(db, parseBackup(text), PIN, C)).rejects.toThrow(/síndico/);
    await stillV4(db, v4.header);
    expect((await db.getAll('packages')).length).toBe(1);
  });

  it('entrada num condomínio (startJoin, planRecoveryJoin, create) e initializeVault com v4 gravado recusam', async () => {
    const { db, header } = await v4Db();
    const deps = { transport: {} as never, origin: 'https://sync.test' };
    await expect(startJoin(db, deps, { qrText: 'x' })).rejects.toThrow(/já tem dados/);
    await expect(planRecoveryJoin(db, deps, { codeText: 'x' })).rejects.toThrow(/já tem dados/);
    await expect(initializeVault(db, PIN, C)).rejects.toBeInstanceOf(UserError);
    const env = {
      db,
      deps,
      withData: false,
      token: 't',
      deviceId: 'd',
      condoId: 'c',
      epoch: 'e',
      jseq: null,
      open: async () => ({ m: randomBytes(32) }),
      live: () => true,
      leaveServer: async () => undefined,
      release: () => undefined,
    } as unknown as ReceivedEnv;
    await expect(joinReceived(env).create('48291573')).rejects.toThrow(/configurado/);
    await stillV4(db, header);
  });

  it('migrateVault com v4: current, sem tocar no cabeçalho', async () => {
    const { db, header, keys } = await v4Db();
    expect((await migrateVault(db, keys, C)).status).toBe('current');
    await stillV4(db, header);
  });

  it('restauração em aparelho v2 continua funcionando (regressão)', async () => {
    const src = await openDatabase(`fc-${++n}`);
    await initializeVault(src, PIN, C);
    const text = await (await exportV3(src, PIN)).text();
    const dest = await openDatabase(`fc-${++n}`);
    await initializeVault(dest, PIN, C);
    await expect(restoreBackup(dest, parseBackup(text), PIN, C)).resolves.toBeDefined();
  });

  it('wipe limpa o marcador', async () => {
    const map = fakeStorage();
    markVaultV4(2);
    expect(map.has(V4_MARKER)).toBe(true);
    const db = await openDatabase(`fc-${++n}`);
    await wipe(db);
    expect(map.has(V4_MARKER)).toBe(false);
  });
});

async function attemptKeys(db: Db) {
  const r = await attemptPin(db, PIN, NOW, C, { lock: 0 });
  if (!r.ok) throw new Error('deveria abrir');
  return r.key;
}
