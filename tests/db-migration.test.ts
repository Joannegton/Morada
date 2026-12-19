import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import { openVault } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { DB_VERSION, openDatabase, readLockout, readVaultHeader, watchClose, type Db } from '../src/db/database';
import { Session } from '../src/db/session';
import { openErrorMessage } from '../src/ui/boot';
import { createV1Database, V1_PIN, V1_PNG } from './helpers/v1-fixture';

let n = 0;

describe('esquema do banco (v3)', () => {
  it('banco v2 existente mantém os dados, ganha o store sync e a marca de migração', async () => {
    const name = `mig-${++n}`;
    await createV1Database(name, { contacts: 1 });
    const db = await openDatabase(name);
    expect(db.version).toBe(DB_VERSION);
    expect(DB_VERSION).toBe(3);
    expect([...db.objectStoreNames].sort()).toEqual(['contacts', 'meta', 'packages', 'signatures', 'sync']);
    expect(await db.get('meta', 'needsVaultMigration')).toBe(true);
    expect(await db.count('sync')).toBe(0);
    expect((await readVaultHeader(db))!.version).toBe(1); // o upgrade não toca nos registros
    expect(await db.count('packages')).toBe(2);
    // o cofre v1 continua abrindo (a migração roda no desbloqueio)
    const s = await Session.open(db, await openVault(V1_PIN, (await readVaultHeader(db))!), passthroughCoordinator);
    expect(s.get('pkg-1')?.code).toBe('ML1');
    expect(new Uint8Array(await (await s.loadSignature('sig-1')).arrayBuffer())).toEqual(V1_PNG);
    db.close();
  });

  it('instalação nova cria os 5 stores e nenhuma marca de migração', async () => {
    const db = await openDatabase(`mig-${++n}`);
    expect([...db.objectStoreNames].sort()).toEqual(['contacts', 'meta', 'packages', 'signatures', 'sync']);
    expect(await db.get('meta', 'needsVaultMigration')).toBeUndefined();
    db.close();
  });

  it('conexão antiga sem versionchange: onBlocked é chamado e abre ao fechar', async () => {
    const name = `mig-${++n}`;
    await createV1Database(name);
    const old = await openDB(name, 2);
    const onBlocked = vi.fn();
    const opening = openDatabase(name, { onBlocked });
    await vi.waitFor(() => expect(onBlocked).toHaveBeenCalled());
    old.close();
    const db: Db = await opening;
    expect(db.version).toBe(DB_VERSION);
    db.close();
  });

  it('conexão antiga com watchClose: abre sem onBlocked', async () => {
    const name = `mig-${++n}`;
    await createV1Database(name);
    const old = await openDB(name, 2);
    const closed = vi.fn();
    watchClose(old as unknown as Db, closed);
    const onBlocked = vi.fn();
    const db = await openDatabase(name, { onBlocked });
    expect(onBlocked).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalled();
    db.close();
  });

  it('M3: aba antiga (DB_VERSION menor) não abre o banco novo, logo não grava nem conta tentativa errada', async () => {
    const name = `mig-${++n}`;
    await createV1Database(name);
    const db = await openDatabase(name);
    const before = await readLockout(db);
    const err = await openDB(name, 2).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as { name?: string }).name).toBe('VersionError');
    expect(openErrorMessage(err)).toBe('O app foi atualizado. Recarregue a página.');
    expect(openErrorMessage(new Error('x'))).toContain('Não foi possível abrir o armazenamento');
    expect(await readLockout(db)).toEqual(before);
    expect(await db.count('packages')).toBe(2);
    db.close();
  });
});
