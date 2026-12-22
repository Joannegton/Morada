/** Só a redução dos bytes do HMAC (feito no ID-029) para o código de 6 dígitos. */
export function confirmationCode(mac: Uint8Array): string {
  if (mac.length !== 32) throw new Error('mac precisa de 32 bytes');
  const n = new DataView(mac.buffer, mac.byteOffset, mac.byteLength).getUint32(0, false);
  return String(n % 1_000_000).padStart(6, '0');
}

/** "482913" -> "482 913". */
export const formatConfirmationCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

/** Digitado pelo porteiro: aceita espaços; devolve os 6 dígitos ou null. */
export function normalizeConfirmationInput(text: string): string | null {
  if (typeof text !== 'string' || text.length > 16) return null;
  const t = text.replace(/[\s-]/g, '');
  return /^[0-9]{6}$/.test(t) ? t : null;
}

export function confirmationMatches(mac: Uint8Array, typed: string): boolean {
  const t = normalizeConfirmationInput(typed);
  if (t === null) return false;
  const e = confirmationCode(mac);
  let diff = 0;
  for (let i = 0; i < 6; i++) diff |= e.charCodeAt(i) ^ t.charCodeAt(i);
  return diff === 0;
}
