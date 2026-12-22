import { createBackupKey } from '../../src/crypto/backup-key';
import { openVault, type VaultHeader } from '../../src/crypto/vault';
import { exportBackup } from '../../src/db/backup';
import type { Db } from '../../src/db/database';

const b64 = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const rec = (r: { id: string; iv: Uint8Array; data: ArrayBuffer }) => ({ id: r.id, iv: b64(r.iv), data: b64(new Uint8Array(r.data)) });
const blob = (x: { iv: Uint8Array; data: ArrayBuffer }) => ({ iv: b64(x.iv), data: b64(new Uint8Array(x.data)) });

/** Backup v3 gerado pelo código atual, abrindo o cofre do banco com o PIN dado. */
export async function exportV3(db: Db, pin: string, opts: Parameters<typeof exportBackup>[3] = {}): Promise<Blob> {
  const header = (await db.get('meta', 'vault')) as VaultHeader;
  return exportBackup(db, (await openVault(pin, header)).data, await createBackupKey(pin), opts);
}

/**
 * Arquivo no formato ANTIGO (exatamente como o exportBackup do ID-030 gravava): cópia dos registros já cifrados
 * com o cofre do aparelho + o cabeçalho do cofre (v1 ou v2). Serve de fixture para restaurar v1/v2.
 */
export async function legacyBackupText(db: Db): Promise<string> {
  const header = (await db.get('meta', 'vault')) as VaultHeader;
  const settings = (await db.get('meta', 'settings')) as { id: string; iv: Uint8Array; data: ArrayBuffer } | undefined;
  const base = { salt: b64(header.salt), iterations: header.iterations, verifier: blob(header.verifier) };
  const vault =
    header.version === 1
      ? { version: 1, ...base }
      : { version: 2, ...base, wrapped: blob(header.wrapped), keyId: b64(header.keyId) };
  return JSON.stringify({
    format: 'portaria-encomendas-backup',
    version: 2,
    createdAt: new Date().toISOString(),
    vault,
    settings: settings ? rec(settings) : null,
    packages: (await db.getAll('packages')).map(rec),
    signatures: (await db.getAll('signatures')).map(rec),
    contacts: (await db.getAll('contacts')).map(rec),
  });
}
