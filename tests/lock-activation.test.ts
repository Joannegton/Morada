import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openVaultLock } from '../src/crypto/locks';
import { decryptJson, openVault, type VaultKeys } from '../src/crypto/vault';
import { passthroughCoordinator, type VaultChange } from '../src/db/coordination';
import { openDatabase, readLockout, wipeAll, type Db, type StoredRecord } from '../src/db/database';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { exportV3 } from './helpers/backup-fixtures';
import { migrateToLocks, migrateVault } from '../src/db/migration';
import { startPairing } from '../src/db/sync-pair-host';
import { startJoin, type JoinDeps } from '../src/db/sync-join';
import { createSyncTransport } from '../src/db/sync-transport';
import { createV1Database, V1_PIN } from './helpers/v1-fixture';
import { attemptPin, openedLockOf } from '../src/db/pin';
import { initializeVault, Session } from '../src/db/session';
import { staffContext } from '../src/db/contexts';
import { sealSyncConfig } from '../src/db/sync-store';
import { activationBlocker } from '../src/db/sync-setup';
import { assertNotDowngraded, markVaultV4, readStoredHeader, useMarkerStorage, V4_MARKER, VAULT_EPOCH_KEY, vaultV4MarkerEpoch } from '../src/db/vault-header';
import { UnknownVaultVersionError, VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../src/errors';
import { tamperedInfo } from '../src/ui/tampered';
import { errorMessage, handleError, setTamperedHandler } from '../src/ui/common';
import { MAX_EPOCH } from '../src/crypto/locks';
import { readVaultHeader } from './helpers/header';
import { activate, C, newDeviceV4, SYNC_PIN } from './helpers/sync-harness';
import { createFakeSyncServer } from './helpers/fake-sync-server';
import { validSyncConfig } from './helpers/sync-config';
import { initializeVaultV2 } from './helpers/vault-v2';

const PIN = '482915';
const NEW_PW = 'Girassol azul 42!'; // senha nova (cofre novo): 8+ caracteres com número, maiúscula e especial; passa no R4
const WEAK_PIN = '121212'; // fora das regras de PIN novo: a migração não pode recusá-lo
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
beforeEach(() => {
  marker = new Map<string, string>();
  useMarkerStorage({
    getItem: (k: string) => marker.get(k) ?? null,
    setItem: (k: string, v: string) => void marker.set(k, v),
    removeItem: (k: string) => void marker.delete(k),
  } as Storage);
});
afterEach(() => {
  useMarkerStorage(undefined);
  vi.restoreAllMocks();
});

const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });

/** Cofre v2 com dados de todos os tipos, desbloqueado como o app faz (attemptPin). */
async function seededV2(pin = PIN) {
  const db = await openDatabase(`lock-act-${++n}`);
  const keys0 = await initializeVaultV2(db, pin, C);
  const s0 = await Session.open(db, keys0, C);
  await s0.setOperator('Porteiro');
  const pkg = await s0.receive(input('AAA111'));
  await s0.updateSettings({ retentionDays: 45 });
  await s0.saveStaff({ name: 'Ana', role: 'porteiro', number: 7 });
  await s0.saveContact('', '302', [{ phone: '11999990000' }]);
  await s0.addAudit({ type: 'teste', at: new Date().toISOString(), by: 'Porteiro', deviceLabel: 'Aparelho' });
  const cfg = validSyncConfig();
  await db.put('meta', await sealSyncConfig(keys0.data, cfg), 'sync-config');
  s0.dispose();
  const r = await attemptPin(db, pin, Date.now, C, { lock: 0 });
  if (!r.ok) throw new Error('PIN');
  return { db, keys: r.key, pkgId: pkg.id, cfg };
}

/** Cofre v2 pequeno só para gerar arquivos de backup. */
async function oldV2Source() {
  const src = await openDatabase(`lock-act-${++n}`);
  const k = await initializeVaultV2(src, PIN, C);
  const s = await Session.open(src, k, C);
  await s.setOperator('Porteiro');
  await s.receive(input('BKP001'));
  s.dispose();
  return src;
}

/** Arquivo de backup (v3) de um cofre v2 pequeno. Gerar ANTES de qualquer marcador: o v2 de origem não pode ser rebaixamento. */
async function backupText(): Promise<string> {
  return (await exportV3(await oldV2Source(), PIN)).text();
}

const snapshot = async (db: Db) => ({
  packages: await db.getAll('packages'),
  signatures: await db.getAll('signatures'),
  contacts: await db.getAll('contacts'),
  staff: await db.getAll('staff'),
  settings: await db.get('meta', 'settings'),
  syncConfig: await db.get('meta', 'sync-config'),
  audit: (await db.getAllKeys('meta')).filter((k) => String(k).startsWith('audit:')),
});

function failNth(method: 'put' | 'delete', nth: number) {
  const original = IDBObjectStore.prototype[method] as (...a: unknown[]) => IDBRequest;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    if (++calls === nth) throw new Error('falha simulada');
    return original.apply(this, args);
  } as never);
}

describe('cofre novo (initializeVault)', () => {
  it('nasce v4, com a fechadura 0, canário e marcador; as chaves vêm amarradas à fechadura 0', async () => {
    const db = await openDatabase(`lock-act-${++n}`);
    const keys = await initializeVault(db, NEW_PW, C);
    const header = await readStoredHeader(db);
    expect(header?.version).toBe(4);
    expect(header?.version === 4 && header.locks.map((l) => l.number)).toEqual([0]);
    expect(header?.version === 4 && header.epoch).toBe(1);
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeDefined();
    expect(vaultV4MarkerEpoch()).toBe(1);
    expect(openedLockOf(keys)).toBe(0);
    const s = await Session.open(db, keys, C);
    expect(s.vaultVersion).toBe(4);
    await s.setOperator('Porteiro');
    await s.receive(input('NOVO1'));
    s.dispose();
    // O desbloqueio seguinte abre pela fechadura 0 com o PIN.
    const again = await attemptPin(db, NEW_PW, Date.now, C, { lock: 0 });
    expect(again.ok).toBe(true);
    expect((await attemptPin(db, '159357', Date.now, C, { lock: 0 })).ok).toBe(false);
  });

  it('segunda configuração é recusada e não troca o cofre', async () => {
    const db = await openDatabase(`lock-act-${++n}`);
    await initializeVault(db, NEW_PW, C);
    const before = await db.get('meta', 'vault');
    await expect(initializeVault(db, 'Lua cheia 7301!', C)).rejects.toThrow(/já foi configurado/);
    expect(await db.get('meta', 'vault')).toEqual(before);
  });
});

describe('migração v2 -> v4 (migrateToLocks)', () => {
  it('migra com o mesmo PIN, sem recifrar nada: dados, ajustes, equipe, telefones, sync-config e auditoria seguem legíveis', async () => {
    const { db, keys, cfg } = await seededV2();
    const v2 = (await readVaultHeader(db))!;
    const before = await snapshot(db);
    const events: VaultChange[] = [];
    const coord = { ...C, announce: (c: VaultChange) => void events.push(c) };

    const out = await migrateToLocks(db, keys, PIN, coord);
    expect(out.status).toBe('migrated');
    // Nenhum registro foi tocado (o M é o mesmo).
    expect(await snapshot(db)).toEqual(before);
    const header = await readStoredHeader(db);
    if (header?.version !== 4) throw new Error('v4');
    expect(header.epoch).toBe(1);
    expect(header.locks.map((l) => l.number)).toEqual([0]);
    expect(Array.from(header.keyId)).toEqual(Array.from((v2 as { keyId: Uint8Array }).keyId));
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeDefined();
    expect(vaultV4MarkerEpoch()).toBe(1);
    expect(events).toEqual(['pin-changed']);
    expect(openedLockOf(out.keys)).toBe(0);

    // A sessão abre e tudo decifra com as MESMAS chaves.
    const s = await Session.open(db, out.keys, C);
    expect(s.vaultVersion).toBe(4);
    expect(s.list().map((p) => p.code)).toEqual(['AAA111']);
    expect(s.settings.retentionDays).toBe(45);
    expect((await s.listStaff()).map((p) => p.name)).toEqual(['Ana']);
    expect((await s.listContacts()).map((c) => c.unit)).toEqual(['302']);
    expect(s.unreadableCount).toBe(0);
    const staffRaw = (await db.getAll('staff'))[0] as StoredRecord;
    expect(await decryptJson(keys.data, staffRaw, staffContext(staffRaw.id))).toMatchObject({ name: 'Ana' });
    expect(cfg.condoId).toBeDefined();
    s.dispose();

    // No desbloqueio seguinte, o PIN antigo abre a fechadura 0 e o v2 deixou de existir.
    const again = await attemptPin(db, PIN, Date.now, C, { lock: 0 });
    expect(again.ok).toBe(true);
    if (again.ok) expect(openedLockOf(again.key)).toBe(0);
    await expect(openVault(PIN, v2 as never)).resolves.toBeDefined(); // o cabeçalho v2 antigo ainda abre o M (por isso o marcador recusa v2)
  });

  it('PIN fora das regras de PIN novo (121212) migra', async () => {
    const { db, keys } = await seededV2(WEAK_PIN);
    expect((await migrateToLocks(db, keys, WEAK_PIN, C)).status).toBe('migrated');
    const h = await readStoredHeader(db);
    if (h?.version !== 4) throw new Error('v4');
    await expect(openVaultLock(h, 0, WEAK_PIN)).resolves.toBeDefined();
  });

  it('queda no meio (a gravação do canário falha): fica tudo v2, sem marcador; a próxima abertura migra', async () => {
    const { db, keys } = await seededV2();
    const v2 = await db.get('meta', 'vault');
    failNth('put', 2); // 1ª = cabeçalho, 2ª = canário, na mesma transação
    const out = await migrateToLocks(db, keys, PIN, C);
    vi.restoreAllMocks();
    expect(out.status).toBe('failed');
    expect(out.keys).toBe(keys);
    expect(await db.get('meta', 'vault')).toEqual(v2);
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeUndefined();
    expect(vaultV4MarkerEpoch()).toBeNull();
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
    expect((await migrateToLocks(db, keys, PIN, C)).status).toBe('migrated');
  });

  it('queda depois do commit e antes do marcador: o cofre é v4 completo (canário) e abre', async () => {
    const { db, keys } = await seededV2();
    expect((await migrateToLocks(db, keys, PIN, C)).status).toBe('migrated');
    marker.clear(); // o marcador não chegou a ser gravado
    const r = await attemptPin(db, PIN, Date.now, C, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    const s = await Session.open(db, r.key, C);
    expect(s.list()).toHaveLength(1);
    expect(vaultV4MarkerEpoch()).toBe(1); // regravado pela abertura
    s.dispose();
  });

  it('cabeçalho trocado por outra aba no meio: VaultChangedError e o v2 de quem ganhou fica como está', async () => {
    const { db, keys } = await seededV2();
    // Outra aba "migrou" antes: simulado trocando o cabeçalho (mesmo v2, salt novo) entre a leitura e a gravação.
    const other = await openDatabase(`lock-act-${++n}`);
    await initializeVaultV2(other, PIN, C);
    const coord = {
      ...C,
      withWriteLock: async <T,>(fn: () => Promise<T>) => {
        await db.put('meta', (await other.get('meta', 'vault'))!, 'vault');
        return C.withWriteLock(fn);
      },
    };
    const swapped = await other.get('meta', 'vault');
    await expect(migrateToLocks(db, keys, PIN, coord)).rejects.toBeInstanceOf(VaultChangedError);
    expect(await db.get('meta', 'vault')).toEqual(swapped);
    expect(await db.get('meta', VAULT_EPOCH_KEY)).toBeUndefined();
    expect(vaultV4MarkerEpoch()).toBeNull();
  });

  it('PIN antigo fora do formato (5 dígitos ou não dígitos): needs-pin-change, sem PBKDF2 e sem mexer no cofre', async () => {
    for (const odd of ['12345', 'ab12cd']) {
      const { db, keys } = await seededV2(odd);
      const v2 = await db.get('meta', 'vault');
      const derive = vi.spyOn(crypto.subtle, 'deriveKey');
      const out = await migrateToLocks(db, keys, odd, C);
      expect(out.status).toBe('needs-pin-change');
      expect(derive).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      expect(await db.get('meta', 'vault')).toEqual(v2);
      expect(vaultV4MarkerEpoch()).toBeNull();
    }
  });

  it('onStart só roda quando a migração de fato começa', async () => {
    const { db, keys } = await seededV2();
    const started = vi.fn();
    await migrateToLocks(db, keys, undefined, C, started);
    expect(started).not.toHaveBeenCalled();
    await migrateToLocks(db, keys, PIN, C, started);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('sem PIN digitado (entrada por backup) ou com troca de chave pendente: adia, sem gravar nada', async () => {
    const { db, keys } = await seededV2();
    const v2 = await db.get('meta', 'vault');
    expect((await migrateToLocks(db, keys, undefined, C)).status).toBe('deferred');
    await db.put('meta', { v: 1 } as never, 'pending-rotation');
    expect((await migrateToLocks(db, keys, PIN, C)).status).toBe('deferred');
    expect(await db.get('meta', 'vault')).toEqual(v2);
    expect(vaultV4MarkerEpoch()).toBeNull();
  });

  it('já é v4: devolve as chaves como estão; chaves de v2 com cabeçalho v4 (outra aba migrou) é VaultChangedError', async () => {
    const db = await openDatabase(`lock-act-${++n}`);
    const bound = await initializeVault(db, NEW_PW, C);
    const out = await migrateToLocks(db, bound, PIN, C);
    expect(out).toEqual({ status: 'current', keys: bound });
    const stale: VaultKeys = { ...bound };
    await expect(migrateToLocks(db, stale, PIN, C)).rejects.toBeInstanceOf(VaultChangedError);
  });

  it('M em bytes é zerado depois da migração', async () => {
    const { db, keys } = await seededV2();
    const fills: Uint8Array[] = [];
    const original = Uint8Array.prototype.fill;
    vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: Parameters<typeof original>) {
      if (this.length === 32) fills.push(this);
      return original.apply(this, a);
    } as never);
    await migrateToLocks(db, keys, PIN, C);
    vi.restoreAllMocks();
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((b) => b.every((x) => x === 0))).toBe(true);
  });
});

describe('cadeia v1 -> v2 -> v4 no mesmo desbloqueio', () => {
  it('um cofre v1 sobe até v4 e os dados continuam legíveis', async () => {
    const name = `lock-act-${++n}`;
    await createV1Database(name, { contacts: 1 });
    const db = await openDatabase(name);
    const r = await attemptPin(db, V1_PIN, Date.now, C, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    const v2 = await migrateVault(db, r.key, C);
    expect(v2.status).toBe('migrated');
    const v4 = await migrateToLocks(db, v2.keys, V1_PIN, C);
    expect(v4.status).toBe('migrated');
    const s = await Session.open(db, v4.keys, C);
    expect(s.vaultVersion).toBe(4);
    expect(s.list().length).toBeGreaterThan(0);
    expect(s.unreadableCount).toBe(0);
    s.dispose();
  });
});

describe('rebaixamento (R3) e versão que o app não conhece', () => {
  it('cofre v2 com o marcador presente: recusado (VaultTamperedError) no desbloqueio e na migração, sem contar tentativa', async () => {
    const { db, keys } = await seededV2();
    marker.set(V4_MARKER, '0');
    await expect(attemptPin(db, PIN, Date.now, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError);
    await expect(migrateToLocks(db, keys, PIN, C)).rejects.toBeInstanceOf(VaultTamperedError);
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
  });

  it('depois de migrar, repor o cabeçalho v2 antigo é recusado (marcador e canário)', async () => {
    const { db, keys } = await seededV2();
    const v2 = (await db.get('meta', 'vault'))!;
    await migrateToLocks(db, keys, PIN, C);
    await db.put('meta', v2, 'vault');
    await expect(attemptPin(db, PIN, Date.now, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError);
    marker.clear(); // sem o marcador, o canário gravado no banco ainda denuncia
    await expect(assertNotDowngraded(db, (await readStoredHeader(db))!)).rejects.toBeInstanceOf(VaultTamperedError);
    await expect(attemptPin(db, PIN, Date.now, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError);
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
  });

  it('fase tampered: adulterado manda chamar o síndico; versão desconhecida pede recarregar; outros erros não viram tampered', async () => {
    expect(tamperedInfo(new VaultTamperedError())).toMatchObject({ kind: 'tampered', message: expect.stringMatching(/chame o síndico antes de apagar/) });
    expect(tamperedInfo(new UnknownVaultVersionError())).toMatchObject({ kind: 'newer', message: expect.stringMatching(/Recarregue.*síndico/) });
    expect(tamperedInfo(new Error('x'))).toBeNull();
    const db = await openDatabase(`lock-act-${++n}`);
    await initializeVault(db, NEW_PW, C);
    await db.put('meta', { version: 9 } as never, 'vault');
    await expect(readStoredHeader(db)).rejects.toBeInstanceOf(UnknownVaultVersionError);
    await db.put('meta', { version: 4, locks: [] } as never, 'vault');
    const err = await readStoredHeader(db).catch((e: unknown) => e);
    expect(tamperedInfo(err)?.kind).toBe('tampered');
  });
});

describe('marcador monotônico: cofre novo nunca fica atrás dele', () => {
  const epochOf = async (db: Db) => {
    const h = await readStoredHeader(db);
    if (h?.version !== 4) throw new Error('v4');
    return h.epoch;
  };

  it('marcador 7: Setup, "Apagar tudo" -> Setup e restauração em aparelho vazio nascem acima dele; o app nunca apaga o marcador', async () => {
    const text = await backupText();
    markVaultV4(7);
    const db = await openDatabase(`lock-act-${++n}`);
    const keys = await initializeVault(db, NEW_PW, C);
    expect(await epochOf(db)).toBe(8);
    expect(vaultV4MarkerEpoch()).toBe(8);
    (await Session.open(db, keys, C)).dispose(); // abre: epoch do cofre == marcador

    await wipeAll(db, C);
    expect(vaultV4MarkerEpoch()).toBe(8); // apagar tudo não apaga o marcador
    await initializeVault(db, NEW_PW, C);
    expect(await epochOf(db)).toBe(9);

    // Restauração em aparelho vazio (cofre v4 com o PIN do backup).
    const backup = parseBackup(text);
    await wipeAll(db, C);
    const restored = await restoreBackup(db, backup, PIN, C, { v4: { username: 'ana.sindica', password: 'Ponte de vidro 4829!', newStaffName: 'Ana' } });
    expect(await epochOf(db)).toBe(10);
    const s = await Session.open(db, restored, C);
    expect(s.list().map((p) => p.code)).toEqual(['BKP001']);
    s.dispose();
  });

  it('ataque em dois passos: banco esvaziado + app aberto + v2 antigo reposto é recusado (com e sem canário)', async () => {
    const text = await backupText();
    const { db, keys } = await seededV2();
    const v2 = (await db.get('meta', 'vault'))!;
    await migrateToLocks(db, keys, PIN, C);
    // 1) o atacante esvazia o banco; 2) o app abre (Setup) e não mexe no marcador; 3) repõe o v2 antigo.
    await wipeAll(db, C);
    await db.put('meta', v2, 'vault');
    await expect(attemptPin(db, PIN, Date.now, C, { lock: 0 })).rejects.toBeInstanceOf(VaultTamperedError); // sem canário: o marcador pega
    await expect(restoreBackup(db, parseBackup(text), PIN, C)).rejects.toBeInstanceOf(VaultTamperedError);
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
  });

  it('restauração v2 também recusa por canário gravado, mesmo sem marcador', async () => {
    const text = await backupText();
    const { db } = await seededV2();
    await db.put('meta', { id: VAULT_EPOCH_KEY, iv: new Uint8Array(12), data: new ArrayBuffer(16) }, VAULT_EPOCH_KEY);
    await expect(restoreBackup(db, parseBackup(text), PIN, C)).rejects.toBeInstanceOf(VaultTamperedError);
  });

  it('cópia v4 de epoch antiga reposta num banco esvaziado: a sessão recusa (VaultKeyMismatchError)', async () => {
    const db = await openDatabase(`lock-act-${++n}`);
    await initializeVault(db, NEW_PW, C);
    const oldHeader = (await db.get('meta', 'vault'))!;
    const oldCanary = (await db.get('meta', VAULT_EPOCH_KEY))!;
    markVaultV4(5); // o cofre seguiu em frente (troca de PIN, de chave...)
    await wipeAll(db, C);
    await db.put('meta', oldHeader, 'vault');
    await db.put('meta', oldCanary, VAULT_EPOCH_KEY);
    const r = await attemptPin(db, NEW_PW, Date.now, C, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    await expect(Session.open(db, r.key, C)).rejects.toBeInstanceOf(VaultKeyMismatchError);
  });
});

describe('marcador fora da faixa e tratamento de erro explícito', () => {
  it('marcador não inteiro, negativo ou perto de MAX_EPOCH é adulteração (VaultTamperedError), em todo caminho que o lê', async () => {
    for (const bad of ['abc', '-1', '1.5', '1e3x', String(MAX_EPOCH), String(2 ** 60)]) {
      marker.set(V4_MARKER, bad);
      expect(() => vaultV4MarkerEpoch()).toThrow(VaultTamperedError);
      const db = await openDatabase(`lock-act-${++n}`);
      await expect(initializeVault(db, NEW_PW, C)).rejects.toBeInstanceOf(VaultTamperedError);
    }
    marker.set(V4_MARKER, '7');
    expect(vaultV4MarkerEpoch()).toBe(7);
  });

  it('handleError leva à fase tampered (newer para versão desconhecida); errorMessage é puro', () => {
    const seen: string[] = [];
    const off = setTamperedHandler((i) => seen.push(i.kind));
    expect(errorMessage(new UnknownVaultVersionError())).toMatch(/mais nova|Recarregue/);
    expect(seen).toEqual([]);
    handleError(new UnknownVaultVersionError());
    handleError(new VaultTamperedError());
    handleError(new Error('outro'));
    expect(seen).toEqual(['newer', 'tampered']);
    off();
  });
});

describe('cofre novo sobre banco com dados órfãos', () => {
  it('initializeVault limpa todos os stores na mesma transação (cabeçalho some, dados ficam, Setup cria um cofre limpo)', async () => {
    const { db } = await seededV2();
    await db.delete('meta', 'vault'); // cabeçalho some, os dados cifrados do cofre antigo ficam
    expect(await db.count('packages')).toBe(1);
    const keys = await initializeVault(db, NEW_PW, C);
    expect(await db.count('packages')).toBe(0);
    expect(await db.count('staff')).toBe(0);
    expect(await db.count('contacts')).toBe(0);
    expect(await db.get('meta', 'sync-config')).toBeUndefined();
    expect((await db.getAllKeys('meta')).filter((k) => String(k).startsWith('audit:'))).toEqual([]);
    const s = await Session.open(db, keys, C);
    expect(s.list()).toEqual([]);
    expect(s.unreadableCount).toBe(0);
    await s.setOperator('Porteiro');
    await s.receive(input('LIMPO1'));
    s.dispose();
  });
});

describe('sincronização em cofre v4', () => {
  it('a ativação deixa de recusar v4 e funciona pelo caminho real', async () => {
    const server = createFakeSyncServer();
    const dev = await newDeviceV4(server);
    expect(dev.session.vaultVersion).toBe(4);
    expect(await activationBlocker(dev.session, SYNC_PIN)).toBeNull();
    await activate(dev);
    expect(dev.session.syncEnabled).toBe(true);
    // Renovação local em v4: o cofre continua v4 e a fechadura 0 segue abrindo com o PIN.
    const h = await readStoredHeader(dev.db);
    expect(h?.version).toBe(4);
    await dev.session.receive(input('SYN001'));
    await dev.engine.syncNow({ manual: true });
    expect(server.activeDevices()).toBe(1);
  });

  it('pareamento: A (v4) mostra o QR e B (aparelho vazio) entra com cofre v4, mesmo M, fechadura 0 e canário', async () => {
    const server = createFakeSyncServer();
    const a = await newDeviceV4(server);
    await activate(a);
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const bDb = await openDatabase(`lock-act-${++n}`);
    await bDb.put('packages', { id: 'orfao', iv: new Uint8Array(12), data: new ArrayBuffer(16) }); // dado órfão de um cofre antigo
    const transport = createSyncTransport({ origin: server.origin, fetchImpl: server.fetch });
    const deps: JoinDeps = { transport, origin: server.origin, coord: C, sleep: async () => undefined };
    const attempt = await startJoin(bDb, deps, { qrText: host.qr });
    await host.confirm(attempt.code);
    const keys = await (await attempt.receive()).create('Nuvem rosa 7301!');
    const bHeader = await readStoredHeader(bDb);
    const aHeader = await readStoredHeader(a.db);
    if (bHeader?.version !== 4 || aHeader?.version !== 4) throw new Error('v4');
    expect(Array.from(bHeader.keyId)).toEqual(Array.from(aHeader.keyId));
    expect(bHeader.locks.map((l) => l.number)).toEqual([0]);
    expect(await bDb.get('meta', VAULT_EPOCH_KEY)).toBeDefined();
    expect(await bDb.count('packages')).toBe(0); // o cofre novo limpou o que sobrava
    expect(openedLockOf(keys)).toBe(0);
    marker.clear(); // o marcador é por aparelho; aqui A e B dividem o mesmo armazenamento do teste
    const s = await Session.open(bDb, keys, C);
    expect(s.vaultVersion).toBe(4);
    s.dispose();
  });

  it('corrida: outra aba configurou entre a conferência e a gravação do create: recusa e não troca o cabeçalho', async () => {
    const server = createFakeSyncServer();
    const a = await newDeviceV4(server);
    await activate(a);
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const bDb = await openDatabase(`lock-act-${++n}`);
    const transport = createSyncTransport({ origin: server.origin, fetchImpl: server.fetch });
    const racing = {
      ...C,
      // Depois da conferência `readStoredHeader` (vazio) e antes do `atomicWrite`, a outra aba grava o cabeçalho dela.
      withWriteLock: async <T,>(fn: () => Promise<T>) =>
        C.withWriteLock(async () => {
          const orig = bDb.transaction.bind(bDb);
          let armed = true;
          (bDb as { transaction: unknown }).transaction = (...args: Parameters<typeof orig>) => {
            if (armed) {
              armed = false;
              void bDb.put('meta', { version: 2, marca: 'outra-aba' } as never, 'vault');
            }
            return orig(...args);
          };
          return fn();
        }),
    };
    const deps: JoinDeps = { transport, origin: server.origin, coord: racing, sleep: async () => undefined };
    const attempt = await startJoin(bDb, deps, { qrText: host.qr });
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    await expect(received.create('Nuvem rosa 7301!')).rejects.toThrow(/já foi configurado/);
    expect((await bDb.get('meta', 'vault')) as unknown).toMatchObject({ marca: 'outra-aba' });
    expect(await bDb.get('meta', 'sync-config')).toBeUndefined();
  });

  it('PIN curto com sincronização é recusado antes de ligar', async () => {
    const server = createFakeSyncServer();
    const dev = await newDeviceV4(server);
    expect(await activationBlocker(dev.session, PIN)).toMatch(/8 ou mais caracteres/);
  });
});
