import { VaultChangedError } from '../errors';
import { createSharedLockVault, existingSecretFormatOk } from '../crypto/locks';
import { keyOpensHeader, migrateFromV1, sameBytes, unwrapMasterBytes, type VaultKeys } from '../crypto/vault';
import { atomicWrite } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, MigrationBlocked } from './database';
import { bindSharedLock, openedLockOf } from './pin';
import { rekeyAll, UnreadableRecordsError } from './rekey';
import { hasPendingRotation } from './sync-store';
import { assertNotDowngraded, markVaultV4, readStoredHeader, sameStoredHeader, sealVaultEpoch, VAULT_EPOCH_KEY } from './vault-header';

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

/**
 * Migração do cofre v2 -> v4 (ID-057d), no desbloqueio com o PIN digitado. Só troca o cabeçalho: o M continua o mesmo, então
 * nenhum registro é recifrado. O mesmo PIN embrulha o mesmo M na fechadura nº 0 (administração provisória, ver `locks.ts`).
 * - Fail-closed e resistente a queda: cabeçalho v4 e canário `vault-epoch` saem na MESMA transação, conferida contra o
 *   cabeçalho v2 lido (outra aba que migrou antes vira VaultChangedError). Se algo falhar, tudo continua v2 e a próxima abertura
 *   tenta de novo. O marcador local (`pe:cofre-v4`) só é gravado DEPOIS do commit: v2 com marcador seria recusado (R3).
 * - Fica para o próximo desbloqueio (`deferred`) sem PIN digitado (ex.: entrada pelo backup) ou com troca de chave pendente
 *   (o `next` dela é um cabeçalho v2).
 * - Não aplica as regras de PIN novo (`existingPin`): o PIN já abriu o cofre e pode não passar nelas.
 * - M em bytes só existe aqui, transitório, e é zerado no `finally`. Nada do PIN ou de M é gravado ou logado.
 * Devolve as chaves da sessão (o M é o mesmo) já amarradas à fechadura 0.
 */
export type LockMigrationOutcome =
  /** Já era v4. */
  | { status: 'current'; keys: VaultKeys }
  /** Cofre ainda v1 (migração v1→v2 bloqueada ou adiada): nada a fazer aqui. */
  | { status: 'not-v2'; keys: VaultKeys }
  | { status: 'migrated'; keys: VaultKeys }
  /** Sem PIN digitado ou com troca de chave pendente: fica para o próximo desbloqueio. */
  | { status: 'deferred'; keys: VaultKeys }
  /** O PIN antigo não tem o formato mínimo (só dígitos, 6+): a migração não é possível sem trocar o PIN. */
  | { status: 'needs-pin-change'; keys: VaultKeys }
  | { status: 'failed'; keys: VaultKeys };

export async function migrateToLocks(
  db: Db,
  keys: VaultKeys,
  pin: string | undefined,
  coord: TabCoordinator = browserCoordinator(),
  /** Chamado quando a migração de fato começa (antes do PBKDF2 lento): a tela avisa para não fechar. */
  onStart?: () => void,
): Promise<LockMigrationOutcome> {
  const header = await readStoredHeader(db);
  if (!header) throw new VaultChangedError();
  if (header.version === 4) {
    // Chaves do v2 (sem fechadura amarrada) com cabeçalho v4: outra janela migrou e esta sessão não vale mais.
    if (openedLockOf(keys) === undefined) throw new VaultChangedError();
    return { status: 'current', keys };
  }
  if (header.version !== 2) return { status: 'not-v2', keys };
  await assertNotDowngraded(db, header); // v2 com marcador/canário: VaultTamperedError, sem migrar
  if (!pin || (await hasPendingRotation(db))) return { status: 'deferred', keys };
  if (!existingSecretFormatOk(pin, 8)) return { status: 'needs-pin-change', keys }; // antes de qualquer PBKDF2
  onStart?.();

  try {
    // PBKDF2 (lento) fora da trava entre abas.
    const m = await unwrapMasterBytes(header, pin);
    let created: Awaited<ReturnType<typeof createSharedLockVault>>;
    try {
      created = await createSharedLockVault(pin, { m, existingPin: true });
    } finally {
      m.fill(0);
    }
    if (!sameBytes(created.keyId, header.keyId)) throw new Error('keyId diferente');
    const epoch = await sealVaultEpoch(created.keys.data, created.header);
    let raced = false;
    await coord.withWriteLock(async () => {
      if (await hasPendingRotation(db)) {
        raced = true; // outra aba preparou uma troca de chave no meio: fica para o próximo desbloqueio
        return;
      }
      await atomicWrite(
        db,
        ['meta'],
        (tx, add) => {
          add(tx.objectStore('meta').put(created.header, 'vault'));
          add(tx.objectStore('meta').put(epoch, VAULT_EPOCH_KEY));
        },
        { accept: (cur) => !!cur && cur.version === 2 && sameStoredHeader(cur, header), reject: () => new VaultChangedError() },
      );
    });
    if (raced) return { status: 'deferred', keys };
    markVaultV4(created.header.epoch);
  } catch (e) {
    if (e instanceof VaultChangedError) throw e;
    console.error('Migração para fechaduras adiada:', e instanceof Error ? e.name : typeof e);
    return { status: 'failed', keys };
  }
  coord.announce('pin-changed');
  return { status: 'migrated', keys: bindSharedLock(keys) };
}
