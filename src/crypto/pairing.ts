import { pairingAad } from './keys';
import { decryptBytes, encryptBytes, type Bytes } from './vault';

/**
 * Blob do pareamento (docs/arquitetura-sync.md, 3.5): AES-GCM com `Kp` e AAD `pair:v1:<pairingId>`, no formato
 * IV (12 bytes) + texto cifrado + tag. O AAD amarra o blob ao pareamento: o servidor não consegue trocá-lo por outro.
 */

const IV_BYTES = 12;

export async function sealPairingBlob(wrap: CryptoKey, pairingId: string, payload: Bytes): Promise<Bytes> {
  const { iv, data } = await encryptBytes(wrap, payload, pairingAad(pairingId));
  const out = new Uint8Array(IV_BYTES + data.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(data), IV_BYTES);
  return out;
}

/** null se não abrir (chave errada, AAD de outro pareamento ou blob adulterado). */
export async function openPairingBlob(wrap: CryptoKey, pairingId: string, blob: Uint8Array): Promise<Bytes | null> {
  if (blob.length < IV_BYTES + 16) return null;
  try {
    return await decryptBytes(wrap, { iv: new Uint8Array(blob.slice(0, IV_BYTES)), data: new Uint8Array(blob.subarray(IV_BYTES)).buffer }, pairingAad(pairingId));
  } catch {
    return null;
  }
}
