import { UserError } from '../errors';
/**
 * Criptografia local (Web Crypto API, nada de biblioteca de terceiros).
 *
 * - O PIN vira uma chave AES-GCM 256 via PBKDF2-SHA256 (600 mil iterações, recomendação OWASP).
 * - A chave é "não extraível": nem o próprio app consegue ler os bytes dela.
 * - Cada registro é cifrado com IV aleatório e o ID do registro entra como AAD,
 *   então trocar o conteúdo de um registro por outro é detectado na decifragem.
 * - O PIN nunca é gravado. Para saber se o PIN está certo, deciframos um "verificador".
 */

export type Bytes = Uint8Array<ArrayBuffer>;

export const KDF_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const VERIFIER_TEXT = 'portaria-encomendas:verificador:v1';
const VERIFIER_AAD = 'vault-verifier';

export interface EncryptedBlob {
  iv: Bytes;
  data: ArrayBuffer;
}

export interface VaultHeader {
  version: 1;
  salt: Bytes;
  iterations: number;
  verifier: EncryptedBlob;
}

export class WrongPinError extends UserError {
  constructor() {
    super('PIN incorreto');
    this.name = 'WrongPinError';
  }
}

export const PIN_MIN_LENGTH = 6;

/** Regra do PIN: 6 a 12 dígitos e não pode ser sequência óbvia nem número repetido. */
export function validateNewPin(pin: string): string | null {
  if (!/^\d+$/.test(pin)) return 'Use somente números.';
  if (pin.length < PIN_MIN_LENGTH) return `O PIN precisa ter pelo menos ${PIN_MIN_LENGTH} dígitos.`;
  if (pin.length > 12) return 'O PIN pode ter no máximo 12 dígitos.';
  if (/^(\d)\1+$/.test(pin)) return 'Não use o mesmo número repetido.';
  const asc = '01234567890123456789';
  const desc = '98765432109876543210';
  if (asc.includes(pin) || desc.includes(pin)) return 'Não use sequências como 123456.';
  return null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function aadOf(context: string): Bytes {
  return encoder.encode(context);
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

export async function deriveKey(pin: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pin.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Todo texto cifrado sai com IV novo e aleatório. A Session depende disso: com a mesma chave,
 * "IV igual => mesmo texto cifrado", e por isso reaproveita a decifragem em cache (tests/receive-cache.test.ts).
 */
export async function encryptBytes(key: CryptoKey, plain: Bytes, context: string): Promise<EncryptedBlob> {
  const iv = randomBytes(IV_BYTES);
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadOf(context) },
    key,
    plain,
  );
  return { iv, data };
}

export async function decryptBytes(key: CryptoKey, blob: EncryptedBlob, context: string): Promise<Bytes> {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: blob.iv, additionalData: aadOf(context) },
    key,
    blob.data,
  );
  return new Uint8Array(plain);
}

export async function encryptJson(key: CryptoKey, value: unknown, context: string): Promise<EncryptedBlob> {
  return encryptBytes(key, encoder.encode(JSON.stringify(value)), context);
}

export async function decryptJson<T>(key: CryptoKey, blob: EncryptedBlob, context: string): Promise<T> {
  const bytes = await decryptBytes(key, blob, context);
  return JSON.parse(decoder.decode(bytes)) as T;
}

export async function createVault(pin: string): Promise<{ header: VaultHeader; key: CryptoKey }> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(pin, salt, KDF_ITERATIONS);
  const verifier = await encryptBytes(key, encoder.encode(VERIFIER_TEXT), VERIFIER_AAD);
  return { header: { version: 1, salt, iterations: KDF_ITERATIONS, verifier }, key };
}

/** Abre o cofre. Lança WrongPinError se o PIN não decifrar o verificador. */
export async function openVault(pin: string, header: VaultHeader): Promise<CryptoKey> {
  const key = await deriveKey(pin, header.salt, header.iterations);
  try {
    const plain = await decryptBytes(key, header.verifier, VERIFIER_AAD);
    if (decoder.decode(plain) !== VERIFIER_TEXT) throw new WrongPinError();
  } catch {
    throw new WrongPinError();
  }
  return key;
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Cabeçalhos iguais (salt e verificador, byte a byte). Síncrono: serve para conferir dentro de uma transação. */
export function sameVaultHeader(a: VaultHeader, b: VaultHeader): boolean {
  return (
    sameBytes(a.salt, b.salt) &&
    sameBytes(a.verifier.iv, b.verifier.iv) &&
    sameBytes(new Uint8Array(a.verifier.data), new Uint8Array(b.verifier.data))
  );
}

/** Diz se a chave decifra o verificador do cabeçalho (a chave ainda pertence a este cofre). Nunca lança. */
export async function keyOpensHeader(key: CryptoKey, header: VaultHeader): Promise<boolean> {
  try {
    const plain = await decryptBytes(key, header.verifier, VERIFIER_AAD);
    return decoder.decode(plain) === VERIFIER_TEXT;
  } catch {
    return false;
  }
}
