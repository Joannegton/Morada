import { UserError } from '../errors';
/**
 * Criptografia local (Web Crypto API, nada de biblioteca de terceiros).
 *
 * Cofre v2 (docs/arquitetura-sync.md, seção 3):
 * - O PIN vira a KEK (AES-GCM 256) via PBKDF2-SHA256 (600 mil iterações, recomendação OWASP).
 * - A KEK embrulha o segredo mestre M (256 bits aleatórios). No desbloqueio, M é desembrulhado
 *   direto para uma chave HKDF NÃO extraível; as chaves de uso (dados, ids) saem dela por HKDF,
 *   também não extraíveis. M em bytes só existe, de forma transitória (e zerado depois), ao criar
 *   o cofre, na troca de PIN e na máquina de "M local novo".
 * - Cada registro é cifrado com IV aleatório e o ID do registro entra como AAD,
 *   então trocar o conteúdo de um registro por outro é detectado na decifragem.
 * - O PIN nunca é gravado. PIN errado = falha ao desembrulhar M.
 *
 * Cofre v1 (legado): a própria chave do PBKDF2 cifrava os registros. Só é aberto para migrar.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

export const KDF_ITERATIONS = 600_000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const VERIFIER_TEXT = 'portaria-encomendas:verificador:v1';
export const VERIFIER_AAD = 'vault-verifier';
const MASTER_AAD_PREFIX = 'vault-master:v2:';
export const MASTER_BYTES = 32;
const KEY_ID_BYTES = 16;
const INFO_DATA = 'pe:data:v1';
const INFO_RID = 'pe:rid:v1';
const INFO_KEY_ID = 'pe:keyid:v1';
const INFO_UNIT_WRAP = 'pe:unit-wrap:v1';

export interface EncryptedBlob {
  iv: Bytes;
  data: ArrayBuffer;
}

/** Cabeçalho legado: a chave do PBKDF2 é a chave dos registros. */
export interface VaultHeaderV1 {
  version: 1;
  salt: Bytes;
  iterations: number;
  verifier: EncryptedBlob;
}

export interface VaultHeaderV2 {
  version: 2;
  salt: Bytes; // 16 bytes
  iterations: number;
  /** AES-GCM(KEK, M), AAD "vault-master:v2". */
  wrapped: EncryptedBlob;
  /** 16 bytes derivados de M por HKDF (público). */
  keyId: Bytes;
  /** AES-GCM(chave de dados, texto fixo), AAD "vault-verifier". */
  verifier: EncryptedBlob;
}

export type VaultHeader = VaultHeaderV1 | VaultHeaderV2;

/** Chaves de uso de uma sessão. Todas não extraíveis. No cofre v1 só existe `data` (a própria KEK). */
export interface VaultKeys {
  data: CryptoKey;
  rid?: CryptoKey;
  keyId?: Bytes;
  /** Kw (área do morador): embrulha o cartão do apto e a chave de assinatura Ks. AES-GCM, não extraível. */
  unit?: CryptoKey;
}

export class WrongPinError extends UserError {
  constructor() {
    super('PIN incorreto');
    this.name = 'WrongPinError';
  }
}

export const PIN_MIN_LENGTH = 6;

export const GUESSABLE_PIN_MESSAGE = 'PIN fácil demais (data ou sequência como 1234). Escolha outro.';

/** Regra do PIN: 6 a 12 dígitos e não pode ser sequência óbvia nem número repetido. */
export function validateNewPin(pin: string): string | null {
  if (!/^\d+$/.test(pin)) return 'Use somente números.';
  if (pin.length < PIN_MIN_LENGTH) return `O PIN precisa ter pelo menos ${PIN_MIN_LENGTH} dígitos.`;
  if (pin.length > 12) return 'O PIN pode ter no máximo 12 dígitos.';
  if (/^(\d)\1+$/.test(pin)) return 'Não use o mesmo número repetido.';
  const asc = '01234567890123456789';
  const desc = '98765432109876543210';
  if (asc.includes(pin) || desc.includes(pin)) return 'Não use sequências como 123456.';
  if (isGuessablePin(pin)) return GUESSABLE_PIN_MESSAGE;
  return null;
}

function isRealDate(day: number, month: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // fevereiro: 29 (ano não conhecido)
  return day <= days[month - 1]!;
}

const isModernYear = (year: number) => year >= 1900 && year <= 2100;

/** Sequências de teclado comuns do teclado numérico (6 ou mais dígitos); vale se o PIN as contém. */
const KEYPAD_PATTERNS = [
  '147258', '258369', '147369', '159753', '357159', '753951', '369258', '852456', '741852', '963852',
  '741963', '963741', '789456', '123654', '321654', '456123', '654123', '789123', '987123', '951753',
];

/**
 * R4: PIN óbvio. Recusa (só para PIN NOVO):
 * - data DDMMAA (6 dígitos), DDMMAAAA ou AAAAMMDD (8) com dia e mês válidos e ano de 1900 a 2100 (310299 e 320199 passam);
 * - palíndromo (123321);
 * - pares repetidos (112233, 886644): cada dígito duplicado, 2 ou mais pares. É um caso à parte dos blocos, porque o
 *   bloco "11" repetido só cobre 111111;
 * - bloco de 2 a n/2 dígitos que se repete inteiro (121212, 123123, 12341234);
 * - sequência de passo constante 2, 3, 4, 6, 7 ou 8 mod 10 (135791, 147036); passos 1 e 9 já saem na regra de sequências;
 * - lista curta de sequências de teclado (147258, 159753...).
 */
export function isGuessablePin(pin: string): boolean {
  const n = pin.length;
  if (n === 6 || n === 8) {
    const day = Number(pin.slice(0, 2));
    const month = Number(pin.slice(2, 4));
    if (isRealDate(day, month) && (n === 6 || isModernYear(Number(pin.slice(4))))) return true;
  }
  if (n === 8 && isModernYear(Number(pin.slice(0, 4))) && isRealDate(Number(pin.slice(6)), Number(pin.slice(4, 6)))) return true;
  if (pin === [...pin].reverse().join('')) return true;
  if (n >= 4 && n % 2 === 0 && /^(?:(\d)\1)+$/.test(pin)) return true;
  for (let size = 2; size <= n / 2; size++) {
    if (n % size === 0 && pin.slice(0, size).repeat(n / size) === pin) return true;
  }
  const steps = new Set<number>();
  for (let i = 1; i < n; i++) steps.add((Number(pin[i]) - Number(pin[i - 1]) + 10) % 10);
  if (steps.size === 1 && [2, 3, 4, 6, 7, 8].some((st) => steps.has(st))) return true;
  return KEYPAD_PATTERNS.some((k) => pin.includes(k));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function aadOf(context: string): Bytes {
  return encoder.encode(context);
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

async function pbkdf2Material(pin: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(pin.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
}

/** Chave v1 (legado): serve para abrir o cofre antigo e, na migração, de KEK. */
export async function deriveKey(pin: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    await pbkdf2Material(pin),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** KEK do cofre v2 (não extraível), só com os usos necessários em cada fluxo. */
export async function deriveKek(pin: string, salt: Bytes, iterations: number, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    await pbkdf2Material(pin),
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

/** AAD do embrulho de M: amarra o papel (v2) e o salt, para não trocar o embrulho de um cabeçalho por outro. */
function masterAad(salt: Bytes): string {
  return MASTER_AAD_PREFIX + Array.from(salt, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hkdf(info: string) {
  return { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(info) };
}

/** Chaves de uso derivadas da chave HKDF de M (nenhuma extraível). */
export async function deriveUseKeys(master: CryptoKey): Promise<Required<VaultKeys>> {
  const data = await crypto.subtle.deriveKey(hkdf(INFO_DATA), master, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const rid = await crypto.subtle.deriveKey(hkdf(INFO_RID), master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, [
    'sign',
  ]);
  const keyId = new Uint8Array(await crypto.subtle.deriveBits(hkdf(INFO_KEY_ID), master, KEY_ID_BYTES * 8));
  const unit = await crypto.subtle.deriveKey(hkdf(INFO_UNIT_WRAP), master, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  return { data, rid, keyId, unit };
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

/** Cofre v1 legado. Só os testes (fixture de banco antigo) criam um; o app novo cria o v2. */
export async function createVaultV1(pin: string): Promise<{ header: VaultHeaderV1; key: CryptoKey }> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(pin, salt, KDF_ITERATIONS);
  const verifier = await encryptBytes(key, encoder.encode(VERIFIER_TEXT), VERIFIER_AAD);
  return { header: { version: 1, salt, iterations: KDF_ITERATIONS, verifier }, key };
}

/**
 * Gera um M novo, embrulha com a KEK dada e devolve o cabeçalho v2 e as chaves de uso.
 * M em bytes só vive aqui dentro e é zerado no fim.
 */
async function sealNewMaster(
  kek: CryptoKey,
  salt: Bytes,
  iterations: number,
): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys> }> {
  const m = randomBytes(MASTER_BYTES);
  try {
    return await sealMaster(m, kek, salt, iterations);
  } finally {
    m.fill(0);
  }
}

/** Embrulha o M dado (não o zera: é de quem chamou) e deriva as chaves de uso. */
async function sealMaster(
  m: Bytes,
  kek: CryptoKey,
  salt: Bytes,
  iterations: number,
): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys> }> {
  const wrapped = await encryptBytes(kek, m, masterAad(salt));
  const master = await crypto.subtle.importKey('raw', m, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const keys = await deriveUseKeys(master);
  const verifier = await encryptBytes(keys.data, encoder.encode(VERIFIER_TEXT), VERIFIER_AAD);
  return { header: { version: 2, salt, iterations, wrapped, keyId: keys.keyId, verifier }, keys };
}

/**
 * Cofre v2 que adota o M de um condomínio (aparelho novo pareado, ID-037): PIN novo, salt novo, M dado.
 * Quem chama zera `m` depois.
 */
export async function createVaultFromMaster(pin: string, m: Bytes): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys> }> {
  if (m.length !== MASTER_BYTES) throw new Error('M precisa de 32 bytes');
  const salt = randomBytes(SALT_BYTES);
  return sealMaster(m, await deriveKek(pin, salt, KDF_ITERATIONS, ['encrypt']), salt, KDF_ITERATIONS);
}

/** keyId (16 bytes) que um M produziria, sem criar cofre. Para conferir o M recebido no pareamento. */
export async function keyIdOfMaster(m: Bytes): Promise<Bytes> {
  const master = await crypto.subtle.importKey('raw', m, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(hkdf(INFO_KEY_ID), master, KEY_ID_BYTES * 8));
}

/**
 * M em bytes para o pareamento, do lado que autoriza (A). Confere o PIN ao desembrulhar (WrongPinError se errado).
 * Quem chama zera o resultado assim que cifrar o blob.
 */
export async function unwrapMasterBytes(header: VaultHeaderV2, pin: string): Promise<Bytes> {
  const kek = await deriveKek(pin, header.salt, header.iterations, ['decrypt']);
  try {
    return await decryptBytes(kek, header.wrapped, masterAad(header.salt));
  } catch {
    throw new WrongPinError();
  }
}

/** Cofre novo (v2) com M aleatório. Também é a base do "M local novo": salt novo e M novo. */
export async function createVault(pin: string): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys> }> {
  const salt = randomBytes(SALT_BYTES);
  return sealNewMaster(await deriveKek(pin, salt, KDF_ITERATIONS, ['encrypt']), salt, KDF_ITERATIONS);
}

/**
 * Migração v1 -> v2: a chave v1 (igual à KEK do PIN, mesmo salt) embrulha um M novo.
 * Quem chama recifra os registros com `keys.data` e grava o cabeçalho na mesma transação.
 */
export async function migrateFromV1(
  v1Key: CryptoKey,
  header: VaultHeaderV1,
): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys> }> {
  if (!(await keyOpensHeader(v1Key, header))) throw new WrongPinError();
  return sealNewMaster(v1Key, header.salt, header.iterations);
}

/** Desembrulha M com a KEK e confere keyId e verificador. Lança WrongPinError se algo não bater. */
async function unwrapV2(kek: CryptoKey, header: VaultHeaderV2): Promise<Required<VaultKeys>> {
  let master: CryptoKey;
  try {
    master = await crypto.subtle.unwrapKey(
      'raw',
      header.wrapped.data,
      kek,
      { name: 'AES-GCM', iv: header.wrapped.iv, additionalData: aadOf(masterAad(header.salt)) },
      'HKDF',
      false,
      ['deriveKey', 'deriveBits'],
    );
  } catch {
    throw new WrongPinError();
  }
  const keys = await deriveUseKeys(master);
  if (!sameBytes(keys.keyId, header.keyId) || !(await keyOpensHeader(keys.data, header))) throw new WrongPinError();
  return keys;
}

/** Abre o cofre (v1 ou v2). Lança WrongPinError se o PIN estiver errado. */
export async function openVault(pin: string, header: VaultHeader): Promise<VaultKeys> {
  if (header.version === 1) {
    const key = await deriveKey(pin, header.salt, header.iterations);
    if (!(await keyOpensHeader(key, header))) throw new WrongPinError();
    return { data: key };
  }
  return unwrapV2(await deriveKek(pin, header.salt, header.iterations, ['unwrapKey']), header);
}

/**
 * Rotação da chave do condomínio (ID-040, fase 1): embrulha o M dado (o M′) com a KEK do PIN, salt novo, e sela `extra`
 * com a MESMA KEK (uma derivação só). `m` não é zerado aqui: é de quem chamou.
 */
export async function sealMasterWithPin(
  pin: string,
  m: Bytes,
  extra: unknown,
  extraAad: string,
): Promise<{ header: VaultHeaderV2; keys: Required<VaultKeys>; sealed: EncryptedBlob }> {
  if (m.length !== MASTER_BYTES) throw new Error('M precisa de 32 bytes');
  const salt = randomBytes(SALT_BYTES);
  const kek = await deriveKek(pin, salt, KDF_ITERATIONS, ['encrypt']);
  const { header, keys } = await sealMaster(m, kek, salt, KDF_ITERATIONS);
  return { header, keys, sealed: await encryptJson(kek, extra, extraAad) };
}

/** Inverso de `sealMasterWithPin`: abre o cofre v2 e o texto selado com uma só derivação de PBKDF2. WrongPinError se errado. */
export async function openVaultWithExtra(
  pin: string,
  header: VaultHeaderV2,
  sealed: EncryptedBlob,
  extraAad: string,
): Promise<{ keys: Required<VaultKeys>; extra: unknown }> {
  const kek = await deriveKek(pin, header.salt, header.iterations, ['unwrapKey', 'decrypt']);
  const keys = await unwrapV2(kek, header);
  try {
    return { keys, extra: await decryptJson<unknown>(kek, sealed, extraAad) };
  } catch {
    throw new WrongPinError();
  }
}

/**
 * Troca de PIN: decifra M com a KEK do PIN atual e embrulha com a KEK do PIN novo (salt novo).
 * keyId e verificador não mudam; nenhum registro é recifrado. M em bytes só aqui, zerado no fim.
 */
export async function rewrapMaster(header: VaultHeaderV2, currentPin: string, newPin: string): Promise<VaultHeaderV2> {
  const oldKek = await deriveKek(currentPin, header.salt, header.iterations, ['decrypt']);
  let m: Bytes;
  try {
    m = await decryptBytes(oldKek, header.wrapped, masterAad(header.salt));
  } catch {
    throw new WrongPinError();
  }
  try {
    const salt = randomBytes(SALT_BYTES);
    const newKek = await deriveKek(newPin, salt, KDF_ITERATIONS, ['encrypt']);
    const wrapped = await encryptBytes(newKek, m, masterAad(salt));
    return { ...header, salt, iterations: KDF_ITERATIONS, wrapped };
  } finally {
    m.fill(0);
  }
}

export function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Cabeçalhos iguais, todos os campos byte a byte. Síncrono: serve para conferir dentro de uma transação. */
export function sameVaultHeader(a: VaultHeader, b: VaultHeader): boolean {
  if (a.version !== b.version || a.iterations !== b.iterations) return false;
  const blob = (x: EncryptedBlob, y: EncryptedBlob) =>
    sameBytes(x.iv, y.iv) && sameBytes(new Uint8Array(x.data), new Uint8Array(y.data));
  if (!sameBytes(a.salt, b.salt) || !blob(a.verifier, b.verifier)) return false;
  if (a.version === 2 && b.version === 2) return blob(a.wrapped, b.wrapped) && sameBytes(a.keyId, b.keyId);
  return true;
}

/** Diz se a chave de dados decifra o verificador do cabeçalho (a chave ainda pertence a este cofre). Nunca lança. */
export async function keyOpensHeader(key: CryptoKey, header: { verifier: EncryptedBlob }): Promise<boolean> {
  try {
    const plain = await decryptBytes(key, header.verifier, VERIFIER_AAD);
    return decoder.decode(plain) === VERIFIER_TEXT;
  } catch {
    return false;
  }
}
