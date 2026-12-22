import { confirmationCode } from '../domain/pairing-confirm';
import { ridInput, type EnvelopeKind } from '../domain/sync-envelope';
import { hkdf, type Bytes } from './vault';

/**
 * Derivações da sincronização (docs/arquitetura-sync.md, seções 3.1, 3.5 e 4.3).
 * Todas as chaves saem não extraíveis e só com os usos necessários.
 * Esta camada só calcula HMAC/HKDF/SHA-256; a redução do HMAC em 6 dígitos é do domínio (pairing-confirm.ts).
 */

export const RID_BYTES = 16;
export const SHA256_BYTES = 32;
export const UUID_BYTES = 16;

const INFO_PAIR_WRAP = 'pe:pair-wrap:v1';
const INFO_PAIR_AUTH = 'pe:pair-auth:v1';
const INFO_PAIR_CONFIRM = 'pe:pair-confirm:v1';
const INFO_RECOVERY_WRAP = 'pe:recovery-wrap:v1';
const INFO_RECOVERY_AUTH = 'pe:recovery-auth:v1';

const encoder = new TextEncoder();

/** Cada fluxo só precisa de um sentido: quem cria o blob cifra, quem recebe decifra. */
export type WrapUsage = 'encrypt' | 'decrypt';

/** Contexto AAD do blob de pareamento. */
export const pairingAad = (pairingId: string): string => `pair:v1:${pairingId}`;
/** Contexto AAD do blob de recuperação. */
export const recoveryAad = (condoId: string): string => `recovery:v1:${condoId}`;

/*
 * Chaves de uso (dados "pe:data:v1", ids "pe:rid:v1" e keyId "pe:keyid:v1") saem de `deriveUseKeys` (vault.ts),
 * a mesma derivação do cofre v2. Não há alias aqui: um nome só.
 */

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function fromHex(hex: string): Bytes | null {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** UUID (com hífens) em 16 bytes. Lança se não for UUID. */
export function uuidBytes(uuid: string): Bytes {
  const bytes = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(uuid)
    ? fromHex(uuid.replace(/-/g, '').toLowerCase())
    : null;
  if (bytes === null) throw new Error('uuid inválido');
  return bytes;
}

export async function sha256(data: Bytes | string): Promise<Bytes> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function secretToHkdfKey(secret: Bytes, length: number): Promise<CryptoKey> {
  if (secret.length !== length) throw new Error(`segredo precisa de ${length} bytes`);
  return crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

const wrapKeyOf = (hk: CryptoKey, info: string, usage: WrapUsage) =>
  crypto.subtle.deriveKey(hkdf(info), hk, { name: 'AES-GCM', length: 256 }, false, [usage]);
const authOf = async (hk: CryptoKey, info: string): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.deriveBits(hkdf(info), hk, 256));

/**
 * Pareamento: S (32 bytes do QR) -> Kp (embrulho do blob, só `wrapUsage`), auth (vira authHash) e Kc (só assina, para o código).
 * Quem chama deve zerar S (`secret.fill(0)`) assim que a derivação terminar.
 */
export async function derivePairingKeys(
  secret: Bytes,
  wrapUsage: WrapUsage,
): Promise<{ wrap: CryptoKey; auth: Bytes; confirm: CryptoKey }> {
  const hk = await secretToHkdfKey(secret, 32);
  const confirm = await crypto.subtle.deriveKey(hkdf(INFO_PAIR_CONFIRM), hk, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  return { wrap: await wrapKeyOf(hk, INFO_PAIR_WRAP, wrapUsage), auth: await authOf(hk, INFO_PAIR_AUTH), confirm };
}

/**
 * Código de recuperação: R (16 bytes) -> Kr (embrulho, só `wrapUsage`) e auth.
 * Quem chama deve zerar R (`secret.fill(0)`) assim que a derivação terminar.
 */
export async function deriveRecoveryKeys(secret: Bytes, wrapUsage: WrapUsage): Promise<{ wrap: CryptoKey; auth: Bytes }> {
  const hk = await secretToHkdfKey(secret, 16);
  return { wrap: await wrapKeyOf(hk, INFO_RECOVERY_WRAP, wrapUsage), auth: await authOf(hk, INFO_RECOVERY_AUTH) };
}

/** rid = primeiros 16 bytes de HMAC-SHA256(chave de ids, "tipo:id"). */
export async function hmacRid(ridKey: CryptoKey, kind: EnvelopeKind, id: string): Promise<Bytes> {
  const mac = await crypto.subtle.sign('HMAC', ridKey, encoder.encode(ridInput(kind, id)));
  return new Uint8Array(mac).slice(0, RID_BYTES);
}

/** HMAC-SHA256(Kc, pairingId(16) || tokenHash(32) || deviceId(16)): os 32 bytes que o domínio reduz a 6 dígitos. */
export async function confirmationMac(confirmKey: CryptoKey, pairingId: string, tokenHash: Bytes, deviceId: string): Promise<Bytes> {
  if (tokenHash.length !== SHA256_BYTES) throw new Error('tokenHash precisa de 32 bytes');
  const msg = new Uint8Array(UUID_BYTES + SHA256_BYTES + UUID_BYTES);
  msg.set(uuidBytes(pairingId), 0);
  msg.set(tokenHash, UUID_BYTES);
  msg.set(uuidBytes(deviceId), UUID_BYTES + SHA256_BYTES);
  return new Uint8Array(await crypto.subtle.sign('HMAC', confirmKey, msg));
}

/** Código de 6 dígitos ("482913"). A redução é do domínio. */
export async function confirmationCodeFor(confirmKey: CryptoKey, pairingId: string, tokenHash: Bytes, deviceId: string): Promise<string> {
  return confirmationCode(await confirmationMac(confirmKey, pairingId, tokenHash, deviceId));
}
