import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createVault, decryptJson, encryptJson, openVault, validateNewPin, WrongPinError } from '../src/crypto/vault';
import { openDatabase, readVaultHeader } from '../src/db/database';
import { DuplicatePackageError, initializeVault, Session } from '../src/db/session';
import { exportBackup, parseBackup, restoreBackup } from '../src/db/backup';

let n = 0;
const freshDb = () => openDatabase(`test-${++n}`);
const PIN = '482915';
const input = { code: 'ML1', carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' };

describe('cofre', () => {
  it('rejeita PIN fraco', () => {
    expect(validateNewPin('123456')).not.toBeNull();
    expect(validateNewPin('111111')).not.toBeNull();
    expect(validateNewPin('12a456')).not.toBeNull();
    expect(validateNewPin('48291')).not.toBeNull();
    expect(validateNewPin(PIN)).toBeNull();
  });

  it('abre só com o PIN certo', async () => {
    const { header } = await createVault(PIN);
    await expect(openVault('999999', header)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVault(PIN, header)).resolves.toBeDefined();
  });

  it('AAD impede trocar um registro cifrado por outro', async () => {
    const { key } = await createVault(PIN);
    const blob = await encryptJson(key, { a: 1 }, 'pkg:1');
    await expect(decryptJson(key, blob, 'pkg:2')).rejects.toThrow();
    await expect(decryptJson(key, blob, 'pkg:1')).resolves.toEqual({ a: 1 });
  });
});

describe('sessão', () => {
  it('grava cifrado: nenhum dado legível no IndexedDB', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVault(db, PIN));
    await session.setOperator('Ana');
    await session.receive(input);

    const raw = await db.getAll('packages');
    const text = new TextDecoder().decode(raw[0]!.data);
    expect(text).not.toContain('Maria');
    expect(text).not.toContain('302');
  });

  it('bloqueia duplicidade, entrega com assinatura e reabre os dados', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVault(db, PIN));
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
    const session = await Session.open(db, await initializeVault(db, PIN));
    await session.setOperator('Ana');
    const p = await session.receive(input);
    await session.deliver([p.id], 'João', new Uint8Array([1, 2, 3]));
    await session.changePin('730164');

    const header = (await readVaultHeader(db))!;
    await expect(openVault(PIN, header)).rejects.toBeInstanceOf(WrongPinError);
    const reopened = await Session.open(db, await openVault('730164', header));
    expect(reopened.get(p.id)?.status).toBe('entregue');
    await expect(reopened.loadSignature(reopened.get(p.id)!.signatureId!)).resolves.toBeDefined();
  });

  it('backup restaura em outro aparelho com o PIN, e não sem ele', async () => {
    const db = await freshDb();
    const session = await Session.open(db, await initializeVault(db, PIN));
    await session.setOperator('Ana');
    const p = await session.receive(input);

    const file = await (await exportBackup(db)).text();
    expect(file).not.toContain('Maria');
    const backup = parseBackup(file);

    const other = await freshDb();
    await expect(restoreBackup(other, backup, '000001')).rejects.toBeInstanceOf(WrongPinError);
    expect(await readVaultHeader(other)).toBeUndefined();

    const restored = await Session.open(other, await restoreBackup(other, backup, PIN));
    expect(restored.get(p.id)?.recipientName).toBe('Maria');
  });

  it('rejeita backup adulterado', () => {
    expect(() => parseBackup('{"format":"outro"}')).toThrow();
    expect(() => parseBackup('nada')).toThrow();
  });
});
