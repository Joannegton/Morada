import { isPostedAt, isRotationId } from '../domain/rotation';
import { isVaultHeaderV4, openVaultLock, type VaultHeaderV4 } from './locks';
import { decryptJson, encryptJson, openVaultWithExtra, sealMasterWithPin, WrongPinError, type Bytes, type EncryptedBlob, type VaultHeaderV2, type VaultKeys } from './vault';

/**
 * Registro `meta['pending-rotation']` (docs/arquitetura-sync.md, 3.9): a troca de chave preparada e ainda não aplicada.
 * Nada aqui está em claro além do id opaco e do instante do primeiro envio:
 * - `next`: cabeçalho v2 do M′ (salt novo, `wrapped` = AES-GCM(KEK′, M′), keyId′ e verificador′), com a KEK′ derivada do PIN;
 * - `sealed`: AES-GCM(KEK′, JSON `SealedRotation`, AAD `pending-rotation:v1:<rotationId>`).
 * M′ nunca reaparece em bytes: a retomada abre `next` e devolve só chaves não extraíveis.
 *
 * Cofre v4 (ID-057c): `v: 2`, com `next` = cabeçalho v4 JÁ ASSINADO (epoch + 1, mesmas fechaduras e mesmos PINs, M′ embrulhado em
 * cada uma) e `sealed` cifrado com a chave de dados de M′ (AAD `pending-rotation:v2:<rotationId>`). A retomada abre `next` com
 * `openVaultLock(next, n, pin)`. O registro só vale sobre o cabeçalho gravado da MESMA geração (v1 sobre v4 e v2 sobre v2 são
 * ilegíveis: ver `readPendingRotation`); nunca se adota um `next` de outra geração.
 */
interface PendingBase {
  rotationId: string;
  sealed: EncryptedBlob;
  /** Gravado ANTES do primeiro POST (write-ahead). */
  postedAt?: string;
}
export interface PendingRotationV1 extends PendingBase {
  v: 1;
  next: VaultHeaderV2;
}
export interface PendingRotationV2 extends PendingBase {
  v: 2;
  next: VaultHeaderV4;
}
export type PendingRotation = PendingRotationV1 | PendingRotationV2;

export const pendingRotationAad = (rotationId: string, v: 1 | 2 = 1): string => `pending-rotation:v${v}:${rotationId}`;

export async function sealPendingRotation(
  pin: string,
  m: Bytes,
  rotationId: string,
  body: unknown,
): Promise<{ record: PendingRotationV1; keys: Required<VaultKeys> }> {
  const { header, keys, sealed } = await sealMasterWithPin(pin, m, body, pendingRotationAad(rotationId));
  return { record: { v: 1, rotationId, next: header, sealed }, keys };
}

/** Cofre v4: sela o corpo com a chave de dados de M′ (o cabeçalho `next` já vem assinado por `rewrapAllLocks`). */
export async function sealPendingRotationV4(
  next: { header: VaultHeaderV4; keys: Required<VaultKeys> },
  rotationId: string,
  body: unknown,
): Promise<PendingRotationV2> {
  return { v: 2, rotationId, next: next.header, sealed: await encryptJson(next.keys.data, body, pendingRotationAad(rotationId, 2)) };
}

/**
 * Abre o pendente com o PIN. WrongPinError se o PIN estiver errado ou o registro tiver sido alterado. No v4 abre a fechadura
 * `lock` de `next` (assinatura conferida: adulteração é VaultTamperedError).
 */
export async function openPendingRotation(pin: string, rec: PendingRotation, lock: number): Promise<{ keys: Required<VaultKeys>; body: unknown }> {
  if (rec.v === 2) {
    const keys = await openVaultLock(rec.next, lock, pin);
    try {
      return { keys, body: await decryptJson<unknown>(keys.data, rec.sealed, pendingRotationAad(rec.rotationId, 2)) };
    } catch {
      throw new WrongPinError();
    }
  }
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
  if ((r.v !== 1 && r.v !== 2) || !isRotationId(r.rotationId) || !isBlob(r.sealed)) return null;
  if (r.postedAt !== undefined && !isPostedAt(r.postedAt)) return null;
  const common = { rotationId: r.rotationId, sealed: r.sealed, ...(r.postedAt !== undefined && { postedAt: r.postedAt }) };
  if (r.v === 2) return isVaultHeaderV4(r.next) ? { v: 2, next: r.next, ...common } : null;
  const h = r.next as Record<string, unknown> | undefined;
  if (typeof h !== 'object' || h === null || h.version !== 2) return null;
  const { salt, keyId, iterations, wrapped, verifier } = h;
  if (!isBytes(salt, 16) || !isBytes(keyId, 16)) return null;
  if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 1 || !isBlob(wrapped) || !isBlob(verifier)) return null;
  const next: VaultHeaderV2 = { version: 2, salt, iterations, wrapped, keyId, verifier };
  return { v: 1, next, ...common };
}

const sameBlob = (a: EncryptedBlob, b: EncryptedBlob): boolean => sameBytes(a.iv, b.iv) && sameBytes(new Uint8Array(a.data), new Uint8Array(b.data));
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * `next` amarrado à âncora atual: mesmas fechaduras (número, salt, iterações, par público, âncora e chaves privadas seladas).
 * Só `wrappedM`, `keyId`, `verifier`, `epoch` e `signature` podem mudar. Um `next` assinado com outro par (fechadura recriada
 * com o mesmo PIN) não passa.
 */
export function sameLockAnchors(next: VaultHeaderV4, cur: VaultHeaderV4): boolean {
  if (next.locks.length !== cur.locks.length) return false;
  return next.locks.every((n, i) => {
    const c = cur.locks[i]!;
    return (
      n.number === c.number &&
      n.iterations === c.iterations &&
      sameBytes(n.salt, c.salt) &&
      sameBytes(n.publicKey, c.publicKey) &&
      sameBlob(n.wrappedAnchor, c.wrappedAnchor) &&
      sameBlob(n.wrappedPrivate, c.wrappedPrivate) &&
      (n.wrappedSigning === undefined ? c.wrappedSigning === undefined : c.wrappedSigning !== undefined && sameBlob(n.wrappedSigning, c.wrappedSigning))
    );
  });
}
