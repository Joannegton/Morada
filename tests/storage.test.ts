import { UserError } from '../src/errors';
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { openBackupKey, type BackupKeyHeader } from '../src/crypto/backup-key';
import { createVault, decryptJson, encryptJson, openVault, validateNewPin, WrongPinError } from '../src/crypto/vault';
import { openDatabase } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { DuplicatePackageError, initializeVault, Session } from '../src/db/session';
import { attemptPin } from '../src/db/pin';
import { VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { initializeVaultV2 } from './helpers/vault-v2';
import { InvalidBackupError, parseBackup, restoreBackup } from '../src/db/backup';
import { exportV3 } from './helpers/backup-fixtures';
import { DEFAULT_SETTINGS } from '../src/domain/types';

let n = 0;
const freshDb = () => openDatabase(`test-${++n}`);
const PIN = 'Girassol azul 42!';
const input = { code: 'ML1', carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' };

describe('cofre', () => {
  it('rejeita PIN fraco', () => {
    expect(validateNewPin('123456')).not.toBeNull();
    expect(validateNewPin('111111')).not.toBeNull();
    expect(validateNewPin('12a456')).not.toBeNull();
    expect(validateNewPin('48291')).not.toBeNull();
    expect(validateNewPin('482915')).toBeNull();
  });

  it('abre só com o PIN certo', async () => {
    const { header } = await createVault(PIN);
    await expect(openVault('999999', header)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVault(PIN, header)).resolves.toBeDefined();
  });

  it('AAD impede trocar um registro cifrado por outro', async () => {
    const key = (await createVault(PIN)).keys.data;
    const blob = await encryptJson(key, { a: 1 }, 'pkg:1');
    await expect(decryptJson(key, blob, 'pkg:2')).rejects.toThrow();
    await expect(decryptJson(key, blob, 'pkg:1')).resolves.toEqual({ a: 1 });
  });
});

describe('sessão (cofre v4, o que o app cria hoje)', () => {
  it('grava cifrado (inclusive o canário vault-epoch), bloqueia duplicidade e reabre pelo desbloqueio real', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVault(db, PIN));
    await session.setOperator('Ana');
    await session.receive(input);
    const raw = await db.getAll('packages');
    expect(new TextDecoder().decode(raw[0]!.data)).not.toContain('Maria');
    const canary = (await db.get('meta', VAULT_EPOCH_KEY)) as { data: ArrayBuffer };
    expect(new TextDecoder().decode(canary.data)).not.toContain('epoch');
    await expect(session.receive(input)).rejects.toBeInstanceOf(DuplicatePackageError);
    const p = session.list()[0]!;
    await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
    const r = await attemptPin(db, PIN, undefined, undefined, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    const reopened = await Session.open(db, r.key);
    expect(reopened.get(p.id)?.status).toBe('entregue');
    expect((await attemptPin(db, 'Cafe com leite 15!', undefined, undefined, { lock: 0 })).ok).toBe(false);
  }, 60_000);

  it('trocar PIN (sem sync) recifra tudo: o PIN antigo não abre os dados novos', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVault(db, PIN));
    await session.setOperator('Ana');
    await session.receive(input);
    await session.changePin(PIN, 'Lua cheia 7301!');
    expect((await attemptPin(db, PIN, undefined, undefined, { lock: 0 })).ok).toBe(false);
    const r = await attemptPin(db, 'Lua cheia 7301!', undefined, undefined, { lock: 0 });
    if (!r.ok) throw new Error('PIN');
    expect((await Session.open(db, r.key)).list()).toHaveLength(1);
  }, 120_000);
});

describe('sessão', () => {
  it('grava cifrado: nenhum dado legível no IndexedDB', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVaultV2(db, PIN));
    await session.setOperator('Ana');
    await session.receive(input);

    const raw = await db.getAll('packages');
    const text = new TextDecoder().decode(raw[0]!.data);
    expect(text).not.toContain('Maria');
    expect(text).not.toContain('302');
  });

  it('bloqueia duplicidade, entrega com assinatura e reabre os dados', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVaultV2(db, PIN));
    await session.setOperator('Ana');
    const p = await session.receive(input);
    await expect(session.receive(input)).rejects.toBeInstanceOf(DuplicatePackageError);

    await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
    const reopened = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!));
    const saved = reopened.get(p.id)!;
    expect(saved.status).toBe('entregue');
    const sig = await reopened.loadSignature(saved.signatureId!);
    expect(new Uint8Array(await sig.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(reopened.operator).toBe('Ana');
  });

  it('trocar PIN recifra tudo', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVaultV2(db, PIN));
    await session.setOperator('Ana');
    const p = await session.receive(input);
    await session.deliver([p.id], 'João', new Uint8Array([1, 2, 3]));
    await session.changePin(PIN, 'Lua cheia 7301!');

    const header = (await readVaultHeader(db))!;
    await expect(openVault(PIN, header)).rejects.toBeInstanceOf(WrongPinError);
    const reopened = await Session.open(db, await openVault('Lua cheia 7301!', header));
    expect(reopened.get(p.id)?.status).toBe('entregue');
    await expect(reopened.loadSignature(reopened.get(p.id)!.signatureId!)).resolves.toBeDefined();
  });

  it('cofre v2: troca para senha alfanumérica válida; senha fraca não numérica continua recusada', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVaultV2(db, PIN));
    await expect(session.changePin(PIN, 'Portaria1!')).rejects.toBeInstanceOf(UserError);
    await expect(session.changePin(PIN, '\uFF27irassol azul 42!')).rejects.toThrow(/diferente da atual/); // mesma senha na forma NFKC
    await expect(session.changePin(PIN, '730164')).rejects.toBeInstanceOf(UserError); // PIN de 6 dígitos não vale como senha nova
    await session.changePin(PIN, 'Rio de luz 2026!');
    const header = (await readVaultHeader(db))!;
    await expect(openVault('Rio de luz 2026!', header)).resolves.toBeDefined();
  });

  it('backup restaura em outro aparelho com o PIN, e não sem ele', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVaultV2(db, PIN));
    await session.setOperator('Ana');
    const p = await session.receive(input);

    const file = await (await exportV3(db, PIN)).text();
    expect(file).not.toContain('Maria');
    const backup = parseBackup(file);

    const other = await freshDb();
    await expect(restoreBackup(other, backup, '000001')).rejects.toBeInstanceOf(WrongPinError);
    expect(await readVaultHeader(other)).toBeUndefined();

    const restored = await Session.open(other, await restoreBackup(other, backup, PIN));
    expect(restored.get(p.id)?.recipientName).toBe('Maria');
  });

  async function backupWithSignature() {
    const db = await freshDb();
    const key = await initializeVaultV2(db, PIN);
    const session = await Session.open(db, key);
    await session.setOperator('Ana');
    const p = await session.receive(input);
    await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
    const backup = parseBackup(await (await exportV3(db, PIN)).text());
    return { key: await openBackupKey(PIN, backup.header as BackupKeyHeader), backup };
  }

  async function destinationWithData() {
    const dest = await freshDb();
    const s = await Session.open(dest, await initializeVaultV2(dest, 'Lua cheia 7301!'));
    await s.setOperator('Bia');
    const p = await s.receive({ ...input, code: 'DEST1' });
    return { dest, p, header: (await readVaultHeader(dest))! };
  }

  async function expectDestinationIntact(dest: Awaited<ReturnType<typeof freshDb>>, id: string, header: unknown) {
    expect(await readVaultHeader(dest)).toEqual(header);
    const s = await Session.open(dest, await openVault('Lua cheia 7301!', (await readVaultHeader(dest))!));
    expect(s.get(id)?.code).toBe('DEST1');
  }

  it('restauração recusa assinatura adulterada e preserva o destino', async () => {
    const { backup } = await backupWithSignature();
    new Uint8Array(backup.signatures[0]!.data)[0]! ^= 0xff;
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restauração recusa ajustes adulterados e preserva o destino', async () => {
    const { key, backup } = await backupWithSignature();
    const bad = { retentionDays: -5 };
    backup.settings = { id: 'settings', ...(await encryptJson(key, bad, 'backup:v3:settings')) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);

    const { backup: b2 } = await backupWithSignature();
    new Uint8Array(b2.settings!.data)[0]! ^= 0xff;
    await expect(restoreBackup(dest, b2, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restauração recusa ids repetidos', async () => {
    const { backup } = await backupWithSignature();
    backup.signatures.push(backup.signatures[0]!);
    await expect(restoreBackup(await freshDb(), backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
  });

  it('abre a sessão com ajustes ruins usando os padrões', async () => {
    const db = await freshDb();
    const key = await initializeVaultV2(db, PIN);
    await db.put('meta', { id: 'settings', ...(await encryptJson(key.data, { retentionDays: 'x', lastBlock: 'b1', extra: 1 }, 'settings')) }, 'settings');
    const s = await Session.open(db, key);
    expect(s.settings).toEqual({ ...DEFAULT_SETTINGS, lastBlock: 'B1' });
  });

  it('rejeita backup adulterado', () => {
    expect(() => parseBackup('{"format":"outro"}')).toThrow();
    expect(() => parseBackup('nada')).toThrow();
  });
});
