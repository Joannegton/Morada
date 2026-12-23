import { createVault, type VaultKeys } from '../../src/crypto/vault';
import { browserCoordinator, type TabCoordinator } from '../../src/db/coordination';
import type { Db } from '../../src/db/database';
import { readStoredHeader } from '../../src/db/vault-header';
import { UserError } from '../../src/errors';

/**
 * Cria um cofre v2 (PIN único) como o app fazia antes do ID-057d. Produção só cria v4 (`initializeVault`); os testes dos
 * fluxos de v2 e da migração v2 -> v4 semeiam o cofre antigo por aqui.
 */
export async function initializeVaultV2(db: Db, pin: string, coord: TabCoordinator = browserCoordinator()): Promise<VaultKeys> {
  const { header, keys } = await createVault(pin);
  await coord.withWriteLock(async () => {
    if (await readStoredHeader(db)) throw new UserError('O app já foi configurado em outra janela.');
    await db.put('meta', header, 'vault');
  });
  coord.announce('created');
  return keys;
}
