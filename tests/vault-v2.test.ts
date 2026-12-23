import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createVault,
  decryptBytes,
  openVault,
  rewrapMaster,
  sameVaultHeader,
  WrongPinError,
  type VaultHeaderV2,
} from '../src/crypto/vault';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { exportV3, legacyBackupText } from './helpers/backup-fixtures';
import { passthroughCoordinator, createCoordinator } from '../src/db/coordination';
import { openDatabase, readLockout, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { migrateVault } from '../src/db/migration';
import { attemptPin } from '../src/db/pin';
import { UnreadableRecordsError } from '../src/db/rekey';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { sealSyncConfig } from '../src/db/sync-store';
import { validSyncConfig } from './helpers/sync-config';
import { UserError, VaultChangedError } from '../src/errors';
import { createV1Database, V1_PIN, V1_PNG } from './helpers/v1-fixture';

let n = 0;
const PIN = '482915';
const NEW_PIN = 'Lua cheia 7301!';
const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });
const C = passthroughCoordinator;

afterEach(() => vi.restoreAllMocks());

/** Banco criado pelo código antigo, aberto pelo novo e desbloqueado com o PIN (ainda em v1). */
async function v1Db(opts: Parameters<typeof createV1Database>[1] = {}) {
  const name = `v2-${++n}`;
  const fx = await createV1Database(name, opts);
  const db = await openDatabase(name);
  const keys = await openVault(V1_PIN, (await readVaultHeader(db))!);
  return { db, keys, fx };
}

function failNth(method: 'put' | 'delete', nth: number) {
  const original = IDBObjectStore.prototype[method] as (...a: unknown[]) => IDBRequest;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    if (++calls === nth) throw new Error('falha simulada');
    return original.apply(this, args);
  } as never);
}

describe('cofre v2 (crypto)', () => {
  it('cria, abre e erra o PIN; chaves de uso são não extraíveis; cabeçalho v2 completo', async () => {
    const { header, keys } = await createVault(PIN);
    expect(header.version).toBe(2);
    expect(header.salt).toHaveLength(16);
    expect(header.keyId).toHaveLength(16);
    expect(header.iterations).toBe(600_000);
    const opened = await openVault(PIN, header);
    expect(opened.keyId).toEqual(keys.keyId);
    for (const k of [opened.data, opened.rid!]) {
      expect(k.extractable).toBe(false);
      await expect(crypto.subtle.exportKey('raw', k)).rejects.toBeDefined();
    }
    await expect(openVault('999999', header)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('M é aleatório: dois cofres com o mesmo PIN têm keyId diferente', async () => {
    const a = await createVault(PIN);
    const b = await createVault(PIN);
    expect(a.header.keyId).not.toEqual(b.header.keyId);
  });

  it('sameVaultHeader compara todos os campos byte a byte', async () => {
    const { header } = await createVault(PIN);
    const clone = (): VaultHeaderV2 => structuredClone(header);
    expect(sameVaultHeader(header, clone())).toBe(true);
    const w = clone();
    new Uint8Array(w.wrapped.data)[0]! ^= 1;
    expect(sameVaultHeader(header, w)).toBe(false);
    const k = clone();
    k.keyId[0]! ^= 1;
    expect(sameVaultHeader(header, k)).toBe(false);
    const s = clone();
    s.salt[0]! ^= 1;
    expect(sameVaultHeader(header, s)).toBe(false);
    const v = clone();
    new Uint8Array(v.verifier.data)[0]! ^= 1;
    expect(sameVaultHeader(header, v)).toBe(false);
  });

  it('rewrapMaster: PIN novo abre com a mesma chave de dados; PIN velho não; PIN atual errado é recusado', async () => {
    const { header, keys } = await createVault(PIN);
    const next = await rewrapMaster(header, PIN, NEW_PIN);
    expect(next.keyId).toEqual(header.keyId);
    expect(next.verifier).toEqual(header.verifier);
    await expect(openVault(PIN, next)).rejects.toBeInstanceOf(WrongPinError);
    const reopened = await openVault(NEW_PIN, next);
    const blob = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, keys.data, new Uint8Array([1]));
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, reopened.data, blob))).toEqual(
      new Uint8Array([1]),
    );
    await expect(rewrapMaster(header, '111222', NEW_PIN)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('M não vai em claro no cabeçalho gravado', async () => {
    const db = await openDatabase(`v2-${++n}`);
    await initializeVaultV2(db, PIN, C);
    const h = (await readVaultHeader(db))! as VaultHeaderV2;
    expect(h.wrapped.data.byteLength).toBe(32 + 16);
    db.close();
  });
});

describe('migração v1 -> v2', () => {
  it('um v1 completo migra: dados, assinatura, telefones e ajustes legíveis só com a chave nova', async () => {
    const { db, keys } = await v1Db({ contacts: 2 });
    const out = await migrateVault(db, keys, C);
    expect(out.status).toBe('migrated');
    const header = (await readVaultHeader(db))!;
    expect(header.version).toBe(2);
    await expect(decryptBytes(keys.data, (await db.getAll('signatures'))[0]!, 'sig:sig-1')).rejects.toBeDefined();

    const s = await Session.open(db, await openVault(V1_PIN, header), C);
    expect(s.vaultVersion).toBe(2);
    expect(s.list().map((p) => p.code).sort()).toEqual(['ML1', 'ML2']);
    expect(s.settings.lastOperator).toBe('Ana');
    expect(new Uint8Array(await (await s.loadSignature('sig-1')).arrayBuffer())).toEqual(V1_PNG);
    expect((await s.listContacts()).map((c) => c.unit)).toEqual(['100', '101']);
    expect((await migrateVault(db, await openVault(V1_PIN, header), C)).status).toBe('current');
    db.close();
  });

  it('o app volta a funcionar com o PIN no desbloqueio (attemptPin -> migrateVault -> Session.open)', async () => {
    const { db } = await v1Db();
    const r = await attemptPin(db, V1_PIN, Date.now, C, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    const m = await migrateVault(db, r.key, C);
    const s = await Session.open(db, m.keys, C);
    await s.setOperator('Beto');
    await s.receive(input('NOVA1'));
    expect(s.list()).toHaveLength(3);
    db.close();
  });

  it('falha simulada no meio deixa o v1 intacto e permite tentar de novo', async () => {
    const { db, keys, fx } = await v1Db({ contacts: 1 });
    failNth('put', 3);
    const out = await migrateVault(db, keys, C);
    vi.restoreAllMocks();
    expect(out.status).toBe('failed');
    expect(await readVaultHeader(db)).toEqual(fx.stored.header);
    expect(await db.getAll('packages')).toEqual(fx.stored.packages);
    expect(await db.getAll('signatures')).toEqual(fx.stored.signatures);
    expect(await db.getAll('contacts')).toEqual(fx.stored.contacts);
    expect(await db.get('meta', 'migrationBlocked')).toBeUndefined(); // transitória: sem marca
    expect((await migrateVault(db, keys, C)).status).toBe('migrated');
    db.close();
  });

  it('telefones ilegíveis são descartados e o aviso traz a contagem; o resto migra', async () => {
    const { db, keys } = await v1Db({ contacts: 1, corruptContacts: 2 });
    const out = await migrateVault(db, keys, C);
    expect(out).toMatchObject({ status: 'migrated', droppedContacts: 2 });
    expect(await db.count('contacts')).toBe(1);
    db.close();
  });

  it('registro corrompido: marca migrationBlocked e NÃO tenta de novo a cada desbloqueio', async () => {
    const { db, keys, fx } = await v1Db({ corruptPackages: 1, corruptSignatures: 1 });
    const first = await migrateVault(db, keys, C);
    expect(first).toMatchObject({ status: 'blocked', count: 2 });
    expect(await db.get('meta', 'migrationBlocked')).toEqual({ reason: 'corrupt', count: 2 });
    expect(await readVaultHeader(db)).toEqual(fx.stored.header);
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt');
    const again = await migrateVault(db, keys, C);
    expect(again).toMatchObject({ status: 'blocked', count: 2 });
    expect(encrypt).not.toHaveBeenCalled(); // nem tentou recifrar
    // o app abre e funciona em v1, sem a encomenda corrompida
    const s = await Session.open(db, keys, C);
    expect(s.vaultVersion).toBe(1);
    expect(s.unreadableCount).toBe(2); // encomenda + assinatura
    await s.setOperator('Ana');
    await s.receive(input('V1OK'));
    expect(s.list().map((p) => p.code).sort()).toEqual(['ML1', 'ML2', 'V1OK']);
    db.close();
  });

  it('duas abas desbloqueiam juntas: só uma migra, a outra recebe VaultChangedError', async () => {
    const { db, keys } = await v1Db();
    const coord = createCoordinator();
    const results = await Promise.allSettled([migrateVault(db, keys, coord), migrateVault(db, keys, coord)]);
    coord.close();
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(VaultChangedError);
    db.close();
  });
});

describe('Reparar (N13)', () => {
  it('sem PIN (ou PIN errado) é recusado e nada muda', async () => {
    const { db, keys, fx } = await v1Db({ corruptPackages: 1 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, keys, C);
    await expect(s.repair('')).rejects.toBeInstanceOf(WrongPinError);
    await expect(s.repair('111222')).rejects.toBeInstanceOf(WrongPinError);
    expect(await readVaultHeader(db)).toEqual(fx.stored.header);
    expect(await db.count('packages')).toBe(3);
    expect(await db.get('meta', 'migrationBlocked')).toBeDefined();
    db.close();
  });

  it('a cópia bruta contém exatamente os ilegíveis, como estão no banco', async () => {
    const { db, keys } = await v1Db({ corruptPackages: 2, corruptSignatures: 1, corruptContacts: 1, contacts: 1 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, keys, C);
    const file = JSON.parse(await (await s.exportUnreadableCopy()).text()) as {
      records: { store: string; id: string; iv: string; data: string }[];
    };
    expect(file.records.map((r) => `${r.store}:${r.id}`).sort()).toEqual([
      'contacts:bad-contact-0',
      'packages:bad-pkg-0',
      'packages:bad-pkg-1',
      'signatures:bad-sig-0',
    ]);
    const raw = (await db.get('packages', 'bad-pkg-0'))!;
    const rec = file.records.find((r) => r.id === 'bad-pkg-0')!;
    expect(atob(rec.iv)).toBe(String.fromCharCode(...raw.iv));
    expect(atob(rec.data)).toBe(String.fromCharCode(...new Uint8Array(raw.data)));
    db.close();
  });

  it('com o PIN: descarta os ilegíveis, conclui a migração e limpa a marca', async () => {
    const { db, keys } = await v1Db({ corruptPackages: 1, corruptSignatures: 1, corruptContacts: 1 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, keys, C);
    const r = await s.repair(V1_PIN);
    expect(r.dropped).toHaveLength(2);
    expect(r.droppedContacts).toBe(1);
    expect(s.vaultVersion).toBe(2);
    expect(await db.get('meta', 'migrationBlocked')).toBeUndefined();
    expect(await db.count('packages')).toBe(2);
    expect(await db.count('signatures')).toBe(1);
    expect((await s.listUnreadable())).toHaveLength(0);
    await s.receive(input('POS1')); // grava com a chave nova
    const again = await Session.open(db, await openVault(V1_PIN, (await readVaultHeader(db))!), C);
    expect(again.list()).toHaveLength(3);
    db.close();
  });

  it('exportBackup recusa enquanto houver ilegível (o arquivo não restauraria) e funciona depois do Reparar', async () => {
    const { db, keys } = await v1Db({ corruptPackages: 1 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, keys, C);
    await expect(s.backup(V1_PIN)).rejects.toThrow('Use Reparar em Ajustes antes de baixar o backup');
    await s.repair(V1_PIN);
    const backup = parseBackup(await (await s.backup(V1_PIN)).text());
    expect(backup.packages.map((p) => p.id).sort()).toEqual(['pkg-1', 'pkg-2']);
    db.close();
  });

  it('round-trip com assinatura ilegível: recusa antes; depois do Reparar mantém o status, registra o evento e restaura', async () => {
    const { db, keys } = await v1Db({ corruptSignatures: 0 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, await openVault(V1_PIN, (await readVaultHeader(db))!), C);
    const sig = (await db.get('signatures', 'sig-1'))!;
    const bad = new Uint8Array(sig.data);
    bad[0]! ^= 1;
    await db.put('signatures', { id: sig.id, iv: sig.iv, data: bad.buffer });
    const again = await Session.open(db, await openVault(V1_PIN, (await readVaultHeader(db))!), C);
    expect(again.unreadableCount).toBe(1);
    await expect(again.backup(V1_PIN)).rejects.toThrow('Reparar');
    const headerBefore = (await readVaultHeader(db))!;
    const r = await again.repair(V1_PIN);
    expect(r.dropped).toHaveLength(1);
    expect(sameVaultHeader(headerBefore, (await readVaultHeader(db))!)).toBe(true); // v2: sem M novo
    const p = again.get('pkg-1')!;
    expect(p.status).toBe('entregue');
    expect(p.signatureId).toBeUndefined();
    expect(p.events.at(-1)).toMatchObject({ action: 'reparo', detail: 'assinatura perdida (reparo)' });
    expect(again.unreadableCount).toBe(0);
    void s;

    const dest = await openDatabase(`v2-${++n}`);
    const restored = await restoreBackup(dest, parseBackup(await (await again.backup(V1_PIN)).text()), V1_PIN, C);
    const rs = await Session.open(dest, restored, C);
    expect(rs.get('pkg-1')?.status).toBe('entregue');
    db.close();
    dest.close();
  });

  it('entregue sem assinatura só é aceito pelo parse com o evento do Reparar', async () => {
    const { parsePackage } = await import('../src/domain/package-parse');
    const base = {
      id: 'x', code: 'C', carrier: 'outra', block: '', unit: '1', recipientName: 'M', status: 'entregue',
      receivedAt: new Date().toISOString(), receivedBy: 'A', deliveredAt: new Date().toISOString(), pickedUpBy: 'J', events: [],
    };
    expect(() => parsePackage(base)).toThrow();
    const ev = { at: new Date().toISOString(), by: 'reparo', action: 'reparo', detail: 'assinatura perdida (reparo)' };
    expect(parsePackage({ ...base, events: [ev] }).signatureId).toBeUndefined();
  });

  it('ajustes ilegíveis: o app abre com o padrão, avisa, o backup recusa e o Reparar regrava o padrão', async () => {
    const { db, keys } = await v1Db();
    await migrateVault(db, keys, C);
    const header = (await readVaultHeader(db))!;
    const ks = await openVault(V1_PIN, header);
    const raw = (await db.get('meta', 'settings')) as { id: string; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
    await db.put('meta', { id: raw.id, iv: raw.iv, data: new Uint8Array(raw.data.byteLength).buffer }, 'settings');
    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(1);
    expect(s.settings.retentionDays).toBe(180);
    await expect(s.backup(V1_PIN)).rejects.toThrow('Reparar');
    await s.repair(V1_PIN);
    expect(s.unreadableCount).toBe(0);
    await expect(s.backup(V1_PIN)).resolves.toBeDefined();
    const reopened = await Session.open(db, ks, C);
    expect(reopened.unreadableCount).toBe(0);
    db.close();
  });

  it('encomenda que decifra mas falha no parse estrito: backup recusa e o Reparar a trata como ilegível', async () => {
    const { db, keys } = await v1Db();
    await migrateVault(db, keys, C);
    const ks = await openVault(V1_PIN, (await readVaultHeader(db))!);
    const { encryptJson } = await import('../src/crypto/vault');
    await db.put('packages', { id: 'odd', ...(await encryptJson(ks.data, { id: 'odd', status: 'nada' }, 'pkg:odd')) });
    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(1);
    await expect(s.backup(V1_PIN)).rejects.toThrow('Reparar');
    await s.repair(V1_PIN);
    expect(await db.count('packages')).toBe(2);
    await expect(s.backup(V1_PIN)).resolves.toBeDefined();
    db.close();
  });

  it('ajustes que decifram mas têm campo fora da faixa: abre sem aviso, preserva os válidos e o backup restaura', async () => {
    const { db, keys } = await v1Db();
    await migrateVault(db, keys, C);
    const ks = await openVault(V1_PIN, (await readVaultHeader(db))!);
    const { encryptJson } = await import('../src/crypto/vault');
    const old = { retentionDays: 99999, autoLockMinutes: 10, lastBlock: 'B', lastOperator: 'Ana' };
    await db.put('meta', { id: 'settings', ...(await encryptJson(ks.data, old, 'settings')) }, 'settings');
    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(0);
    expect(s.settings).toMatchObject({ autoLockMinutes: 10, lastBlock: 'B', lastOperator: 'Ana', retentionDays: 180 });
    const backup = parseBackup(await (await s.backup(V1_PIN)).text());
    const dest = await openDatabase(`v2-${++n}`);
    const rs = await Session.open(dest, await restoreBackup(dest, backup, V1_PIN, C), C);
    expect(rs.settings).toMatchObject({ autoLockMinutes: 10, lastBlock: 'B' });
    await s.updateSettings({ autoLockMinutes: 5 }); // regrava normalizado
    expect((await Session.open(db, ks, C)).settings.retentionDays).toBe(180);
    db.close();
    dest.close();
  });

  it('entregue com assinatura inexistente (sem registro ilegível) conta, bloqueia o backup e o Reparar corrige', async () => {
    const { db, keys } = await v1Db();
    await migrateVault(db, keys, C);
    const ks = await openVault(V1_PIN, (await readVaultHeader(db))!);
    await db.delete('signatures', 'sig-1');
    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(1);
    await expect(s.backup(V1_PIN)).rejects.toThrow('Reparar');
    const r = await s.repair(V1_PIN);
    expect(r.dropped).toHaveLength(0);
    expect(s.unreadableCount).toBe(0);
    expect(s.get('pkg-1')?.signatureId).toBeUndefined();
    expect(s.get('pkg-1')?.events.at(-1)?.action).toBe('reparo');
    await expect(s.backup(V1_PIN)).resolves.toBeDefined();
    db.close();
  });

  it('ajustes que NÃO decifram: não apaga dados, não sobrescreve e o turno fica só em memória', async () => {
    const { db, keys } = await v1Db({ packages: 1 });
    await migrateVault(db, keys, C);
    const ks = await openVault(V1_PIN, (await readVaultHeader(db))!);
    const { encryptJson } = await import('../src/crypto/vault');
    const { createPackage, markDelivered } = await import('../src/domain/packages');
    const old = new Date(Date.now() - 200 * 86_400_000);
    const p = markDelivered(
      createPackage({ code: 'VELHA', carrier: 'outra', block: '', unit: '9', recipientName: 'M' }, 'Ana', old, 'pkg-old'),
      'João', 'sig-1', 'Ana', old,
    );
    await db.put('packages', { id: p.id, ...(await encryptJson(ks.data, p, 'pkg:pkg-old')) });
    // ajustes (retenção 365 dias) corrompidos
    const raw = (await db.get('meta', 'settings')) as { id: string; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
    const corrupted = { id: raw.id, iv: raw.iv, data: new Uint8Array(raw.data.byteLength).buffer };
    await db.put('meta', corrupted, 'settings');

    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(1); // só os ajustes
    expect(s.get('pkg-old')).toBeDefined();
    await s.setOperator('Beto');
    expect(s.operator).toBe('Beto');
    expect(await s.purgeExpired()).toBe(0);
    await expect(s.updateSettings({ retentionDays: 30 })).rejects.toThrow('Ajustes corrompidos. Use Reparar em Ajustes.');
    expect(await db.get('packages', 'pkg-old')).toBeDefined();
    expect(await db.get('meta', 'settings')).toEqual(corrupted); // nada foi sobrescrito
    expect((await Session.open(db, ks, C)).unreadableCount).toBeGreaterThan(0);
    await s.receive(input('AINDA-OK')); // receber continua funcionando
    expect(await db.get('meta', 'settings')).toEqual(corrupted);
    db.close();
  });

  it('abrir a sessão não mantém assinaturas nem telefones em memória e não acusa falso corrompido', async () => {
    const { db, keys } = await v1Db({ contacts: 1 });
    await migrateVault(db, keys, C);
    const ks = await openVault(V1_PIN, (await readVaultHeader(db))!);
    const s = await Session.open(db, ks, C);
    expect(s.unreadableCount).toBe(0);
    expect((await s.listContacts()).length).toBe(1); // sob demanda
    db.close();
  });

  it('fresh: id ilegível dá mensagem clara', async () => {
    const { db, keys } = await v1Db({ corruptPackages: 1 });
    await migrateVault(db, keys, C);
    const s = await Session.open(db, keys, C);
    await s.setOperator('Ana');
    await expect(s.moveToUnit('bad-pkg-0', '', '1')).rejects.toThrow('Encomenda ilegível');
    db.close();
  });
});

describe('troca de PIN no cofre v2', () => {
  async function two() {
    const db = await openDatabase(`v2-${++n}`);
    const a = await Session.open(db, await initializeVaultV2(db, PIN, C), C);
    await a.setOperator('Ana');
    const b = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), C);
    return { db, a, b };
  }

  async function seeded() {
    const r = await two();
    const p = await r.a.receive(input('IV1'));
    await r.a.deliver([p.id], 'João', V1_PNG);
    await r.a.saveContact('', '5', [{ phone: '11987654321' }]);
    const snap = async () => ({
      packages: await r.db.getAll('packages'),
      signatures: await r.db.getAll('signatures'),
      contacts: await r.db.getAll('contacts'),
      settings: await r.db.get('meta', 'settings'),
    });
    return { ...r, snap };
  }

  it('sem sincronização: M novo e tudo recifrado; PIN e backup antigos não leem dados novos', async () => {
    const { db, a, snap } = await seeded();
    const before = await snap();
    const headerBefore = (await readVaultHeader(db)) as VaultHeaderV2;
    const old = parseBackup(await (await exportV3(db, PIN)).text());
    await a.changePin(PIN, NEW_PIN);
    const after = await snap();
    expect(after.packages[0]!.iv).not.toEqual(before.packages[0]!.iv);
    const headerAfter = (await readVaultHeader(db)) as VaultHeaderV2;
    expect(headerAfter.keyId).not.toEqual(headerBefore.keyId);
    await expect(openVault(PIN, headerAfter)).rejects.toBeInstanceOf(WrongPinError);
    // o backup antigo abre com o PIN antigo, mas a chave dele não lê os registros novos
    const oldKeys = await restoreBackup(await openDatabase(`v2-${++n}`), old, PIN, C);
    await expect(decryptBytes(oldKeys.data, after.signatures[0]!, `sig:${after.signatures[0]!.id}`)).rejects.toBeDefined();
    const again = await Session.open(db, await openVault(NEW_PIN, headerAfter), C);
    expect(again.list()).toHaveLength(1);
    await a.receive(input('IV2'));
    db.close();
  });

  it('com sincronização ativa: só reembrulha M (nenhum IV muda; keyId e verificador iguais)', async () => {
    const { db, a, snap } = await seeded();
    // syncActive() só vale com uma configuração que decifra com a chave de dados e valida.
    const keys = await openVault(PIN, (await readVaultHeader(db)) as VaultHeaderV2);
    await db.put('meta', await sealSyncConfig(keys.data, validSyncConfig()), 'sync-config');
    await a.refresh();
    const before = await snap();
    const headerBefore = (await readVaultHeader(db)) as VaultHeaderV2;
    // Com sincronização, o PIN novo também precisa ter 8 dígitos ou mais.
    await expect(a.changePin(PIN, '730164')).rejects.toBeInstanceOf(UserError);
    expect(await snap()).toEqual(before);
    await a.changePin(PIN, 'Nuvem rosa 7301!');
    expect(await snap()).toEqual(before);
    const headerAfter = (await readVaultHeader(db)) as VaultHeaderV2;
    expect(sameVaultHeader(headerBefore, headerAfter)).toBe(false);
    expect(headerAfter.keyId).toEqual(headerBefore.keyId);
    expect(headerAfter.verifier).toEqual(headerBefore.verifier);
    await expect(openVault(PIN, headerAfter)).rejects.toBeInstanceOf(WrongPinError);
    expect((await Session.open(db, await openVault('Nuvem rosa 7301!', headerAfter), C)).list()).toHaveLength(1);
    db.close();
  });

  it('PIN atual errado soma falha no bloqueio; PIN novo fraco é recusado antes', async () => {
    const { db, a } = await two();
    await expect(a.changePin('111222', NEW_PIN)).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(db)).failures).toBe(1);
    await expect(a.changePin(PIN, '123456')).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(1);
    await a.changePin(PIN, NEW_PIN);
    expect((await readLockout(db)).failures).toBe(0);
    db.close();
  });

  it('M2: outra aba detecta a troca (mesma chave de dados, cabeçalho diferente)', async () => {
    const { db, a, b } = await two();
    await a.changePin(PIN, NEW_PIN);
    await expect(b.receive(input('X1'))).rejects.toBeInstanceOf(VaultChangedError);
    expect(await db.count('packages')).toBe(0);
    db.close();
  });
});

describe('M local novo (N14)', () => {
  async function withData() {
    const db = await openDatabase(`v2-${++n}`);
    const s = await Session.open(db, await initializeVaultV2(db, PIN, C), C);
    await s.setOperator('Ana');
    const p = await s.receive(input('RN1'));
    await s.deliver([p.id], 'João', V1_PNG);
    await s.saveContact('', '7', [{ phone: '11987654321' }]);
    return { db, s, p };
  }

  it('gera M novo e recifra tudo: keyId muda, IVs mudam, dados seguem legíveis; PIN errado é recusado', async () => {
    const { db, s, p } = await withData();
    const before = (await readVaultHeader(db)) as VaultHeaderV2;
    const rawBefore = await db.getAll('packages');
    await expect(s.renewLocalMaster('111222')).rejects.toBeInstanceOf(WrongPinError);
    expect(await readVaultHeader(db)).toEqual(before);

    const out = await s.renewLocalMaster(PIN);
    expect(out.droppedContacts).toBe(0);
    const after = (await readVaultHeader(db)) as VaultHeaderV2;
    expect(after.keyId).not.toEqual(before.keyId);
    expect((await db.getAll('packages'))[0]!.iv).not.toEqual(rawBefore[0]!.iv);
    const again = await Session.open(db, await openVault(PIN, after), C);
    expect(again.get(p.id)?.code).toBe('RN1');
    expect(new Uint8Array(await (await again.loadSignature(again.get(p.id)!.signatureId!)).arrayBuffer())).toEqual(V1_PNG);
    expect(await again.listContacts()).toHaveLength(1);
    await s.receive(input('RN2')); // a sessão que renovou continua válida
    db.close();
  });

  it('outra aba detecta; registro corrompido aborta sem gravar, a menos que autorizado', async () => {
    const { db, s } = await withData();
    const other = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), C);
    await db.put('packages', { id: 'bad', iv: new Uint8Array(12), data: new ArrayBuffer(32) });
    const header = await readVaultHeader(db);
    await expect(s.renewLocalMaster(PIN)).rejects.toBeInstanceOf(UnreadableRecordsError);
    expect(await readVaultHeader(db)).toEqual(header);
    await s.renewLocalMaster(PIN, { dropUnreadable: true });
    expect(await db.count('packages')).toBe(1);
    await expect(other.receive(input('Z9'))).rejects.toBeInstanceOf(VaultChangedError);
    db.close();
  });

  it('falha simulada no meio deixa o cofre como estava', async () => {
    const { db, s, p } = await withData();
    const header = await readVaultHeader(db);
    const raw = await db.getAll('packages');
    failNth('put', 3);
    await expect(s.renewLocalMaster(PIN)).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();
    expect(await readVaultHeader(db)).toEqual(header);
    expect(await db.getAll('packages')).toEqual(raw);
    await s.receive(input('AFTER')); // a chave antiga segue valendo
    expect(s.get(p.id)).toBeDefined();
    db.close();
  });
});

describe('PIN e versões de cabeçalho', () => {
  it('cabeçalho de versão desconhecida não conta tentativa errada', async () => {
    const db: Db = await openDatabase(`v2-${++n}`);
    await initializeVaultV2(db, PIN, C);
    const h = (await readVaultHeader(db))!;
    await db.put('meta', { ...h, version: 3 } as never, 'vault');
    await expect(attemptPin(db, '111222', () => 1000, C, { lock: 0 })).rejects.toBeInstanceOf(UserError);
    expect((await readLockout(db)).failures).toBe(0);
    db.close();
  });
});

describe('backup com o cofre v2', () => {
  it('exporta e restaura (round-trip); PIN errado e adulteração não apagam o destino', async () => {
    const db = await openDatabase(`v2-${++n}`);
    const s = await Session.open(db, await initializeVaultV2(db, PIN, C), C);
    await s.setOperator('Ana');
    const p = await s.receive(input('BK1'));
    await s.deliver([p.id], 'João', V1_PNG);
    const text = await (await exportV3(db, PIN)).text();
    const backup = parseBackup(text);
    expect(backup.header.version).toBe(3);

    const dest = await openDatabase(`v2-${++n}`);
    const d = await Session.open(dest, await initializeVaultV2(dest, NEW_PIN, C), C);
    await d.setOperator('Bia');
    await d.receive(input('DEST'));
    const destHeader = await readVaultHeader(dest);
    await expect(restoreBackup(dest, backup, '111222', C)).rejects.toBeInstanceOf(WrongPinError);
    expect(await readVaultHeader(dest)).toEqual(destHeader);
    const bad = parseBackup(text);
    new Uint8Array(bad.packages[0]!.data)[0]! ^= 1;
    await expect(restoreBackup(dest, bad, PIN, C)).rejects.toBeInstanceOf(UserError);
    expect(await dest.count('packages')).toBe(1);

    const keys = await restoreBackup(dest, backup, PIN, C);
    const r = await Session.open(dest, keys, C);
    expect(r.list().map((x) => x.code)).toEqual(['BK1']);
    db.close();
    dest.close();
  });

  it('backup antigo (cofre v1) restaura direto em cofre v2 com M novo', async () => {
    const { db } = await v1Db({ contacts: 1 });
    const text = await legacyBackupText(db);
    expect(parseBackup(text).header.version).toBe(1);
    const dest = await openDatabase(`v2-${++n}`);
    await initializeVaultV2(dest, NEW_PIN, C);
    const restored = await restoreBackup(dest, parseBackup(text), V1_PIN, C);
    expect((await readVaultHeader(dest))!.version).toBe(2);
    const s = await Session.open(dest, restored, C);
    expect(s.list()).toHaveLength(2);
    expect(await s.listContacts()).toHaveLength(1);
    db.close();
    dest.close();
  });
});
