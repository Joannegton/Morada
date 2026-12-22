import { fromBase64 } from './base64url';
import { PAIRING_BLOB_MAX_BYTES } from './pairing-wire';
import { isEpoch, isObject } from './sync-wire';
import { UUID_RE } from './uuid';

/**
 * Respostas de `POST /v1/recovery/open` (`{condoId, epoch, keyId, blob}`) e `POST /v1/recovery/claim`
 * (`{deviceId, condoId, epoch, keyId}`), docs/arquitetura-sync.md, 3.6 e 7. Validação estrita; o que não bate devolve
 * null. Sem cripto e sem rede.
 */
export interface RecoveryOpen {
  condoId: string;
  epoch: string;
  /** 16 bytes (HKDF de M). */
  keyId: Uint8Array<ArrayBuffer>;
  /** Blob do código de recuperação (`AES-GCM(Kr, {M, condoId, apiOrigin})`). */
  blob: Uint8Array<ArrayBuffer>;
}

export interface RecoveryClaim {
  deviceId: string;
  condoId: string;
  epoch: string;
  keyId: Uint8Array<ArrayBuffer>;
}

function head(body: unknown): { condoId: string; epoch: string; keyId: Uint8Array<ArrayBuffer>; body: Record<string, unknown> } | null {
  if (!isObject(body)) return null;
  const { condoId, epoch } = body;
  if (typeof condoId !== 'string' || !UUID_RE.test(condoId) || !isEpoch(epoch) || typeof body.keyId !== 'string') return null;
  const keyId = fromBase64(body.keyId);
  if (keyId === null || keyId.length !== 16) return null;
  return { condoId, epoch, keyId, body };
}

export function parseRecoveryOpen(body: unknown): RecoveryOpen | null {
  const h = head(body);
  if (!h || typeof h.body.blob !== 'string') return null;
  const blob = fromBase64(h.body.blob);
  if (blob === null || blob.length < 29 || blob.length > PAIRING_BLOB_MAX_BYTES) return null;
  return { condoId: h.condoId, epoch: h.epoch, keyId: h.keyId, blob };
}

export function parseRecoveryClaim(body: unknown): RecoveryClaim | null {
  const h = head(body);
  const deviceId = h?.body.deviceId;
  if (!h || typeof deviceId !== 'string' || !UUID_RE.test(deviceId)) return null;
  return { deviceId, condoId: h.condoId, epoch: h.epoch, keyId: h.keyId };
}
