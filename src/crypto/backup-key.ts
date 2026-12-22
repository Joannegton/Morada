import { deriveKek, encryptBytes, KDF_ITERATIONS, randomBytes, WrongPinError, type Bytes, type EncryptedBlob } from './vault';

/**
 * Chave de backup (backup v3, docs/arquitetura-sync.md A1): 256 bits aleatórios por arquivo, embrulhados pela KEK
 * do PIN com um salt só do arquivo. Não tem relação com o segredo mestre M do cofre: o arquivo não leva M nem
 * nada derivado dele. Quebrar o PIN de um backup revela só o conteúdo daquele arquivo.
 */

const BACKUP_KEY_BYTES = 32;
const SALT_BYTES = 16;
const WRAP_AAD_PREFIX = 'backup-key:v3:';

export interface BackupKeyHeader {
  version: 3;
  salt: Bytes; // 16 bytes
  iterations: number;
  /** AES-GCM(KEK do PIN, BK), AAD "backup-key:v3:" + salt. Tamanho fixo: 32 + 16 bytes. */
  wrapped: EncryptedBlob;
}

/** Tamanho do embrulho (BK + tag GCM). */
export const WRAPPED_BACKUP_KEY_BYTES = BACKUP_KEY_BYTES + 16;

const encoder = new TextEncoder();

function wrapContext(salt: Bytes): string {
  return WRAP_AAD_PREFIX + Array.from(salt, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** BK nova (não extraível) e o cabeçalho que a embrulha com o PIN. BK em bytes só vive aqui e é zerada no fim. */
export async function createBackupKey(pin: string): Promise<{ header: BackupKeyHeader; key: CryptoKey }> {
  const salt = randomBytes(SALT_BYTES);
  const kek = await deriveKek(pin, salt, KDF_ITERATIONS, ['encrypt']);
  const raw = randomBytes(BACKUP_KEY_BYTES);
  try {
    const wrapped = await encryptBytes(kek, raw, wrapContext(salt));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { header: { version: 3, salt, iterations: KDF_ITERATIONS, wrapped }, key };
  } finally {
    raw.fill(0);
  }
}

/** Abre a BK com o PIN. PIN errado (ou embrulho adulterado) lança WrongPinError. */
export async function openBackupKey(pin: string, header: BackupKeyHeader): Promise<CryptoKey> {
  const kek = await deriveKek(pin, header.salt, header.iterations, ['unwrapKey']);
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      header.wrapped.data,
      kek,
      { name: 'AES-GCM', iv: header.wrapped.iv, additionalData: encoder.encode(wrapContext(header.salt)) },
      'AES-GCM',
      false,
      ['encrypt', 'decrypt'],
    );
  } catch {
    throw new WrongPinError();
  }
}
