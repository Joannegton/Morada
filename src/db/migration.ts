import { VaultChangedError } from '../errors';
import { keyOpensHeader, migrateFromV1, type VaultKeys } from '../crypto/vault';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, MigrationBlocked } from './database';
import { readStoredHeader, sameStoredHeader } from './vault-header';
import { rekeyAll, UnreadableRecordsError } from './rekey';

/**
 * Migração do cofre v1 -> v2 (docs/arquitetura-sync.md, 3.3), chamada logo depois do desbloqueio.
 * - Atômica: recifra tudo e troca o cabeçalho numa transação só; se algo falhar, o v1 fica intacto.
 * - Registro corrompido (encomenda, assinatura, ajustes): grava `meta.migrationBlocked` e NÃO tenta de
 *   novo a cada desbloqueio. O app segue em v1 e a tela de Ajustes oferece "Reparar" (com PIN).
 * - Falha transitória: não grava marca; tenta de novo no próximo desbloqueio.
 */
export type MigrationOutcome =
  | { status: 'current'; keys: VaultKeys }
  | { status: 'migrated'; keys: VaultKeys; droppedContacts: number; droppedStaff: number }
  | { status: 'blocked'; keys: VaultKeys; count: number }
  | { status: 'failed'; keys: VaultKeys };

export async function migrateVault(
  db: Db,
  keys: VaultKeys,
  coord: TabCoordinator = browserCoordinator(),
): Promise<MigrationOutcome> {
  const header = await readStoredHeader(db);
  if (!header) throw new VaultChangedError();
  if (header.version !== 1) {
    // Chaves sem `rid` são do v1: outra janela já migrou e esta sessão não vale mais.
    if (!keys.rid) throw new VaultChangedError();
    return { status: 'current', keys };
  }
  const blocked = (await db.get('meta', 'migrationBlocked')) as MigrationBlocked | undefined;
  if (blocked) return { status: 'blocked', keys, count: blocked.count };

  let outcome: MigrationOutcome;
  try {
    outcome = await coord.withWriteLock(async (): Promise<MigrationOutcome> => {
      const current = await readStoredHeader(db);
      if (!current || current.version !== 1 || !sameStoredHeader(current, header) || !(await keyOpensHeader(keys.data, current))) {
        throw new VaultChangedError();
      }
      const next = await migrateFromV1(keys.data, current);
      try {
        const r = await rekeyAll({
          db,
          oldKey: keys.data,
          expected: current,
          next,
          dropUnreadable: false,
          onHeaderMismatch: () => new VaultChangedError(),
        });
        return { status: 'migrated', keys: next.keys, droppedContacts: r.droppedContacts, droppedStaff: r.droppedStaff };
      } catch (e) {
        if (!(e instanceof UnreadableRecordsError)) throw e;
        await db.put('meta', { reason: 'corrupt', count: e.records.length } satisfies MigrationBlocked, 'migrationBlocked');
        return { status: 'blocked', keys, count: e.records.length };
      }
    });
  } catch (e) {
    if (e instanceof VaultChangedError) throw e;
    console.error('Migração do cofre adiada:', e instanceof Error ? e.name : typeof e);
    return { status: 'failed', keys };
  }
  if (outcome.status === 'migrated') coord.announce('pin-changed');
  return outcome;
}
