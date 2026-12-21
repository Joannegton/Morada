import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

/** Comparação em tempo constante (tamanhos diferentes => falso, sem lançar). */
export function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * Decodifica base64 ou base64url (com ou sem padding) para exatamente `len` bytes.
 * Exige forma canônica (sem bits sobrando), para que cada valor tenha uma única representação.
 */
export function decodeB64(value: unknown, len?: { exact?: number; min?: number; max?: number }): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const norm = value.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const bytes = Buffer.from(norm, 'base64url');
  if (bytes.toString('base64url') !== norm) return null;
  if (len?.exact !== undefined && bytes.length !== len.exact) return null;
  if (len?.min !== undefined && bytes.length < len.min) return null;
  if (len?.max !== undefined && bytes.length > len.max) return null;
  return bytes;
}

/** Bytes vindos do banco (Buffer no `pg`, Uint8Array no PGlite). */
export function toBuffer(v: unknown): Buffer {
  return Buffer.from(v as Uint8Array);
}

// Código de cadastro: 20 caracteres de um alfabeto sem ambiguidade (5 bits cada = 100 bits).
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 20;

export function generateCliCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let raw = '';
  for (const b of bytes) raw += CODE_ALPHABET[b & 31];
  return raw.match(/.{4}/g)!.join('-');
}

/** Normaliza o que o operador digitou: caixa alta, sem hífen nem espaço. */
export function normalizeCliCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]+/g, '');
}

export function hashCliCode(input: string): Buffer {
  return sha256(normalizeCliCode(input));
}
