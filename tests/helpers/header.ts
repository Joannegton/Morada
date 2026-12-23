import type { VaultHeader } from '../../src/crypto/vault';
import type { Db } from '../../src/db/database';
import { readStoredHeader } from '../../src/db/vault-header';

/** Cabeçalho v1/v2 como os testes antigos o leem (falha se o cofre for v4). */
export async function readVaultHeader(db: Db): Promise<VaultHeader | undefined> {
  const header = await readStoredHeader(db);
  if (header && header.version === 4) throw new Error('cofre v4: use readStoredHeader');
  return header;
}
