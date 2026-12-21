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
 * Decodifica base64 para bytes. Regras: um alfabeto só por valor (padrão `+/` ou URL-safe `-_`, nunca misturados);
 * padding exato (`=` até fechar múltiplo de 4) ou nenhum; forma canônica (sem bits sobrando), para que cada
 * valor tenha uma única representação. Tamanhos opcionais em bytes e teto de caracteres (padrão 4096).
 */
export function decodeB64(value: unknown, len?: { exact?: number; min?: number; max?: number; maxChars?: number }): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > (len?.maxChars ?? 4096)) return null;
  const m = /^([A-Za-z0-9+/_-]+)(={0,2})$/.exec(value);
  if (!m) return null;
  const body = m[1] ?? '';
  const pad = m[2] ?? '';
  if (/[+/]/.test(body) && /[-_]/.test(body)) return null;
  if (body.length % 4 === 1) return null;
  if (pad.length > 0 && (body.length + pad.length) % 4 !== 0) return null;
  const norm = body.replace(/\+/g, '-').replace(/\//g, '_');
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

/** Violação de unicidade do Postgres (23505). */
export function isDupe(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '23505';
}
