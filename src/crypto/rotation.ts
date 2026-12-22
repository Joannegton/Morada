import { isPostedAt, isRotationId } from '../domain/rotation';
import { openVaultWithExtra, sealMasterWithPin, type Bytes, type EncryptedBlob, type VaultHeaderV2, type VaultKeys } from './vault';

/**
 * Registro `meta['pending-rotation']` (docs/arquitetura-sync.md, 3.9): a troca de chave preparada e ainda não aplicada.
 * Nada aqui está em claro além do id opaco e do instante do primeiro envio:
 * - `next`: cabeçalho v2 do M′ (salt novo, `wrapped` = AES-GCM(KEK′, M′), keyId′ e verificador′), com a KEK′ derivada do PIN;
 * - `sealed`: AES-GCM(KEK′, JSON `SealedRotation`, AAD `pending-rotation:v1:<rotationId>`).
 * M′ nunca reaparece em bytes: a retomada abre `next` e devolve só chaves não extraíveis.
 */
export interface PendingRotation {
  v: 1;
  rotationId: string;
  next: VaultHeaderV2;
  sealed: EncryptedBlob;
  /** Gravado ANTES do primeiro POST (write-ahead). */
  postedAt?: string;
}

export const pendingRotationAad = (rotationId: string): string => `pending-rotation:v1:${rotationId}`;

export async function sealPendingRotation(
  pin: string,
  m: Bytes,
  rotationId: string,
  body: unknown,
): Promise<{ record: PendingRotation; keys: Required<VaultKeys> }> {
  const { header, keys, sealed } = await sealMasterWithPin(pin, m, body, pendingRotationAad(rotationId));
  return { record: { v: 1, rotationId, next: header, sealed }, keys };
}

/** Abre o pendente com o PIN. WrongPinError se o PIN estiver errado ou o registro tiver sido alterado. */
export async function openPendingRotation(pin: string, rec: PendingRotation): Promise<{ keys: Required<VaultKeys>; body: unknown }> {
  const { keys, extra } = await openVaultWithExtra(pin, rec.next, rec.sealed, pendingRotationAad(rec.rotationId));
  return { keys, body: extra };
}

const isBytes = (v: unknown, n?: number): v is Bytes => v instanceof Uint8Array && (n === undefined || v.length === n);
const isBlob = (v: unknown): v is EncryptedBlob =>
  typeof v === 'object' && v !== null && isBytes((v as EncryptedBlob).iv, 12) && (v as EncryptedBlob).data instanceof ArrayBuffer && (v as EncryptedBlob).data.byteLength >= 16;

/** Forma do que o IndexedDB devolve. Qualquer desvio é null (o registro é tratado como ausente, nunca apagado). */
export function parsePendingRotation(raw: unknown): PendingRotation | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || !isRotationId(r.rotationId) || !isBlob(r.sealed)) return null;
  if (r.postedAt !== undefined && !isPostedAt(r.postedAt)) return null;
  const h = r.next as Record<string, unknown> | undefined;
  if (typeof h !== 'object' || h === null || h.version !== 2) return null;
  const { salt, keyId, iterations, wrapped, verifier } = h;
  if (!isBytes(salt, 16) || !isBytes(keyId, 16)) return null;
  if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 1 || !isBlob(wrapped) || !isBlob(verifier)) return null;
  const next: VaultHeaderV2 = { version: 2, salt, iterations, wrapped, keyId, verifier };
  const out: PendingRotation = { v: 1, rotationId: r.rotationId, next, sealed: r.sealed };
  if (r.postedAt !== undefined) out.postedAt = r.postedAt;
  return out;
}
