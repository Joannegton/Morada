import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import { createVault, encryptBytes, encryptJson, openVault } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { DB_VERSION, openDatabase, readVaultHeader, watchClose, type Db } from '../src/db/database';
import { pkgContext, SETTINGS_CONTEXT, sigContext } from '../src/db/contexts';
import { Session } from '../src/db/session';
import { createPackage } from '../src/domain/packages';
import { DEFAULT_SETTINGS } from '../src/domain/types';
import { openErrorMessage } from '../src/ui/boot';

let n = 0;
const PIN = '482915';
const NEW_PIN = '730164';
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

/** Cópia congelada do upgrade da versão 1 (não usar openDatabase aqui). */
async function createV1(name: string) {
  const raw = await openDB(name, 1, {
    upgrade(db) {
      db.createObjectStore('meta');
      db.createObjectStore('packages', { keyPath: 'id' });
      db.createObjectStore('signatures', { keyPath: 'id' });
    },
  });
  const { header, key } = await createVault(PIN);
  const pkg = createPackage(
    { code: 'ML1', carrier: 'mercado_livre', block: 'A', unit: '302', recipientName: 'Maria' },
    'Ana',
    new Date(),
    'pkg-1',
  );
  const signatureId = 'sig-1';
  await raw.put('meta', header, 'vault');
  await raw.put('meta', { id: SETTINGS_CONTEXT, ...(await encryptJson(key, { ...DEFAULT_SETTINGS, lastOperator: 'Ana' }, SETTINGS_CONTEXT)) }, 'settings');
  await raw.put('packages', { id: pkg.id, ...(await encryptJson(key, { ...pkg, signatureId }, pkgContext(pkg.id))) });
  await raw.put('signatures', { id: signatureId, ...(await encryptBytes(key, PNG, sigContext(signatureId))) });
  raw.close();
  return { signatureId };
}

describe('migração do banco v1 para v2', () => {
  it('mantém os dados e cria contacts vazio', async () => {
    const name = `mig-${++n}`;
    const { signatureId } = await createV1(name);
    const db = await openDatabase(name);
    expect(db.version).toBe(DB_VERSION);
    expect(DB_VERSION).toBe(2);
    expect(await db.count('contacts')).toBe(0);

    const s = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), passthroughCoordinator);
    expect(s.get('pkg-1')?.code).toBe('ML1');
    expect(s.settings.lastOperator).toBe('Ana');
    expect(new Uint8Array(await (await s.loadSignature(signatureId)).arrayBuffer())).toEqual(PNG);

    const saved = await s.saveContact('A', '302', [{ phone: '11987654321' }]);
    expect(await s.getContact('A', '302')).toEqual(saved);
    await s.changePin(NEW_PIN);
    const again = await Session.open(db, await openVault(NEW_PIN, (await readVaultHeader(db))!), passthroughCoordinator);
    expect(again.get('pkg-1')?.code).toBe('ML1');
    expect(await again.listContacts()).toEqual([saved]);
    db.close();
  });

  it('instalação nova cria os 4 stores', async () => {
    const db = await openDatabase(`mig-${++n}`);
    expect([...db.objectStoreNames].sort()).toEqual(['contacts', 'meta', 'packages', 'signatures']);
    db.close();
  });

  it('conexão v1 sem versionchange: onBlocked é chamado e abre ao fechar', async () => {
    const name = `mig-${++n}`;
    await createV1(name);
    const old = await openDB(name, 1);
    const onBlocked = vi.fn();
    const opening = openDatabase(name, { onBlocked });
    await vi.waitFor(() => expect(onBlocked).toHaveBeenCalled());
    old.close();
    const db: Db = await opening;
    expect(db.version).toBe(2);
    db.close();
  });

  it('conexão v1 com watchClose: abre sem onBlocked', async () => {
    const name = `mig-${++n}`;
    await createV1(name);
    const old = await openDB(name, 1);
    const closed = vi.fn();
    watchClose(old as unknown as Db, closed);
    const onBlocked = vi.fn();
    const db = await openDatabase(name, { onBlocked });
    expect(onBlocked).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalled();
    db.close();
  });

  it('abrir v1 depois do upgrade dá VersionError com mensagem própria', async () => {
    const name = `mig-${++n}`;
    (await openDatabase(name)).close();
    const err = await openDB(name, 1).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as { name?: string }).name).toBe('VersionError');
    expect(openErrorMessage(err)).toBe('O app foi atualizado. Recarregue a página.');
    expect(openErrorMessage(new Error('x'))).toContain('Não foi possível abrir o armazenamento');
  });
});
