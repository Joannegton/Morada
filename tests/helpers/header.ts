import { WrongPinError, type VaultHeader, type VaultKeys } from '../../src/crypto/vault';
import { passthroughCoordinator, type TabCoordinator } from '../../src/db/coordination';
import { attemptPin } from '../../src/db/pin';
import type { Db } from '../../src/db/database';
import { readStoredHeader } from '../../src/db/vault-header';

/** Cabeçalho v1/v2 como os testes antigos o leem (falha se o cofre for v4). */
export async function readVaultHeader(db: Db): Promise<VaultHeader | undefined> {
  const header = await readStoredHeader(db);
  if (header && header.version === 4) throw new Error('cofre v4: use readStoredHeader');
  return header;
}

/**
 * Chaves de sessão como o desbloqueio real as entrega (vale para cofre v2 e v4; no v4 já vêm amarradas à fechadura).
 * PIN errado lança WrongPinError, como `openVault`.
 */
export async function openKeys(db: Db, pin: string, coord: TabCoordinator = passthroughCoordinator): Promise<VaultKeys> {
  const r = await attemptPin(db, pin, Date.now, coord, { lock: 0 });
  if (!r.ok) throw new WrongPinError();
  return r.key;
}
