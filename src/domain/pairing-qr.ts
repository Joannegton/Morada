import { fromBase64Url, toBase64Url } from './base64url';

const PREFIX = 'pe-pair:1:';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const PAIRING_SECRET_BYTES = 32;
const MAX_QR = 256;

export interface PairingQr {
  pairingId: string;
  secret: Uint8Array<ArrayBuffer>;
}

/** `host[:porta]` da origem https configurada, na forma de URL.host (minúsculo, sem porta padrão). */
function hostOf(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return u.host;
  } catch {
    return null;
  }
}

export function buildPairingQr(origin: string, pairingId: string, secret: Uint8Array): string {
  const host = hostOf(origin);
  if (host === null) throw new Error('origem inválida');
  if (!UUID_V4.test(pairingId) || secret.length !== PAIRING_SECRET_BYTES) throw new Error('pareamento inválido');
  return `${PREFIX}${host}:${pairingId}:${toBase64Url(secret)}`;
}

export type PairingQrCheck = { ok: true; qr: PairingQr } | { ok: false; reason: 'format' | 'host' };

/**
 * Leitura estrita: formato exato e host igual ao da origem configurada. Separa "outro servidor" de "não é um QR de
 * pareamento", para a tela dizer o que houve.
 */
export function checkPairingQr(text: string, configuredOrigin: string): PairingQrCheck {
  if (typeof text !== 'string' || text.length > MAX_QR || !text.startsWith(PREFIX)) return { ok: false, reason: 'format' };
  const expectedHost = hostOf(configuredOrigin);
  if (expectedHost === null) return { ok: false, reason: 'format' };
  const rest = text.slice(PREFIX.length);
  // O host pode ter porta (tem ":"), então os dois últimos campos são lidos do fim.
  const iSecret = rest.lastIndexOf(':');
  if (iSecret < 0) return { ok: false, reason: 'format' };
  const iId = rest.lastIndexOf(':', iSecret - 1);
  if (iId < 0) return { ok: false, reason: 'format' };
  const host = rest.slice(0, iId);
  const pairingId = rest.slice(iId + 1, iSecret);
  const secret = fromBase64Url(rest.slice(iSecret + 1));
  if (!UUID_V4.test(pairingId) || secret === null || secret.length !== PAIRING_SECRET_BYTES) return { ok: false, reason: 'format' };
  if (host !== expectedHost) return { ok: false, reason: 'host' };
  return { ok: true, qr: { pairingId, secret } };
}

/** Leitura estrita: qualquer desvio devolve null. */
export function parsePairingQr(text: string, configuredOrigin: string): PairingQr | null {
  const r = checkPairingQr(text, configuredOrigin);
  return r.ok ? r.qr : null;
}
