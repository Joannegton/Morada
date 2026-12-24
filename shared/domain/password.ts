/**
 * Regra da senha (ID-058s). Puro: sem DOM, sem IndexedDB.
 *
 * Tudo roda sobre a forma NFKC, a mesma que o PBKDF2 recebe (`pbkdf2Material` em crypto/vault.ts): o que o app valida é
 * exatamente o que deriva a chave. Tamanho em code points pós-NFKC.
 */
import { isGuessablePin } from './guessable-pin.ts';

export const PASSWORD_MIN_LENGTH = 8;
export const ADMIN_PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 64;

/**
 * Composição obrigatória da senha NOVA (decisão do usuário, 2026-12-23): ao menos um número, uma letra maiúscula e um
 * caractere especial (nem letra, nem número, nem espaço). Roda sobre a forma NFKC. Dígito é só ASCII (os demais são recusados).
 */
const HAS_DIGIT = /[0-9]/;
const HAS_UPPER = /\p{Lu}/u;
const HAS_SPECIAL = /[^\p{L}\p{N}\s]/u;

export const GUESSABLE_PASSWORD_MESSAGE = 'Senha fácil de adivinhar. Evite datas, sequências e nomes comuns.';
export const INVALID_CHARACTER_MESSAGE = 'A senha tem um caractere que não pode ser usado. Troque por letras, números ou símbolos.';

/**
 * Limite de versão do Unicode: \p{Cn} (não atribuído) e a normalização NFKC dependem da versão do Unicode do motor JS do
 * aparelho. Um caractere recente pode ser aceito num aparelho e recusado em outro; a derivação da chave usa o mesmo NFKC
 * de cada motor, então só vale para senhas com caracteres muito novos (documentado em docs/historico/cofre-fechaduras.md).
 */

export interface PasswordOptions {
  admin: boolean;
  /** Usuário já normalizado (ou não: é normalizado aqui). Usado só para recusar senha que o contém. */
  username?: string;
}

/** Forma que o PBKDF2 recebe. */
export const nfkc = (s: string): string => s.normalize('NFKC');

/** Mesma senha depois do NFKC (comparações nova≠atual etc.). */
export const samePassword = (a: string, b: string): boolean => nfkc(a) === nfkc(b);

/** Regra visível nas telas (texto único). */
export const passwordRuleText = (admin: boolean): string =>
  `${admin ? ADMIN_PASSWORD_MIN_LENGTH : PASSWORD_MIN_LENGTH} caracteres ou mais, com número, letra maiúscula e caractere especial.`;

/** Partes da composição que faltam (ordem fixa). */
function compositionMissing(s: string): string[] {
  const out: string[] = [];
  if (!HAS_DIGIT.test(s)) out.push('número');
  if (!HAS_UPPER.test(s)) out.push('letra maiúscula');
  if (!HAS_SPECIAL.test(s)) out.push('caractere especial');
  return out;
}

/** O que ainda falta, ao vivo, para a senha digitada ("Falta: 3 caracteres, número."), ou '' se nada. */
export function passwordShortfall(pw: string, admin: boolean): string {
  if (!pw) return '';
  const s = nfkc(pw);
  const parts: string[] = [];
  const missing = (admin ? ADMIN_PASSWORD_MIN_LENGTH : PASSWORD_MIN_LENGTH) - codePoints(s).length;
  if (missing > 0) parts.push(missing === 1 ? '1 caractere' : `${missing} caracteres`);
  parts.push(...compositionMissing(s));
  return parts.length ? `Falta: ${parts.join(', ')}.` : '';
}

/** Sem caixa e sem acento, para comparar com a lista e com o usuário. */
function fold(s: string): string {
  return nfkc(s).normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();
}

const codePoints = (s: string): string[] => Array.from(s);

/** Tamanho da senha: code points depois do NFKC (o que o PBKDF2 recebe). Único contador do app (limites, dicas de sync). */
export const passwordLength = (pw: string): number => codePoints(nfkc(pw)).length;

/**
 * Formato mínimo de uma senha que JÁ abriu um cofre (restauração de backup em aparelho vazio, migração): só confere a
 * estrutura, sem regra de senha fácil. Sem surrogate solto; sem controle, formatação ou uso privado depois do NFKC; 1 a 64 code points.
 */
export function existingPasswordFormatOk(pw: string): boolean {
  if (/\p{Cs}/u.test(pw)) return false;
  const s = nfkc(pw);
  if (/[\p{Cc}\p{Cf}\p{Co}]/u.test(s)) return false;
  const n = codePoints(s).length;
  return n >= 1 && n <= PASSWORD_MAX_LENGTH;
}

const COMMON_PASSWORDS = new Set([
  // pt-BR, contexto de condomínio
  'portaria', 'condominio', 'condominios', 'predio', 'edificio', 'residencial', 'moradores', 'morador', 'sindico', 'subsindico',
  'porteiro', 'porteira', 'zelador', 'encomenda', 'encomendas', 'entrega', 'entregas', 'correio', 'correios', 'apartamento',
  'garagem', 'interfone', 'recepcao', 'seguranca', 'administracao', 'administrador', 'portao', 'bloco',
  // pt-BR geral
  'senha', 'senhas', 'minhasenha', 'mudar', 'mudarsenha', 'trocar', 'brasil', 'brasileiro', 'saopaulo', 'riodejaneiro',
  'flamengo', 'corinthians', 'palmeiras', 'santos', 'vasco', 'gremio', 'cruzeiro', 'botafogo', 'fluminense', 'internacional',
  'atletico', 'futebol', 'amor', 'amorzinho', 'meuamor', 'teamo', 'euteamo', 'deus', 'deusefiel', 'deusmeguarde', 'jesus',
  'familia', 'felicidade', 'princesa', 'gatinha', 'gatinho', 'cachorro', 'bemvindo', 'bemvinda', 'ola', 'oi', 'abc', 'teste',
  'testando', 'usuario', 'padrao', 'segredo', 'liberado', 'acesso', 'entrar', 'bomdia', 'boatarde', 'boanoite', 'livre',
  'cadeado', 'chave', 'chaves', 'casa', 'lar', 'meular', 'mudei', 'novasenha', 'senhanova', 'senhaforte', 'senhasegura',
  // en
  'password', 'passw0rd', 'pass', 'passwd', 'admin', 'administrator', 'adminadmin', 'root', 'toor', 'user', 'guest', 'login',
  'welcome', 'letmein', 'master', 'monkey', 'dragon', 'shadow', 'sunshine', 'princess', 'football', 'baseball', 'iloveyou',
  'trustno1', 'superman', 'batman', 'hello', 'secret', 'changeme', 'default', 'test', 'mypassword', 'passpass', 'starwars',
  'whatever',
  // teclado curto (as linhas e colunas inteiras já saem em isKeyboardRun)
  'qwe', 'qweqwe', 'qweasd', 'qweasdzxc', 'asdasd', 'zxczxc', 'qwe123qwe', 'a1b2c3d4',
]);

/** Sufixo comum de senha fraca: 1 a 4 dígitos, com ou sem "!", ou só "!". */
const SUFFIX = /(?:[0-9]{1,4}!?|!+)$/;

const KEYBOARD_STRINGS = (() => {
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890', 'qazwsxedcrfvtgbyhnujmikolp', 'plokmijnuhbygvtfcrdxeszwaq', '1qaz2wsx3edc4rfv5tgb', '1q2w3e4r5t6y7u8i9o0p', 'q1w2e3r4t5y6u7i8o9p0', 'zaq12wsx3edc4rfv', '1qazxsw23edcvfr45tgb'];
  return rows.flatMap((r) => [r, [...r].reverse().join('')]);
})();

function isRepeatedChar(s: string): boolean {
  const cps = codePoints(s);
  return cps.length >= 4 && cps.every((c) => c === cps[0]);
}

/** Todos os caracteres em passo +1 ou -1 (abcdefgh, 87654321, 12345678). */
function isCharSequence(s: string): boolean {
  const cps = codePoints(s).map((c) => c.codePointAt(0)!);
  if (cps.length < 4) return false;
  const step = cps[1]! - cps[0]!;
  if (step !== 1 && step !== -1) return false;
  return cps.every((c, i) => i === 0 || c - cps[i - 1]! === step);
}

function isKeyboardRun(s: string): boolean {
  return s.length >= 4 && KEYBOARD_STRINGS.some((k) => k.includes(s));
}

function isWeakBase(base: string): boolean {
  if (/^[0-9]+$/.test(base)) return false; // só dígitos tem regra própria
  return isRepeatedChar(base) || isCharSequence(base) || isKeyboardRun(base) || COMMON_PASSWORDS.has(base);
}

/** Usuário normalizado (mesma ideia de `parseUsername`, sem validar): só vale para comparar com a senha. */
const foldUsername = (u: string): string => fold(u.trim());

/**
 * R4 (senha): senha fácil de adivinhar. Recusa (sobre NFKC, sem caixa e sem acento):
 * - só dígitos: as regras do PIN (`isGuessablePin`: datas, palíndromo, blocos, passos) mais caractere repetido, sequências
 *   e teclado numérico;
 * - caractere repetido, sequência alfabética/numérica (abcdefgh, 87654321), linha ou coluna de teclado (qwerty, asdfgh,
 *   zxcvbn, 1qaz2wsx), e as senhas da lista embutida, também com sufixo de 1 a 4 dígitos e/ou "!";
 * - contém o usuário ou o usuário ao contrário (só usuário de 4 ou mais caracteres).
 */
export function isGuessablePassword(pw: string, username?: string): boolean {
  const s = fold(pw);
  if (username !== undefined) {
    const u = foldUsername(username);
    if (codePoints(u).length >= 4 && (s.includes(u) || s.includes(codePoints(u).reverse().join('')))) return true;
  }
  if (/^[0-9]+$/.test(s)) {
    if (isRepeatedChar(s) || isCharSequence(s)) return true;
    if (isKeyboardRun(s)) return true;
    return isGuessablePin(s);
  }
  const variants = new Set([s, s.replace(/[\s._-]+/g, '')]);
  for (const v of [...variants]) variants.add(v.replace(SUFFIX, ''));
  for (const v of variants) if (v !== '' && isWeakBase(v)) return true;
  return false;
}

/**
 * Regra da senha nova. Devolve a mensagem (pt-BR) ou null. Comum: 8 a 64; administração: 12 a 64; em ambas, ao menos um
 * número, uma letra maiúscula e um caractere especial. Recusa controle, formatação invisível, uso privado, não atribuído,
 * surrogate solto e espaço nas pontas.
 */
export function validateNewPassword(pw: string, opts: PasswordOptions): string | null {
  if (/\p{Cs}/u.test(pw)) return INVALID_CHARACTER_MESSAGE;
  const s = nfkc(pw);
  // Dígito não ASCII (árabe-índico etc.) fica de fora: as regras de senha fácil só entendem 0-9.
  if (/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]|(?![0-9])\p{Nd}/u.test(s)) return INVALID_CHARACTER_MESSAGE;
  if (s !== s.trim()) return 'A senha não pode começar nem terminar com espaço.';
  const n = codePoints(s).length;
  if (opts.admin) {
    if (n < ADMIN_PASSWORD_MIN_LENGTH) return `Para síndico e subsíndico, use pelo menos ${ADMIN_PASSWORD_MIN_LENGTH} caracteres.`;
  } else if (n < PASSWORD_MIN_LENGTH) {
    return `Use pelo menos ${PASSWORD_MIN_LENGTH} caracteres.`;
  }
  if (n > PASSWORD_MAX_LENGTH) return `Use no máximo ${PASSWORD_MAX_LENGTH} caracteres.`;
  const missing = compositionMissing(s);
  if (missing.length) return `Falta: ${missing.join(', ')}.`;
  if (isGuessablePassword(s, opts.username)) return GUESSABLE_PASSWORD_MESSAGE;
  return null;
}

/** A senha contém o usuário (ou o usuário ao contrário), sem caixa e sem acento. Vale para usuário de 3 ou mais caracteres. */
export function passwordContainsUsername(pw: string, username: string): boolean {
  const u = foldUsername(username);
  if (codePoints(u).length < 3) return false;
  const s = fold(pw);
  return s.includes(u) || s.includes(codePoints(u).reverse().join(''));
}

export interface PasswordChange {
  /** Senha nova digitada. */
  next: string;
  /** Administração (síndico ou subsíndico): mínimo de 12. */
  admin: boolean;
  username: string;
  /** Senha atual em claro, quando o servidor a acabou de conferir (troca com a senha atual). */
  current?: string;
  /** Senha provisória em claro, quando o servidor a conferiu (primeiro acesso). */
  temporary?: string;
}

export const PASSWORD_CONTAINS_USERNAME_MESSAGE = 'A senha não pode conter o seu usuário.';
export const PASSWORD_SAME_AS_CURRENT_MESSAGE = 'A senha nova precisa ser diferente da atual.';
export const PASSWORD_SAME_AS_TEMPORARY_MESSAGE = 'A senha nova precisa ser diferente da provisória.';

/**
 * Regra completa da troca de senha (S7, S14), para o servidor: `validateNewPassword` mais "não contém o usuário", "diferente da
 * atual" e "diferente da provisória". Devolve a mensagem (pt-BR) ou null. Puro: quem chama traz `current`/`temporary` já
 * conferidos contra o hash.
 */
export function validatePasswordChange(c: PasswordChange): string | null {
  const base = validateNewPassword(c.next, { admin: c.admin });
  if (base) return base;
  if (passwordContainsUsername(c.next, c.username)) return PASSWORD_CONTAINS_USERNAME_MESSAGE;
  if (isGuessablePassword(c.next, c.username)) return GUESSABLE_PASSWORD_MESSAGE;
  if (c.current !== undefined && samePassword(c.next, c.current)) return PASSWORD_SAME_AS_CURRENT_MESSAGE;
  if (c.temporary !== undefined && samePassword(c.next, c.temporary)) return PASSWORD_SAME_AS_TEMPORARY_MESSAGE;
  return null;
}
