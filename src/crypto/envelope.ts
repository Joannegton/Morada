import {
  isLiveLength,
  liveTierFor,
  MAX_SIGNATURE_PLAINTEXT,
  parseEnvelopeBytes,
  LIVE_TIERS,
  TOMBSTONE_PLAINTEXT,
  type EnvelopeKind,
  type ParseResult,
} from '../domain/sync-envelope';
import { hmacRid, RID_BYTES, toHex } from './keys';
import { randomBytes, type Bytes } from './vault';

/**
 * Envelope de sincronização (docs/arquitetura-sync.md, 4.3).
 * texto claro = [u32 BE tamanho][JSON UTF-8][zeros até a faixa]; cifrado = IV(12) || AES-GCM(texto claro) com tag de 16.
 * AAD = "sync:v1:<condoId>:<rid em hex>". O rid (HMAC de tipo:id) amarra tipo e id ao blob, e `openEnvelope` o confere.
 * Vivo: faixas de 512 B a 16 KiB, depois múltiplos de 16 KiB (cifrado: 540 a 262 172 B).
 * Tombstone: 256 B de texto claro, 284 B cifrado, e nenhum registro vivo tem esse tamanho.
 * O IV é sempre aleatório (`randomBytes`); testes fixam o IV espionando `crypto.getRandomValues`.
 */

export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const OVERHEAD_BYTES = IV_BYTES + TAG_BYTES;
export const MIN_LIVE_BLOB = LIVE_TIERS[0]! + OVERHEAD_BYTES; // 540
export const MAX_LIVE_BLOB = MAX_SIGNATURE_PLAINTEXT + OVERHEAD_BYTES; // 262172
export const TOMBSTONE_BLOB = TOMBSTONE_PLAINTEXT + OVERHEAD_BYTES; // 284
const FRAME_BYTES = 4;

const encoder = new TextEncoder();

export function aadFor(condoId: string, rid: Bytes): Bytes {
  return encoder.encode(`sync:v1:${condoId}:${toHex(rid)}`);
}

function frame(json: string, size: (needed: number) => number | null): Bytes {
  const body = encoder.encode(json);
  const total = size(FRAME_BYTES + body.length);
  if (total === null) throw new Error('registro grande demais');
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, FRAME_BYTES);
  return out;
}

/** Só sela o que `openEnvelope` aceitaria abrir: o texto claro enquadrado passa pelo parse estrito do domínio. */
async function encrypt(dataKey: CryptoKey, condoId: string, rid: Bytes, plain: Bytes): Promise<Bytes> {
  if (rid.length !== RID_BYTES) throw new Error('rid precisa de 16 bytes');
  const parsed = parseEnvelopeBytes(plain);
  if (!parsed.ok) throw new Error(`registro inválido para sincronizar: ${parsed.reason}`);
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadFor(condoId, rid) }, dataKey, plain));
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv, 0);
  out.set(ct, IV_BYTES);
  return out;
}

export interface LiveEnvelope {
  kind: EnvelopeKind;
  id: string;
  deviceId: string;
  body: unknown;
}

/** Cifra um registro vivo. Lança se o registro não passar na validação do domínio. */
export async function sealEnvelope(dataKey: CryptoKey, condoId: string, rid: Bytes, item: LiveEnvelope): Promise<Bytes> {
  const json = JSON.stringify({ v: 1, kind: item.kind, id: item.id, body: item.body, deviceId: item.deviceId });
  return encrypt(dataKey, condoId, rid, frame(json, liveTierFor));
}

/** Cifra um tombstone: sempre 256 B de texto claro e 284 B cifrados. Lança se o id não for UUID v4. */
export async function sealTombstone(
  dataKey: CryptoKey,
  condoId: string,
  rid: Bytes,
  item: { kind: 'pkg' | 'sig' | 'audit'; id: string; deviceId: string },
): Promise<Bytes> {
  const json = JSON.stringify({ v: 1, kind: item.kind, id: item.id, deleted: true, deviceId: item.deviceId });
  return encrypt(dataKey, condoId, rid, frame(json, (n) => (n <= TOMBSTONE_PLAINTEXT ? TOMBSTONE_PLAINTEXT : null)));
}

function sameBytes(a: Bytes, b: Bytes): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Decifra e valida um blob. Tamanho fora das regras, AAD errado (outro condomínio ou rid), blob adulterado,
 * texto claro fora da forma canônica, JSON inválido ou `HMAC(tipo:id) !== rid`: tudo vira `ok:false`
 * (conta como suspeito), nunca lança.
 */
export async function openEnvelope(dataKey: CryptoKey, ridKey: CryptoKey, condoId: string, rid: Bytes, blob: Bytes): Promise<ParseResult> {
  const isTomb = blob.length === TOMBSTONE_BLOB;
  if (rid.length !== RID_BYTES || (!isTomb && (blob.length < MIN_LIVE_BLOB || blob.length > MAX_LIVE_BLOB))) {
    return { ok: false, reason: 'tamanho' };
  }
  if (!isTomb && !isLiveLength(blob.length - OVERHEAD_BYTES)) return { ok: false, reason: 'tamanho' };
  let plain: Bytes;
  try {
    const iv = blob.slice(0, IV_BYTES);
    const data = blob.slice(IV_BYTES);
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aadFor(condoId, rid) }, dataKey, data));
  } catch {
    return { ok: false, reason: 'autenticação' };
  }
  const r = parseEnvelopeBytes(plain);
  if (!r.ok) return r;
  const kind = r.item.kind === 'tombstone' ? r.item.tombstoneOf : r.item.kind;
  if (!sameBytes(await hmacRid(ridKey, kind, r.item.id), rid)) return { ok: false, reason: 'rid' };
  return r;
}
