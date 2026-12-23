import { UserError } from '../errors';
import { closeAdmin, openAdminLock, type AdminAccess, type VaultHeaderV4 } from '../crypto/locks';
import { deriveUseKeys, WrongPinError } from '../crypto/vault';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, StoredRecord } from './database';
import { attemptWith, pinFailure } from './pin';
import { assertEpochNotBehind, assertVaultEpoch, VAULT_EPOCH_KEY } from './vault-header';

/** Outra operação mudou o cofre entre a conferência do PIN e a gravação. */
export const CHANGED_TEXT = 'Os dados mudaram durante a operação. Tente de novo.';
export const ADMIN_ONLY_TEXT = 'Só o síndico faz isso. Chame o síndico.';

/** Amarra chaves à fechadura que acabou de ser autenticada (só existe dentro de `withAdmin`). */
export type BindKeys = <K extends object>(keys: K) => K;

/**
 * R10: trocar M com o PIN compartilhado (fechadura 0) convivendo com PINs de pessoas deixaria o PIN curto abrindo o M novo.
 * O cabeçalho válido nunca tem as duas coisas com a 0 de administração (invariante de `locks.ts`); aqui vale também para a 0
 * sem administração (depois do ID-058): ela precisa ter saído antes de qualquer troca de M.
 */
export function assertCanChangeMaster(header: Pick<VaultHeaderV4, 'locks'>): void {
  if (header.locks.length > 1 && header.locks.some((l) => l.number === 0)) {
    throw new UserError('O PIN compartilhado ainda vale junto com os PINs de pessoas. Chame o síndico.');
  }
}

/**
 * Acesso de administração ao cofre v4 (R7, R13). Abre a fechadura `number` por `attemptWith`: o PIN errado conta no bloqueio
 * progressivo (global) e durante o bloqueio nem deriva a chave. Entrega `fn(admin, header, bind)`, com o cabeçalho que autenticou,
 * e SEMPRE zera o M transitório no `finally`. O `AdminAccess` nunca sai daqui: quem chama não o guarda (nem na sessão).
 *
 * Antes de entregar o acesso confere, como a abertura da sessão (R15): a epoch não está atrás do marcador local e o canário
 * `vault-epoch` bate com o cabeçalho, com a chave de dados derivada do M aberto. Sem isso, um cabeçalho antigo reposto (que o
 * PIN antigo ainda abre) passaria por administração legítima e as operações destrutivas (restaurar) apagariam os dados atuais.
 * Essas recusas (VaultKeyMismatchError) não contam como tentativa de PIN.
 *
 * Cofre que não é v4: UserError. Fechadura sem administração: "Só o síndico faz isso" (sem derivar o PBKDF2 e sem contar:
 * o cabeçalho é público e o PIN nem chegou a ser testado).
 */
export async function withAdmin<T>(
  db: Db,
  number: number,
  pin: string,
  fn: (admin: AdminAccess, header: VaultHeaderV4, bind: BindKeys) => Promise<T>,
  coord: TabCoordinator = browserCoordinator(),
  now: () => number = Date.now,
): Promise<T> {
  if (!pin) throw new WrongPinError();
  let seen: VaultHeaderV4 | undefined;
  let bindKeys: BindKeys | undefined;
  const r = await attemptWith(
    db,
    pin,
    async (p, h, lock, bind) => {
      if (h.version !== 4) throw new UserError('Este aparelho ainda não foi atualizado para esta operação.');
      const target = h.locks.find((l) => l.number === lock);
      if (target && !target.wrappedSigning) throw new UserError(ADMIN_ONLY_TEXT);
      const admin = await openAdminLock(h, lock, p);
      try {
        assertEpochNotBehind(h);
        const master = await crypto.subtle.importKey('raw', admin.m, 'HKDF', false, ['deriveKey', 'deriveBits']);
        const keys = await deriveUseKeys(master);
        await assertVaultEpoch(keys.data, h, (await db.get('meta', VAULT_EPOCH_KEY)) as StoredRecord | undefined);
      } catch (e) {
        closeAdmin(admin);
        throw e;
      }
      seen = h;
      bindKeys = bind;
      return admin;
    },
    now,
    coord,
    { lock: number },
  );
  if (!r.ok) throw pinFailure(r);
  try {
    return await fn(r.value, seen!, bindKeys!);
  } finally {
    closeAdmin(r.value);
  }
}
