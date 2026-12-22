import { recoveryAad } from './keys';
import { decryptBytes, encryptBytes, type Bytes } from './vault';

/**
 * Blob do código de recuperação (docs/arquitetura-sync.md, 3.6): AES-GCM com `Kr` e AAD `recovery:v1:<condoId>`, no
 * mesmo formato do pareamento (IV de 12 bytes + texto cifrado + tag). O AAD amarra o blob ao condomínio.
 */

const IV_BYTES = 12;

export async function sealRecoveryBlob(wrap: CryptoKey, condoId: string, payload: Bytes): Promise<Bytes> {
  const { iv, data } = await encryptBytes(wrap, payload, recoveryAad(condoId));
  const out = new Uint8Array(IV_BYTES + data.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(data), IV_BYTES);
  return out;
}

/** null se não abrir (código errado, AAD de outro condomínio ou blob adulterado). */
export async function openRecoveryBlob(wrap: CryptoKey, condoId: string, blob: Uint8Array): Promise<Bytes | null> {
  if (blob.length < IV_BYTES + 16) return null;
  try {
    return await decryptBytes(wrap, { iv: new Uint8Array(blob.slice(0, IV_BYTES)), data: new Uint8Array(blob.subarray(IV_BYTES)).buffer }, recoveryAad(condoId));
  } catch {
    return null;
  }
}
