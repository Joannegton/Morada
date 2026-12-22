const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BYTES = 16;
const DATA_CHARS = 26;
const CHECK_MOD = 1021n; // primo < 1024: detecta qualquer erro de um caractere
export const RECOVERY_CODE_LENGTH = 28;

const toBig = (bytes: Uint8Array): bigint => {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
};

/** Formato: 26 caracteres Crockford (128 bits + 2 bits zero) + 2 de verificação (valor mod 1021), em grupos de 4. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  if (bytes.length !== BYTES) throw new Error('código de recuperação precisa de 16 bytes');
  const n = toBig(bytes);
  const padded = n << 2n;
  let chars = '';
  for (let i = DATA_CHARS - 1; i >= 0; i--) chars += ALPHABET[Number((padded >> BigInt(i * 5)) & 31n)];
  const check = Number(n % CHECK_MOD);
  chars += ALPHABET[check >> 5]! + ALPHABET[check & 31]!;
  return chars.match(/.{1,4}/g)!.join('-');
}

const ALIASES: Record<string, string> = { O: '0', I: '1', L: '1' };

/** Texto digitado -> só caracteres do alfabeto (maiúsculas, O->0, I/L->1), no máximo 28. Para o campo de entrada. */
export function cleanRecoveryInput(text: string): string {
  if (typeof text !== 'string') return '';
  let out = '';
  for (const ch of text.slice(0, 128).toUpperCase()) {
    const c = ALIASES[ch] ?? ch;
    if (ALPHABET.includes(c)) out += c;
    if (out.length === RECOVERY_CODE_LENGTH) break;
  }
  return out;
}

/** Texto para exibir enquanto digita: "ABCD-EFGH-...". */
export const displayRecoveryInput = (text: string): string => (cleanRecoveryInput(text).match(/.{1,4}/g) ?? []).join('-');

/** Lê o código digitado: confere tamanho, caracteres e verificação. Devolve os 16 bytes ou null. */
export function parseRecoveryCode(text: string): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== 'string' || text.length > 64) return null;
  const compact = text.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== RECOVERY_CODE_LENGTH) return null;
  const vals: number[] = [];
  for (const ch of compact) {
    const v = ALPHABET.indexOf(ALIASES[ch] ?? ch);
    if (v < 0) return null;
    vals.push(v);
  }
  let padded = 0n;
  for (let i = 0; i < DATA_CHARS; i++) padded = (padded << 5n) | BigInt(vals[i]!);
  if ((padded & 3n) !== 0n) return null;
  const n = padded >> 2n;
  const check = Number(n % CHECK_MOD);
  if (vals[26] !== check >> 5 || vals[27] !== (check & 31)) return null;
  const out = new Uint8Array(BYTES);
  let m = n;
  for (let i = BYTES - 1; i >= 0; i--) {
    out[i] = Number(m & 255n);
    m >>= 8n;
  }
  return out;
}

/** Tudo o que a folha impressa leva: o código e as instruções, nada mais (nem nome, apartamento ou PIN). */
export function recoveryPrintSheet(code: string): { title: string; code: string; lines: string[] } {
  return {
    title: 'Código de recuperação',
    code,
    lines: [
      'Guarde lacrado com o síndico. Quem tem este código acessa todos os dados.',
      'Para usar: no app da portaria, toque em Entrar com o código de recuperação e digite o código.',
      'Cada código vale uma vez. Depois de usado, o app gera um novo.',
    ],
  };
}
