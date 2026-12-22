import { fromBase64 } from './base64url';
import { UUID_RE } from './uuid';
import { isEpoch, isObject } from './sync-wire';

/**
 * Formatos do pareamento (docs/arquitetura-sync.md, 3.5 e 7): o conteúdo do blob e as respostas da API.
 * Validação estrita; o que não bate devolve null. Sem cripto e sem rede.
 */

/** Limite do blob no servidor (IV + texto cifrado + tag). */
export const PAIRING_BLOB_MAX_BYTES = 512;
export const MASTER_BYTES = 32;

export interface PairingPayload {
  /** M, o segredo mestre do condomínio. Quem recebe zera depois do uso. */
  m: Uint8Array<ArrayBuffer>;
  condoId: string;
  apiOrigin: string;
}

/** Versão do formato binário do conteúdo do blob. */
const PAYLOAD_VERSION = 1;
const UUID_BYTES = 16;

/**
 * Formato fixo, binário: versão (1 byte), M (32), condoId (16), tamanho de apiOrigin (1) e apiOrigin em UTF-8.
 * Nenhuma string (nem JSON) contém M. O JavaScript não garante zerar memória; zerar os buffers só reduz a janela.
 */
export function encodePairingPayload(p: PairingPayload): Uint8Array<ArrayBuffer> {
  const origin = new TextEncoder().encode(p.apiOrigin);
  const id = uuidToBytes(p.condoId);
  if (p.m.length !== MASTER_BYTES || id === null || origin.length > 255) throw new Error('conteúdo de pareamento inválido');
  const out = new Uint8Array(1 + MASTER_BYTES + UUID_BYTES + 1 + origin.length);
  out[0] = PAYLOAD_VERSION;
  out.set(p.m, 1);
  out.set(id, 1 + MASTER_BYTES);
  out[1 + MASTER_BYTES + UUID_BYTES] = origin.length;
  out.set(origin, 2 + MASTER_BYTES + UUID_BYTES);
  return out;
}

export function parsePairingPayload(bytes: Uint8Array): PairingPayload | null {
  const head = 2 + MASTER_BYTES + UUID_BYTES;
  if (bytes.length < head || bytes[0] !== PAYLOAD_VERSION || bytes.length !== head + bytes[head - 1]!) return null;
  let apiOrigin: string;
  try {
    apiOrigin = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(head));
  } catch {
    return null;
  }
  if (!/^https:\/\/[\x21-\x7e]{1,193}$/.test(apiOrigin)) return null;
  const hex = Array.from(bytes.subarray(1 + MASTER_BYTES, 1 + MASTER_BYTES + UUID_BYTES), (x) => x.toString(16).padStart(2, '0')).join('');
  const condoId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!UUID_RE.test(condoId)) return null;
  return { m: new Uint8Array(bytes.subarray(1, 1 + MASTER_BYTES)), condoId, apiOrigin };
}

function uuidToBytes(uuid: string): Uint8Array | null {
  if (!UUID_RE.test(uuid)) return null;
  const hex = uuid.replace(/-/g, '');
  return Uint8Array.from({ length: UUID_BYTES }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/** Identificador curto do condomínio para o porteiro comparar entre os aparelhos: 4 primeiros bytes do id, `AB12-CD34`. */
export function condoShortId(condoId: string): string {
  const h = condoId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4)}`;
}

/** `GET /v1/pairings/:id`, visão do criador. `claimed` traz o aparelho que reivindicou, para o código de confirmação. */
export type PairingStatus =
  | { status: 'waiting' | 'confirmed' | 'expired' }
  | { status: 'claimed'; deviceId: string; tokenHash: Uint8Array<ArrayBuffer>; tokenHashText: string };

export function parsePairingStatus(body: unknown): PairingStatus | null {
  if (!isObject(body)) return null;
  const s = body.status;
  if (s === 'waiting' || s === 'confirmed' || s === 'expired') return { status: s };
  if (s !== 'claimed') return null;
  if (typeof body.deviceId !== 'string' || !UUID_RE.test(body.deviceId) || typeof body.tokenHash !== 'string') return null;
  const tokenHash = fromBase64(body.tokenHash);
  if (tokenHash === null || tokenHash.length !== 32) return null;
  return { status: 'claimed', deviceId: body.deviceId, tokenHash, tokenHashText: body.tokenHash };
}

/** `POST /v1/pairings/:id/claim` -> `{deviceId}`. */
export function parseClaimResponse(body: unknown): string | null {
  return isObject(body) && typeof body.deviceId === 'string' && UUID_RE.test(body.deviceId) ? body.deviceId : null;
}

export interface PairingResult {
  blob: Uint8Array;
  condoId: string;
  epoch: string;
  /** 16 bytes (HKDF de M). */
  keyId: Uint8Array;
}

/** `GET /v1/pairings/:id/result` (200). */
export function parsePairingResult(body: unknown): PairingResult | null {
  if (!isObject(body) || typeof body.blob !== 'string' || typeof body.condoId !== 'string' || typeof body.keyId !== 'string') return null;
  if (!UUID_RE.test(body.condoId) || !isEpoch(body.epoch)) return null;
  const blob = fromBase64(body.blob);
  const keyId = fromBase64(body.keyId);
  if (blob === null || blob.length < 29 || blob.length > PAIRING_BLOB_MAX_BYTES || keyId === null || keyId.length !== 16) return null;
  return { blob, condoId: body.condoId, epoch: body.epoch, keyId };
}
