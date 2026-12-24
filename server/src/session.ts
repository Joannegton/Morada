import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import { sha256 } from './util.ts';

export const COOKIE_NAME = '__Host-sid';
/** Limite absoluto da sessão da equipe: um turno (S14). `auth_ok` recusa mais que isso para quem não é morador. */
export const SESSION_MAX_MS = 12 * 60 * 60 * 1000;
/** Limite absoluto da sessão do morador: 90 dias (o CHECK da tabela é o teto geral). A inatividade é de 30 dias (`auth_touch`). */
export const RESIDENT_SESSION_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/** Duração máxima da sessão do papel. */
export const sessionMaxMs = (role: string): number => (role === 'morador' ? RESIDENT_SESSION_MAX_MS : SESSION_MAX_MS);

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** 32 bytes aleatórios em base64url. Só o sha256 vai para o banco. */
export function newToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: sha256(token) };
}

/** Token do cookie `__Host-sid` (ou null se ausente ou malformado). */
export function readSessionToken(req: http.IncomingMessage): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    return TOKEN_RE.test(value) ? value : null;
  }
  return null;
}

const ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Strict';

/**
 * Cookie de sessão. Da equipe, sem Max-Age (vale até fechar o navegador); do morador, com Max-Age de 90 dias, para o celular
 * continuar entrando depois de fechado (D1). O servidor decide o resto. Sem `Domain`, como exige `__Host-`.
 */
export const sessionCookie = (token: string, role?: string): string =>
  `${COOKIE_NAME}=${token}; ${ATTRS}${role === 'morador' ? `; Max-Age=${RESIDENT_SESSION_MAX_MS / 1000}` : ''}`;
export const clearedCookie = (): string => `${COOKIE_NAME}=; ${ATTRS}; Max-Age=0`;
