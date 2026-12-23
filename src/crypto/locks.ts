import { existingPasswordFormatOk, passwordLength, samePassword, validateNewPassword } from '../domain/password';
import { UserError, VaultTamperedError } from '../errors';
import {
  decryptBytes,
  deriveKek,
  deriveUseKeys,
  encryptBytes,
  IV_BYTES,
  KDF_ITERATIONS,
  keyIdOfMaster,
  MASTER_BYTES,
  PIN_MIN_LENGTH,
  randomBytes,
  SALT_BYTES,
  sameBytes,
  VERIFIER_AAD,
  VERIFIER_TEXT,
  WrongPinError,
  type Bytes,
  type EncryptedBlob,
  type VaultKeys,
} from './vault';

/**
 * Cofre com várias fechaduras (ID-056), cabeçalho `version: 4` (o 3 já é o do backup, BackupKeyHeader).
 *
 * Fechadura por pessoa
 * - Par ECDH P-256 próprio. A privada fica embrulhada pela KEK do PIN (PBKDF2-SHA256, 600 mil, salt próprio).
 *   M fica embrulhado para a chave PÚBLICA (ECDH com chave efêmera, HKDF, AES-GCM).
 * - Abrir custa UMA derivação de PBKDF2: KEK -> âncora -> assinatura -> privada -> ECDH -> M (direto para chave HKDF
 *   não extraível).
 * - Adicionar, remover ou trocar o PIN de uma fechadura não muda M, a chave de dados nem os ids: nada é recifrado.
 * - O cabeçalho em claro guarda só número, salt, iterações, chave pública e blobs cifrados. Nada de nome nem papel.
 *
 * Âncora de assinatura (o cabeçalho não pode ser reescrito por quem só tem as chaves públicas)
 * - O cofre tem um par ECDSA P-256 de administração. A PÚBLICA (âncora) fica selada pela KEK de TODA fechadura
 *   (`wrappedAnchor`); a PRIVADA fica embrulhada só nas fechaduras de administração (`wrappedSigning`).
 * - O cabeçalho leva `signature` sobre uma serialização canônica (campos fixos, sem JSON) de tudo o que ele contém.
 *   `openVaultLock` confere a assinatura ANTES de usar M; se não bater, `VaultTamperedError`.
 * - Toda mudança no cabeçalho exige um administrador aberto (`openAdminLock`: M + chave de assinatura) e assina o resultado.
 * - `epoch` (u32, dentro da parte assinada) sobe em TODA operação que muda o cabeçalho (`vaultEpoch` lê). Cabeçalho antigo
 *   reposto faz o app voltar a cifrar com o M antigo, que quem foi removido conhece; o ID-057 detecta pela epoch (sync) e
 *   recusa gravar se os registros não abrirem. A epoch só protege contra a reposição de um cabeçalho honesto antigo:
 *   quem ainda tem uma chave de assinatura antiga pode assinar qualquer epoch até a âncora ser trocada.
 * - Limitações: remover ou retirar o poder de alguém NÃO corta quem já tem o PIN e uma cópia antiga. Para cortar é preciso
 *   trocar M (`rewrapAllLocks` com M novo e dados recifrados) e a âncora (`rotateAdminKey`, que exige PIN NOVO de quem fica:
 *   com o mesmo PIN e salt o ex-administrador repunha a âncora antiga). Qualquer administrador faz tudo em cripto,
 *   inclusive remover outro administrador; a restrição do subsíndico é só de interface nesta etapa.
 * - Depois da rotação, o PIN ANTIGO volta a valer se o ex-administrador repuser a fechadura antiga inteira assinada com a
 *   chave antiga (qualquer epoch). Quem digitar o PIN antigo por hábito abre um cofre com M do atacante. Por isso a tela
 *   avisa "Esqueça o PIN antigo" e o ID-057 recusa gravar quando os registros existentes não abrem com o M aberto.
 * - Administração exige senha de 12 caracteres ou mais (`checkAdminPin`, regra em `domain/password.ts`): quem a tem manda no cofre.
 *   EXCEÇÃO PROVISÓRIA (ID-057): a fechadura nº 0, o PIN compartilhado da portaria que vem da migração, nasce como
 *   administração com a regra da senha comum (8 caracteres ou mais, com número, letra maiúscula e caractere especial); só a migração aceita o PIN numérico de hoje. Hoje todos que sabem o
 *   PIN compartilhado já mandam no cofre, então isso não piora nada. Vale SÓ para o nº 0; `grantAdmin` e `addLock` recusam o
 *   nº 0 (ele é de administração de nascença e, depois de sair, não volta).
 *   INVARIANTE (signHeader e isVaultHeaderV4): enquanto a fechadura 0 for de administração, ela é a ÚNICA fechadura. Assim o
 *   PIN curto nunca coexiste com fechaduras de pessoas. A saída é `promoteFromShared` (ID-058c, `Session.promoteSindico`), numa operação só, assinada
 *   com par de assinatura NOVO: nasce a fechadura de administração do síndico (senha de 12+) e a 0 sai ou fica SEM administração, com PIN
 *   compartilhado novo. Nunca `grantAdmin` + `revokeAdmin(0)` (a âncora velha continuaria valendo).
 * - `changeAdminPin` troca só o PIN da fechadura: a âncora e a chave de assinatura continuam as mesmas. Quem vazou o PIN antigo
 *   e guardou uma cópia da fechadura antiga ainda assina; para cortar é a saída de administrador (`rotateAdminKey`).
 * - `openAdminLock` entrega M em bytes: use SEMPRE `try { ... } finally { closeAdmin(admin) }`.
 * - A assinatura ECDSA é normalizada para s baixo (low-s) e a conferência recusa s alto (sem maleabilidade).
 *
 * AAD (amarra cada blob a este cofre e a esta fechadura)
 *   privada: "vault-lock:v4:priv:<salt>:<número>"   (sem keyId: a troca de M não pode exigir o PIN de ninguém)
 *   M:       "vault-lock:v4:m:<keyId>:<salt>:<número>"
 *   âncora:  "vault-lock:v4:anchor:<salt>:<número>"
 *   assinar: "vault-lock:v4:sign:<salt>:<número>"
 * Aditivo: o cofre v2 (vault.ts) não muda. A migração e a tela ficam para o ID-057.
 */

/** O nº 0 é o PIN compartilhado da portaria que vem da migração (ID-057). */
export const LOCK_NUMBER_MIN = 0;
export const LOCK_NUMBER_MAX = 99;
const MAX_LOCKS = LOCK_NUMBER_MAX - LOCK_NUMBER_MIN + 1;
const M_WRAPPED_BYTES = MASTER_BYTES + 16; // M + tag do AES-GCM
const PUBLIC_KEY_BYTES = 65; // P-256, ponto não comprimido
const ANCHOR_WRAPPED_BYTES = PUBLIC_KEY_BYTES + 16;
const SIGNATURE_BYTES = 64; // ECDSA P-256 (r || s)
const PRIVATE_WRAPPED_MIN = 64; // pkcs8 P-256 (~138 B, varia por navegador) + tag
const PRIVATE_WRAPPED_MAX = 256;
const KEY_ID_BYTES = 16;
const MAX_ITERATIONS = 10_000_000;
const INFO_LOCK_M = 'pe:lock-m:v4';
const SIGN_LABEL = 'pe:vault-header:v4';
const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const;
const SIGN_CURVE = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' } as const;
export const MAX_EPOCH = 0xffffffff;
const MAX_BASE_EPOCH = 1_000_000;
const SHARED_LOCK_NUMBER = 0;
const HEADER_KEYS = ['epoch', 'keyId', 'locks', 'signature', 'verifier', 'version'];
const LOCK_KEYS = ['iterations', 'number', 'publicKey', 'salt', 'wrappedAnchor', 'wrappedM', 'wrappedPrivate'];
const ADMIN_LOCK_KEYS = [...LOCK_KEYS, 'wrappedSigning'].sort();
const M_WRAP_KEYS = ['data', 'ephemeral', 'iv'];
const BLOB_KEYS = ['data', 'iv'];
const FORMAT_ERROR = 'Cofre com formato inválido.';

/** M embrulhado para uma chave pública: chave efêmera (pública) + AES-GCM. */
export interface LockMasterWrap extends EncryptedBlob {
  ephemeral: Bytes; // 65 bytes
}

export interface VaultLock {
  /** Número da pessoa na portaria, 0 a 99. Público. */
  number: number;
  salt: Bytes; // 16 bytes
  iterations: number;
  /** Chave pública ECDH P-256 da fechadura (raw, 65 bytes). */
  publicKey: Bytes;
  /** AES-GCM(KEK do PIN, chave privada ECDH pkcs8). */
  wrappedPrivate: EncryptedBlob;
  /** M embrulhado para `publicKey`. */
  wrappedM: LockMasterWrap;
  /** AES-GCM(KEK do PIN, chave pública de assinatura raw): a âncora, em toda fechadura. */
  wrappedAnchor: EncryptedBlob;
  /** AES-GCM(KEK do PIN, chave privada de assinatura pkcs8): só nas fechaduras de administração. */
  wrappedSigning?: EncryptedBlob;
}

export interface VaultHeaderV4 {
  version: 4;
  /** Contador (u32, assinado) que sobe em toda operação que muda o cabeçalho. Detecta reposição de cabeçalho antigo. */
  epoch: number;
  /** Em ordem estritamente crescente de número, ao menos uma, e ao menos uma de administração. */
  locks: VaultLock[];
  /** 16 bytes derivados de M por HKDF (público); igual ao do v2 para o mesmo M. */
  keyId: Bytes;
  /** AES-GCM(chave de dados, texto fixo), AAD "vault-verifier". */
  verifier: EncryptedBlob;
  /** ECDSA P-256 (raw, 64 bytes) sobre a serialização canônica do resto do cabeçalho. */
  signature: Bytes;
}

/**
 * Administrador aberto. `m` é transitório: quem abriu chama `closeAdmin` assim que terminar.
 * `signingKey` é não extraível (só assina); `anchor` é a pública para conferir assinaturas.
 */
export interface AdminAccess {
  m: Bytes;
  signingKey: CryptoKey;
  anchor: CryptoKey;
  anchorRaw: Bytes;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const aadPrivate = (salt: Bytes, n: number) => `vault-lock:v4:priv:${hex(salt)}:${n}`;
const aadMaster = (keyId: Bytes, salt: Bytes, n: number) => `vault-lock:v4:m:${hex(keyId)}:${hex(salt)}:${n}`;
const aadAnchor = (salt: Bytes, n: number) => `vault-lock:v4:anchor:${hex(salt)}:${n}`;
const aadSigning = (salt: Bytes, n: number) => `vault-lock:v4:sign:${hex(salt)}:${n}`;
const aesParams = (blob: EncryptedBlob, aad: string) => ({ name: 'AES-GCM', iv: blob.iv, additionalData: encoder.encode(aad) });

function isNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= LOCK_NUMBER_MIN && n <= LOCK_NUMBER_MAX;
}

/** Fechadura 0 de administração junto com qualquer outra fechadura: proibido (ver o topo do arquivo). */
function breaksSharedInvariant(locks: ReadonlyArray<{ number: number; wrappedSigning?: unknown }>): boolean {
  return locks.length > 1 && locks.some((l) => l.number === SHARED_LOCK_NUMBER && l.wrappedSigning !== undefined);
}

function checkNumber(n: number): void {
  if (!isNumber(n)) throw new UserError(`O número vai de ${LOCK_NUMBER_MIN} a ${LOCK_NUMBER_MAX}.`);
}

/** Senha comum (R4, `domain/password.ts`): 8+ (10+ se só números). */
function checkPin(pin: string): void {
  const problem = validateNewPassword(pin, { admin: false });
  if (problem) throw new UserError(problem);
}

/**
 * Fechadura de administração: senha de 12 caracteres ou mais (além das regras da senha comum).
 * Exceção provisória, SÓ para o nº 0 (senha compartilhada que vem da migração): vale a regra da senha comum.
 */
function checkAdminPin(pin: string, number: number): void {
  if (number === SHARED_LOCK_NUMBER) {
    checkPin(pin);
    return;
  }
  const problem = validateNewPassword(pin, { admin: true });
  if (problem) throw new UserError(problem);
}

/** Epoch de partida de um cofre novo: inteiro de 0 a 1.000.000 (erro de programação, não de usuário). */
function checkBaseEpoch(base = 0): number {
  if (!Number.isInteger(base) || base < 0 || base > MAX_BASE_EPOCH) throw new Error('epoch inicial inválida');
  return base;
}

/** Número livre para uma fechadura nova (não o 0, que é reservado) e ainda não usado no cabeçalho. */
function checkFreeNumber(header: VaultHeaderV4, number: number): void {
  checkNumber(number);
  if (number === SHARED_LOCK_NUMBER) throw new UserError('O número 0 é reservado.');
  if (header.locks.some((l) => l.number === number)) throw new UserError('Já existe uma fechadura com esse número.');
}

/** Confere o PIN da fechadura contra a âncora do administrador aberto. WrongPinError se errado; VaultTamperedError se a âncora difere. */
async function checkPinAnchor(lock: VaultLock, pin: string, anchorRaw: Bytes): Promise<void> {
  const kek = await deriveKek(pin, lock.salt, lock.iterations, ['decrypt']);
  try {
    const current = await decryptBytes(kek, lock.wrappedAnchor, aadAnchor(lock.salt, lock.number));
    if (!sameBytes(current, anchorRaw)) throw new VaultTamperedError();
  } catch (e) {
    throw e instanceof VaultTamperedError ? e : new WrongPinError();
  }
}

/** Epoch do cabeçalho (sobe a cada alteração). O ID-057 compara com a do servidor/aparelho para detectar reposição. */
export function vaultEpoch(header: VaultHeaderV4): number {
  return header.epoch;
}

/** Formato estrito e pontos das curvas válidos, tudo ANTES de qualquer PBKDF2. */
async function checkHeader(header: VaultHeaderV4): Promise<void> {
  if (!isVaultHeaderV4(header)) throw new UserError(FORMAT_ERROR);
  try {
    for (const l of header.locks) {
      await crypto.subtle.importKey('raw', l.publicKey, CURVE, false, []);
      await crypto.subtle.importKey('raw', l.wrappedM.ephemeral, CURVE, false, []);
    }
  } catch {
    throw new UserError(FORMAT_ERROR);
  }
}

/**
 * Número inexistente: faz uma derivação falsa (salt aleatório, mesmas iterações) antes do WrongPinError, para que
 * o tempo não diga se o número existe.
 */
async function findLock(header: VaultHeaderV4, number: number, pin: string): Promise<VaultLock> {
  const lock = isNumber(number) ? header.locks.find((l) => l.number === number) : undefined;
  if (!lock) {
    const iterations = header.locks[0]?.iterations ?? KDF_ITERATIONS;
    await deriveKek(pin, randomBytes(16), iterations, ['decrypt']);
    throw new WrongPinError();
  }
  return lock;
}

const adminCount = (header: { locks: VaultLock[] }) => header.locks.filter((l) => l.wrappedSigning).length;

// --- assinatura do cabeçalho -------------------------------------------------------------------------------------

/** Serialização canônica: rótulo, campos de tamanho fixo e blobs com prefixo de tamanho. Sem JSON. */
function canonical(h: VaultHeaderV4): Bytes {
  const out: number[] = [];
  const raw = (b: ArrayLike<number>) => {
    for (let i = 0; i < b.length; i++) out.push(b[i]!);
  };
  const u8 = (n: number) => out.push(n & 255);
  const u16 = (n: number) => out.push((n >> 8) & 255, n & 255);
  const u32 = (n: number) => out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  const blob = (b: EncryptedBlob) => {
    const d = new Uint8Array(b.data);
    raw(b.iv);
    u16(d.length);
    raw(d);
  };
  raw(encoder.encode(SIGN_LABEL));
  u8(h.version);
  u32(h.epoch);
  raw(h.keyId);
  blob(h.verifier);
  u8(h.locks.length);
  for (const l of h.locks) {
    u8(l.number);
    raw(l.salt);
    u32(l.iterations);
    raw(l.publicKey);
    blob(l.wrappedPrivate);
    raw(l.wrappedM.ephemeral);
    blob(l.wrappedM);
    blob(l.wrappedAnchor);
    if (l.wrappedSigning) {
      u8(1);
      blob(l.wrappedSigning);
    } else u8(0);
  }
  return new Uint8Array(out);
}

type Unsigned = Omit<VaultHeaderV4, 'signature'>;

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_N = P256_N >> 1n;
const toBig = (b: Uint8Array) => BigInt('0x' + hex(b));

/** ECDSA r||s com s baixo: `s > n/2` vira `n - s` (a assinatura continua válida, mas só há uma forma). */
export function lowS(sig: Uint8Array): Bytes {
  const out = new Uint8Array(sig);
  const s = toBig(out.subarray(32));
  if (s > P256_HALF_N) out.set(Uint8Array.from(((P256_N - s).toString(16).padStart(64, '0').match(/../g) ?? []).map((x) => parseInt(x, 16))), 32);
  return out;
}

export function isCanonicalSignature(sig: Uint8Array): boolean {
  const r = toBig(sig.subarray(0, 32));
  const s = toBig(sig.subarray(32));
  return r > 0n && r < P256_N && s > 0n && s <= P256_HALF_N;
}

/** Assina com `epoch + 1`: toda operação que muda o cabeçalho sobe a epoch. `h.epoch` é a epoch de partida. */
async function signHeader(h: Unsigned, signingKey: CryptoKey): Promise<VaultHeaderV4> {
  if (h.epoch >= MAX_EPOCH) throw new UserError('O cofre atingiu o limite de alterações.');
  const locks = [...h.locks].sort((a, b) => a.number - b.number);
  if (breaksSharedInvariant(locks)) throw new UserError('A fechadura 0 de administração não convive com outras fechaduras.');
  const body: VaultHeaderV4 = { ...h, epoch: h.epoch + 1, locks, signature: new Uint8Array(SIGNATURE_BYTES) };
  const signature = lowS(new Uint8Array(await crypto.subtle.sign(SIGN_ALG, signingKey, canonical(body))));
  return { ...body, signature };
}

async function verifyHeader(header: VaultHeaderV4, anchor: CryptoKey): Promise<boolean> {
  try {
    if (!isCanonicalSignature(header.signature)) return false;
    return await crypto.subtle.verify(SIGN_ALG, anchor, header.signature, canonical(header));
  } catch {
    return false;
  }
}

const importAnchor = (raw: Bytes) => crypto.subtle.importKey('raw', raw, SIGN_CURVE, false, ['verify']);

// --- embrulhos -----------------------------------------------------------------------------------------------------

/** Chave AES-GCM que embrulha M, do segredo ECDH por HKDF; o info amarra efêmera, pública e número. Zera os bits. */
async function lockWrapKey(bits: ArrayBuffer, ephemeral: Bytes, publicKey: Bytes, number: number, usages: KeyUsage[]): Promise<CryptoKey> {
  const raw = new Uint8Array(bits);
  try {
    const material = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    const info = new Uint8Array([...encoder.encode(INFO_LOCK_M), ...ephemeral, ...publicKey, number]);
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      usages,
    );
  } finally {
    raw.fill(0);
  }
}

/** M para uma chave pública: ECDH com chave efêmera (descartada), HKDF, AES-GCM. Não zera `m`. */
async function wrapMaster(m: Bytes, publicKey: Bytes, number: number, aad: string): Promise<LockMasterWrap> {
  const pub = await crypto.subtle.importKey('raw', publicKey, CURVE, false, []);
  const eph = await crypto.subtle.generateKey(CURVE, false, ['deriveBits']);
  const ephemeral = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256);
  const aes = await lockWrapKey(bits, ephemeral, publicKey, number, ['encrypt']);
  return { ephemeral, ...(await encryptBytes(aes, m, aad)) };
}

/**
 * Fechadura nova: par ECDH, privada embrulhada pela KEK do PIN (salt novo), M para a pública e a âncora selada.
 * `signing` (privada de assinatura, extraível) só para fechadura de administração. Não zera `m`.
 */
async function makeLock(m: Bytes, keyId: Bytes, number: number, pin: string, anchorRaw: Bytes, signing?: CryptoKey): Promise<VaultLock> {
  const salt = randomBytes(SALT_BYTES);
  const kek = await deriveKek(pin, salt, KDF_ITERATIONS, ['wrapKey', 'encrypt']);
  // A privada ECDH só precisa ser extraível aqui, para embrulhar; some ao fim da função.
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const privIv = randomBytes(IV_BYTES);
  const privData = await crypto.subtle.wrapKey('pkcs8', pair.privateKey, kek, aesParams({ iv: privIv, data: new ArrayBuffer(0) }, aadPrivate(salt, number)));
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const lock: VaultLock = {
    number,
    salt,
    iterations: KDF_ITERATIONS,
    publicKey,
    wrappedPrivate: { iv: privIv, data: privData },
    wrappedM: await wrapMaster(m, publicKey, number, aadMaster(keyId, salt, number)),
    wrappedAnchor: await encryptBytes(kek, anchorRaw, aadAnchor(salt, number)),
  };
  if (signing) lock.wrappedSigning = await wrapSigning(signing, kek, salt, number);
  return lock;
}

async function wrapSigning(signing: CryptoKey, kek: CryptoKey, salt: Bytes, number: number): Promise<EncryptedBlob> {
  const iv = randomBytes(IV_BYTES);
  const data = await crypto.subtle.wrapKey('pkcs8', signing, kek, aesParams({ iv, data: new ArrayBuffer(0) }, aadSigning(salt, number)));
  return { iv, data };
}

/** Primeira etapa de toda abertura (UMA derivação de PBKDF2): KEK, âncora, assinatura. Erros: WrongPin ou Tampered. */
async function openStage(header: VaultHeaderV4, number: number, pin: string) {
  await checkHeader(header);
  const lock = await findLock(header, number, pin);
  const kek = await deriveKek(pin, lock.salt, lock.iterations, ['decrypt', 'unwrapKey']);
  let anchorRaw: Bytes;
  try {
    anchorRaw = await decryptBytes(kek, lock.wrappedAnchor, aadAnchor(lock.salt, lock.number));
  } catch {
    throw new WrongPinError();
  }
  let anchor: CryptoKey;
  try {
    anchor = await importAnchor(anchorRaw);
  } catch {
    throw new VaultTamperedError();
  }
  if (!(await verifyHeader(header, anchor))) throw new VaultTamperedError();
  return { lock, kek, anchor, anchorRaw };
}

/** Privada ECDH (não extraível) -> segredo -> chave que abre o embrulho de M. */
async function masterWrapKey(lock: VaultLock, kek: CryptoKey, usages: KeyUsage[]): Promise<CryptoKey> {
  try {
    const priv = await crypto.subtle.unwrapKey(
      'pkcs8',
      lock.wrappedPrivate.data,
      kek,
      aesParams(lock.wrappedPrivate, aadPrivate(lock.salt, lock.number)),
      CURVE,
      false,
      ['deriveBits'],
    );
    const eph = await crypto.subtle.importKey('raw', lock.wrappedM.ephemeral, CURVE, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: eph }, priv, 256);
    return await lockWrapKey(bits, lock.wrappedM.ephemeral, lock.publicKey, lock.number, usages);
  } catch {
    throw new WrongPinError();
  }
}

// --- API ----------------------------------------------------------------------------------------------------------

/**
 * Cofre novo com M aleatório, o par de assinatura e a primeira fechadura, que é de administração.
 * M em bytes e a privada de assinatura (extraível) só vivem aqui dentro.
 */
export async function createLockedVault(
  number: number,
  pin: string,
  options: { baseEpoch?: number } = {},
): Promise<{ header: VaultHeaderV4; keys: Required<VaultKeys> }> {
  checkNumber(number);
  checkAdminPin(pin, number);
  if (number === SHARED_LOCK_NUMBER) throw new UserError('O número 0 é reservado.');
  const base = checkBaseEpoch(options.baseEpoch);
  const m = randomBytes(MASTER_BYTES);
  try {
    return await buildVault(number, pin, m, base);
  } finally {
    m.fill(0);
  }
}

/** Monta o cofre com a primeira fechadura (administração) para o `m` dado. Não zera `m`. */
async function buildVault(number: number, pin: string, m: Bytes, baseEpoch = 0): Promise<{ header: VaultHeaderV4; keys: Required<VaultKeys> }> {
  const master = await crypto.subtle.importKey('raw', m, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const keys = await deriveUseKeys(master);
  const signing = await crypto.subtle.generateKey(SIGN_CURVE, true, ['sign', 'verify']);
  const anchorRaw = new Uint8Array(await crypto.subtle.exportKey('raw', signing.publicKey));
  const lock = await makeLock(m, keys.keyId, number, pin, anchorRaw, signing.privateKey);
  const verifier = await encryptBytes(keys.data, encoder.encode(VERIFIER_TEXT), VERIFIER_AAD);
  return { header: await signHeader({ version: 4, epoch: baseEpoch, locks: [lock], keyId: keys.keyId, verifier }, signing.privateKey), keys };
}

/** Formato mínimo de um PIN que já abriu um cofre anterior (só dígitos, 6+). Origem v1/v2. */
export function existingPinFormatOk(pin: string): boolean {
  return /^[0-9]+$/.test(pin) && pin.length >= PIN_MIN_LENGTH;
}

/**
 * Formato mínimo do segredo que já abriu um cofre anterior, SEM regra de senha fácil: PIN de dígitos (6+, como antes) ou
 * senha bem formada (`existingPasswordFormatOk`; na migração, 8+ se não for só dígitos). Conferido ANTES de qualquer PBKDF2.
 */
export function existingSecretFormatOk(secret: string, minPasswordLength = 1): boolean {
  if (/^[0-9]+$/.test(secret)) return existingPinFormatOk(secret);
  return existingPasswordFormatOk(secret) && passwordLength(secret) >= minPasswordLength;
}

/**
 * Cofre v4 com UMA fechadura, a nº 0 (PIN compartilhado da portaria), de administração provisória (ver o topo do arquivo).
 * - Sem opções: M aleatório e PIN novo (regras do PIN comum).
 * - `m`: usa o M dado (ex.: o do cofre v2 na migração, ou o do condomínio). Quem passou `m` o zera; esta função não o zera.
 * - `baseEpoch`: epoch de partida (o cabeçalho nasce em `baseEpoch + 1`). Cofre novo passa a maior epoch já vista neste aparelho (marcador), para
 *   nunca ficar atrás dele (R15).
 * - `existingPin`: SÓ na migração (o PIN já abriu o cofre anterior). Não aplica as
 *   regras de senha nova, mas exige PIN de 6 dígitos ou mais, ou senha bem formada (`existingPasswordFormatOk`).
 */
export async function createSharedLockVault(
  pin: string,
  options: { m?: Bytes; existingPin?: boolean; baseEpoch?: number } = {},
): Promise<{ header: VaultHeaderV4; keys: Required<VaultKeys>; keyId: Bytes }> {
  if (options.existingPin) {
    // O PIN já abriu o cofre anterior (só a migração): sem as regras de PIN novo, só o formato mínimo.
    if (!existingSecretFormatOk(pin)) throw new UserError('Senha ou PIN com formato inválido.');
  } else checkAdminPin(pin, SHARED_LOCK_NUMBER);
  if (options.m !== undefined && options.m.length !== MASTER_BYTES) throw new Error('M precisa de 32 bytes');
  const m = options.m ?? randomBytes(MASTER_BYTES);
  try {
    const base = checkBaseEpoch(options.baseEpoch);
    const built = await buildVault(SHARED_LOCK_NUMBER, pin, m, base);
    return { ...built, keyId: built.header.keyId };
  } finally {
    if (options.m === undefined) m.fill(0);
  }
}

/**
 * Abre o cofre pela fechadura `number`, com UMA derivação de PBKDF2. Valida formato e pontos antes de derivar e confere
 * a assinatura antes de usar M (VaultTamperedError). WrongPinError se o número ou o PIN não servirem.
 */
export async function openVaultLock(header: VaultHeaderV4, number: number, pin: string): Promise<Required<VaultKeys>> {
  const { lock, kek } = await openStage(header, number, pin);
  const wrapKey = await masterWrapKey(lock, kek, ['unwrapKey']);
  let master: CryptoKey;
  try {
    master = await crypto.subtle.unwrapKey(
      'raw',
      lock.wrappedM.data,
      wrapKey,
      aesParams(lock.wrappedM, aadMaster(header.keyId, lock.salt, lock.number)),
      'HKDF',
      false,
      ['deriveKey', 'deriveBits'],
    );
  } catch {
    throw new VaultTamperedError();
  }
  const keys = await deriveUseKeys(master);
  if (!sameBytes(keys.keyId, header.keyId)) throw new VaultTamperedError();
  let ok = false;
  try {
    ok = decoder.decode(await decryptBytes(keys.data, header.verifier, VERIFIER_AAD)) === VERIFIER_TEXT;
  } catch {
    ok = false;
  }
  if (!ok) throw new VaultTamperedError();
  return keys;
}

async function openAdminInternal(header: VaultHeaderV4, number: number, pin: string, extractable: boolean): Promise<AdminAccess> {
  const { lock, kek, anchor, anchorRaw } = await openStage(header, number, pin);
  if (!lock.wrappedSigning) throw new UserError('Esta fechadura não é de administração.');
  const wrapKey = await masterWrapKey(lock, kek, ['decrypt']);
  let m: Bytes;
  try {
    m = await decryptBytes(wrapKey, lock.wrappedM, aadMaster(header.keyId, lock.salt, lock.number));
  } catch {
    throw new VaultTamperedError();
  }
  try {
    if (!sameBytes(await keyIdOfMaster(m), header.keyId)) throw new VaultTamperedError();
    const signingKey = await crypto.subtle.unwrapKey(
      'pkcs8',
      lock.wrappedSigning.data,
      kek,
      aesParams(lock.wrappedSigning, aadSigning(lock.salt, lock.number)),
      SIGN_CURVE,
      extractable,
      ['sign'],
    );
    return { m, signingKey, anchor, anchorRaw };
  } catch (e) {
    m.fill(0);
    throw e instanceof VaultTamperedError ? e : new VaultTamperedError();
  }
}

/**
 * Abre uma fechadura de administração (UMA derivação): confere a assinatura e devolve M em bytes e a chave de assinatura
 * não extraível. UserError se a fechadura não é de administração. Quem chama usa `closeAdmin` ao terminar.
 */
export function openAdminLock(header: VaultHeaderV4, number: number, pin: string): Promise<AdminAccess> {
  return openAdminInternal(header, number, pin, false);
}

/** Zera o M transitório do administrador. */
export function closeAdmin(admin: AdminAccess): void {
  admin.m.fill(0);
}

/** O cabeçalho dado é o que este administrador assinou e o M dele é o deste cofre. */
async function authorize(header: VaultHeaderV4, admin: AdminAccess): Promise<void> {
  await checkHeader(header);
  if (!(await verifyHeader(header, admin.anchor))) throw new VaultTamperedError();
  if (admin.m.length !== MASTER_BYTES || !sameBytes(await keyIdOfMaster(admin.m), header.keyId)) throw new VaultTamperedError();
}

/**
 * M em bytes pela fechadura `number` (qualquer pessoa, com o PIN dela), para quem vai parear. Confere assinatura e keyId.
 * Quem chama zera o resultado (`fill(0)`).
 */
export async function unwrapLockMasterBytes(header: VaultHeaderV4, number: number, pin: string): Promise<Bytes> {
  const { lock, kek } = await openStage(header, number, pin);
  const wrapKey = await masterWrapKey(lock, kek, ['decrypt']);
  let m: Bytes;
  try {
    m = await decryptBytes(wrapKey, lock.wrappedM, aadMaster(header.keyId, lock.salt, lock.number));
  } catch {
    throw new VaultTamperedError();
  }
  if (!sameBytes(await keyIdOfMaster(m), header.keyId)) {
    m.fill(0);
    throw new VaultTamperedError();
  }
  return m;
}

/** Adiciona a fechadura `number` (sem poder de administração) com o PIN dado. Exige administrador; assina o resultado. */
export async function addLock(header: VaultHeaderV4, admin: AdminAccess, number: number, pin: string): Promise<VaultHeaderV4> {
  await authorize(header, admin);
  checkFreeNumber(header, number);
  checkPin(pin);
  const lock = await makeLock(admin.m, header.keyId, number, pin, admin.anchorRaw);
  return signHeader({ ...header, locks: [...header.locks, lock] }, admin.signingKey);
}

/**
 * Remove a fechadura `number`. Exige administrador; não deixa remover a última fechadura nem o último administrador.
 *
 * ATENÇÃO: remover NÃO corta o acesso de quem sabia o PIN dessa fechadura e ainda tem este aparelho ou um cabeçalho
 * antigo (o embrulho velho continua abrindo o M antigo). Para cortar de verdade é preciso trocar M (`rewrapAllLocks`
 * com M novo e dados recifrados) e, se era administrador, a âncora (`rotateAdminKey`).
 */
export async function removeLock(header: VaultHeaderV4, admin: AdminAccess, number: number): Promise<VaultHeaderV4> {
  await authorize(header, admin);
  const target = header.locks.find((l) => l.number === number);
  if (!target) throw new UserError('Fechadura não encontrada.');
  if (header.locks.length === 1) throw new UserError('Não dá para remover a última fechadura.');
  if (target.wrappedSigning && adminCount(header) === 1) throw new UserError('Não dá para remover o último administrador.');
  return signHeader({ ...header, locks: header.locks.filter((l) => l.number !== number) }, admin.signingKey);
}

/**
 * Redefine o PIN de uma fechadura SEM poder de administração: par de chaves e salt novos, mesmo M, as outras iguais.
 * Exige administrador porque o cabeçalho é assinado: uma pessoa comum não consegue assinar a própria troca (se pudesse,
 * quem escreve no cabeçalho poderia trocar fechaduras). Não pede o PIN antigo (serve para PIN esquecido).
 * Para administrador, use `changeAdminPin`.
 */
export async function changeLockPin(header: VaultHeaderV4, admin: AdminAccess, number: number, newPin: string): Promise<VaultHeaderV4> {
  await authorize(header, admin);
  checkPin(newPin);
  const target = header.locks.find((l) => l.number === number);
  if (!target) throw new UserError('Fechadura não encontrada.');
  if (target.wrappedSigning) throw new UserError('Administrador troca o próprio PIN.');
  const lock = await makeLock(admin.m, header.keyId, number, newPin, admin.anchorRaw);
  return signHeader({ ...header, locks: header.locks.map((l) => (l.number === number ? lock : l)) }, admin.signingKey);
}

/** O administrador troca o próprio PIN (confere o atual) e assina a troca. Duas derivações (a do PIN atual e a do novo). */
export async function changeAdminPin(header: VaultHeaderV4, number: number, currentPin: string, newPin: string): Promise<VaultHeaderV4> {
  checkAdminPin(newPin, number);
  if (samePassword(newPin, currentPin)) throw new UserError('A senha nova precisa ser diferente da atual.');
  const admin = await openAdminInternal(header, number, currentPin, true);
  try {
    const lock = await makeLock(admin.m, header.keyId, number, newPin, admin.anchorRaw, admin.signingKey);
    return await signHeader({ ...header, locks: header.locks.map((l) => (l.number === number ? lock : l)) }, admin.signingKey);
  } finally {
    closeAdmin(admin);
  }
}

/**
 * Dá poder de administração à fechadura `number`. Exige um administrador (número e PIN) e o PIN da fechadura que recebe
 * (a privada de assinatura é embrulhada pela KEK dela), que precisa ter 10 dígitos ou mais. Duas derivações.
 *
 * Atenção (B3): em cripto, TODO administrador pode tudo, inclusive remover ou rebaixar outro administrador. A restrição do
 * subsíndico (não trocar a chave do condomínio, não remover o síndico) é só de interface nesta etapa.
 */
export async function grantAdmin(
  header: VaultHeaderV4,
  adminNumber: number,
  adminPin: string,
  number: number,
  pin: string,
): Promise<VaultHeaderV4> {
  if (number === SHARED_LOCK_NUMBER) throw new UserError('A fechadura 0 já nasce de administração.');
  checkAdminPin(pin, number);
  const admin = await openAdminInternal(header, adminNumber, adminPin, true);
  try {
    const target = header.locks.find((l) => l.number === number);
    if (!target) throw new UserError('Fechadura não encontrada.');
    if (target.wrappedSigning) throw new UserError('Essa fechadura já é de administração.');
    const kek = await deriveKek(pin, target.salt, target.iterations, ['decrypt', 'wrapKey']);
    try {
      const anchorRaw = await decryptBytes(kek, target.wrappedAnchor, aadAnchor(target.salt, target.number));
      if (!sameBytes(anchorRaw, admin.anchorRaw)) throw new VaultTamperedError();
    } catch (e) {
      throw e instanceof VaultTamperedError ? e : new WrongPinError();
    }
    const lock: VaultLock = { ...target, wrappedSigning: await wrapSigning(admin.signingKey, kek, target.salt, target.number) };
    return await signHeader({ ...header, locks: header.locks.map((l) => (l.number === number ? lock : l)) }, admin.signingKey);
  } finally {
    closeAdmin(admin);
  }
}

/**
 * Cria já de administração a fechadura `number` (10 dígitos ou mais). Exige um administrador (número e PIN) e recusa enquanto
 * a 0 for de administração (a 0 sai só por `promoteFromShared`). Já nasce com `wrappedSigning` e a âncora atual.
 * Duas derivações (a do administrador e a da fechadura nova).
 */
export async function addAdminLock(
  header: VaultHeaderV4,
  adminNumber: number,
  adminPin: string,
  number: number,
  pin: string,
): Promise<VaultHeaderV4> {
  checkFreeNumber(header, number);
  checkAdminPin(pin, number);
  if (header.locks.some((l) => l.number === SHARED_LOCK_NUMBER && l.wrappedSigning)) {
    throw new UserError('Primeiro promova o síndico: a fechadura 0 ainda é de administração.');
  }
  const admin = await openAdminInternal(header, adminNumber, adminPin, true);
  try {
    const lock = await makeLock(admin.m, header.keyId, number, pin, admin.anchorRaw, admin.signingKey);
    return await signHeader({ ...header, locks: [...header.locks, lock] }, admin.signingKey);
  } finally {
    closeAdmin(admin);
  }
}

/**
 * Saída da exceção do nº 0 (ID-058): cofre com UMA fechadura, a 0 de administração (`admin0`, já aberta), vira
 * [síndico nº N de administração] e, se `shared` for pedido, [0 SEM administração com PIN novo, N]. Numa operação só:
 * - confere `sharedCurrentPin` contra a âncora de `admin0` (quem chama pode ter aberto com outro PIN);
 * - par de assinatura NOVO: a âncora antiga e quem sabe o PIN antigo da 0 deixam de assinar; a chave de assinatura só é
 *   embrulhada na fechadura do síndico (a 0 nova NUNCA recebe `wrappedSigning`);
 * - mesmo M, mesmo keyId e verificador; epoch + 1. Quem sabia o PIN antigo continua conhecendo M (só `rewrapAllLocks` corta).
 * Duas ou três derivações (confere o PIN, síndico e, se houver, a 0 nova).
 */
export async function promoteFromShared(
  header: VaultHeaderV4,
  admin0: AdminAccess,
  sharedCurrentPin: string,
  sindico: { number: number; pin: string },
  shared?: { newPin: string },
): Promise<VaultHeaderV4> {
  if (!isNumber(sindico.number) || sindico.number === SHARED_LOCK_NUMBER) {
    throw new UserError(`O número do síndico vai de 1 a ${LOCK_NUMBER_MAX}.`);
  }
  checkAdminPin(sindico.pin, sindico.number);
  if (samePassword(sindico.pin, sharedCurrentPin)) throw new UserError('A senha do síndico precisa ser diferente da senha da portaria.');
  if (shared) {
    checkPin(shared.newPin);
    if (samePassword(shared.newPin, sharedCurrentPin)) throw new UserError('A senha nova da portaria precisa ser diferente da atual.');
    if (samePassword(shared.newPin, sindico.pin)) throw new UserError('A senha da portaria precisa ser diferente da senha do síndico.');
  }
  await authorize(header, admin0);
  const only = header.locks[0];
  if (header.locks.length !== 1 || !only || only.number !== SHARED_LOCK_NUMBER || !only.wrappedSigning) {
    throw new UserError('Este cofre já não tem só a fechadura 0 de administração.');
  }
  await checkPinAnchor(only, sharedCurrentPin, admin0.anchorRaw);
  const signing = await crypto.subtle.generateKey(SIGN_CURVE, true, ['sign', 'verify']);
  const anchorRaw = new Uint8Array(await crypto.subtle.exportKey('raw', signing.publicKey));
  const locks: VaultLock[] = [await makeLock(admin0.m, header.keyId, sindico.number, sindico.pin, anchorRaw, signing.privateKey)];
  if (shared) {
    // Sem o último argumento de makeLock: a 0 nova nunca recebe wrappedSigning (garantido por construção).
    locks.push(await makeLock(admin0.m, header.keyId, SHARED_LOCK_NUMBER, shared.newPin, anchorRaw));
  }
  return signHeader({ ...header, locks }, signing.privateKey);
}

/**
 * Retira o poder de administração da fechadura `number` (não pode ser o último administrador). Exige administrador.
 * Atenção: quem guardou o PIN e uma cópia antiga do cabeçalho ainda assina; só `rotateAdminKey` corta.
 */
export async function revokeAdmin(header: VaultHeaderV4, admin: AdminAccess, number: number): Promise<VaultHeaderV4> {
  await authorize(header, admin);
  const target = header.locks.find((l) => l.number === number);
  if (!target) throw new UserError('Fechadura não encontrada.');
  if (!target.wrappedSigning) throw new UserError('Essa fechadura não é de administração.');
  if (adminCount(header) === 1) throw new UserError('Não dá para tirar o último administrador.');
  const { wrappedSigning: _removed, ...plain } = target;
  void _removed;
  return signHeader({ ...header, locks: header.locks.map((l) => (l.number === number ? plain : l)) }, admin.signingKey);
}

/**
 * Troca de M (ID-040/073) com N fechaduras: embrulha o M NOVO para a chave pública de cada fechadura em `keep`, sem
 * nenhum PIN. As fechaduras fora da lista são REMOVIDAS na mesma operação e nunca recebem o M novo. `keep` precisa
 * citar só números existentes e ao menos um administrador. Muda keyId e verificador; quem chama recifra os dados com
 * `keys.data`, fecha o administrador antigo e abre de novo. Não zera `newM`.
 *
 * Atenção: quem tem o PIN e uma cópia de `wrappedPrivate` de uma fechadura que FICA abre também todo M futuro enquanto
 * a pública dela estiver no cabeçalho (o PIN vazado acompanha os M futuros). O caminho é trocar o par dela com
 * `changeLockPin`/`changeAdminPin`, ou removê-la (fora de `keep`), antes ou nesta troca.
 */
export async function rewrapAllLocks(
  header: VaultHeaderV4,
  admin: AdminAccess,
  newM: Bytes,
  options: { keep: number[] },
): Promise<{ header: VaultHeaderV4; keys: Required<VaultKeys> }> {
  await authorize(header, admin);
  if (newM.length !== MASTER_BYTES) throw new Error('M precisa de 32 bytes');
  const keep = new Set(options.keep);
  if (keep.size === 0 || keep.size !== options.keep.length) throw new UserError('Lista de fechaduras inválida.');
  for (const n of keep) if (!header.locks.some((l) => l.number === n)) throw new UserError('Fechadura não encontrada.');
  const kept = header.locks.filter((l) => keep.has(l.number));
  if (adminCount({ locks: kept }) === 0) throw new UserError('Mantenha ao menos um administrador.');
  const master = await crypto.subtle.importKey('raw', newM, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const keys = await deriveUseKeys(master);
  const locks: VaultLock[] = [];
  for (const l of kept) {
    locks.push({ ...l, wrappedM: await wrapMaster(newM, l.publicKey, l.number, aadMaster(keys.keyId, l.salt, l.number)) });
  }
  const verifier = await encryptBytes(keys.data, encoder.encode(VERIFIER_TEXT), VERIFIER_AAD);
  return { header: await signHeader({ version: 4, epoch: header.epoch, locks, keyId: keys.keyId, verifier }, admin.signingKey), keys };
}

/**
 * Troca o par de assinatura (quando um administrador sai). Cada fechadura que fica é RECRIADA: salt novo, par ECDH novo,
 * âncora nova selada pela KEK do PIN NOVO (`newPin`; recusa `newPin === currentPin`). Sem isso, o ex-administrador, que
 * sabe o PIN dele, repunha a âncora ou a fechadura antiga e assinava com a chave antiga. O PIN atual é conferido contra a
 * âncora atual. Quem não estiver em `pins` é removido (o administrador o adiciona de novo com `addLock`). Fechaduras de
 * administração continuam de administração (com PIN novo de 10 dígitos ou mais); precisa haver ao menos uma. Não muda M:
 * combine com `rewrapAllLocks` para cortar também o M antigo. Duas derivações por fechadura.
 */
export async function rotateAdminKey(
  header: VaultHeaderV4,
  admin: AdminAccess,
  pins: Array<{ number: number; currentPin: string; newPin: string }>,
): Promise<VaultHeaderV4> {
  await authorize(header, admin);
  const numbers = new Set(pins.map((p) => p.number));
  if (numbers.size === 0 || numbers.size !== pins.length) throw new UserError('Lista de fechaduras inválida.');
  for (const p of pins) {
    const old = header.locks.find((l) => l.number === p.number);
    if (!old) throw new UserError('Fechadura não encontrada.');
    if (samePassword(p.newPin, p.currentPin)) throw new UserError('A senha nova precisa ser diferente da atual.');
    if (old.wrappedSigning) checkAdminPin(p.newPin, p.number);
    else checkPin(p.newPin);
  }
  if (!pins.some((p) => header.locks.find((l) => l.number === p.number)!.wrappedSigning)) {
    throw new UserError('Mantenha ao menos um administrador.');
  }
  // Confere todos os PINs atuais antes de gerar qualquer coisa.
  for (const p of pins) {
    const old = header.locks.find((l) => l.number === p.number)!;
    await checkPinAnchor(old, p.currentPin, admin.anchorRaw);
  }
  const signing = await crypto.subtle.generateKey(SIGN_CURVE, true, ['sign', 'verify']);
  const anchorRaw = new Uint8Array(await crypto.subtle.exportKey('raw', signing.publicKey));
  const locks: VaultLock[] = [];
  for (const p of pins) {
    const old = header.locks.find((l) => l.number === p.number)!;
    locks.push(await makeLock(admin.m, header.keyId, p.number, p.newPin, anchorRaw, old.wrappedSigning ? signing.privateKey : undefined));
  }
  return signHeader({ ...header, locks }, signing.privateKey);
}

// --- formato -----------------------------------------------------------------------------------------------------

function isBytes(x: unknown, length: number): x is Bytes {
  return x instanceof Uint8Array && x.length === length;
}

function exactKeys(x: object, ...options: string[][]): boolean {
  const own = Object.keys(x).sort();
  return options.some((keys) => own.length === keys.length && own.every((k, i) => k === keys[i]));
}

function isBlob(x: unknown, min: number, max = min): x is EncryptedBlob {
  if (typeof x !== 'object' || x === null || !exactKeys(x, BLOB_KEYS)) return false;
  const b = x as EncryptedBlob;
  return isBytes(b.iv, IV_BYTES) && b.data instanceof ArrayBuffer && b.data.byteLength >= min && b.data.byteLength <= max;
}

function isMasterWrap(x: unknown): x is LockMasterWrap {
  if (typeof x !== 'object' || x === null || !exactKeys(x, M_WRAP_KEYS)) return false;
  const w = x as LockMasterWrap;
  return isBytes(w.ephemeral, PUBLIC_KEY_BYTES) && w.ephemeral[0] === 4 && isBlob({ iv: w.iv, data: w.data }, M_WRAPPED_BYTES);
}

/** Valida só o formato (chaves exatas, tamanhos, ordem, iterações). Não prova que o conteúdo abre nem que a assinatura vale. */
export function isVaultHeaderV4(value: unknown): value is VaultHeaderV4 {
  if (typeof value !== 'object' || value === null || !exactKeys(value, HEADER_KEYS)) return false;
  const h = value as VaultHeaderV4;
  if (h.version !== 4 || !Number.isInteger(h.epoch) || h.epoch < 0 || h.epoch > MAX_EPOCH || !isBytes(h.keyId, KEY_ID_BYTES) || !isBytes(h.signature, SIGNATURE_BYTES) || !Array.isArray(h.locks)) return false;
  if (h.locks.length < 1 || h.locks.length > MAX_LOCKS) return false;
  // O verificador cifra um texto fixo: tamanho conhecido.
  if (!isBlob(h.verifier, VERIFIER_TEXT.length + 16)) return false;
  let previous = -1;
  let admins = 0;
  for (const l of h.locks as unknown[]) {
    if (typeof l !== 'object' || l === null || !exactKeys(l, LOCK_KEYS, ADMIN_LOCK_KEYS)) return false;
    const lock = l as VaultLock;
    if (!isNumber(lock.number) || lock.number <= previous) return false; // ordem estrita: sem repetição
    previous = lock.number;
    if (!isBytes(lock.salt, SALT_BYTES) || !isBytes(lock.publicKey, PUBLIC_KEY_BYTES) || lock.publicKey[0] !== 4) return false;
    if (!isBlob(lock.wrappedPrivate, PRIVATE_WRAPPED_MIN, PRIVATE_WRAPPED_MAX) || !isMasterWrap(lock.wrappedM)) return false;
    if (!isBlob(lock.wrappedAnchor, ANCHOR_WRAPPED_BYTES)) return false;
    if ('wrappedSigning' in lock) {
      if (!isBlob(lock.wrappedSigning, PRIVATE_WRAPPED_MIN, PRIVATE_WRAPPED_MAX)) return false;
      admins++;
    }
    // Piso = produção: impede rebaixar o custo do PBKDF2; teto: impede travar o aparelho.
    const it = lock.iterations;
    if (typeof it !== 'number' || !Number.isInteger(it) || it < KDF_ITERATIONS || it > MAX_ITERATIONS) return false;
  }
  return admins >= 1 && !breaksSharedInvariant(h.locks);
}

/** Cabeçalhos iguais (versão e assinatura incluídas), todas as fechaduras byte a byte. Síncrono: serve dentro de uma transação. */
export function sameVaultHeaderV4(a: VaultHeaderV4, b: VaultHeaderV4): boolean {
  const blob = (x: EncryptedBlob, y: EncryptedBlob) =>
    sameBytes(x.iv, y.iv) && sameBytes(new Uint8Array(x.data), new Uint8Array(y.data));
  if (a.version !== b.version || a.epoch !== b.epoch || a.locks.length !== b.locks.length) return false;
  if (!sameBytes(a.keyId, b.keyId) || !blob(a.verifier, b.verifier) || !sameBytes(a.signature, b.signature)) return false;
  return a.locks.every((la, i) => {
    const lb = b.locks[i]!;
    return (
      la.number === lb.number &&
      la.iterations === lb.iterations &&
      sameBytes(la.salt, lb.salt) &&
      sameBytes(la.publicKey, lb.publicKey) &&
      blob(la.wrappedPrivate, lb.wrappedPrivate) &&
      blob(la.wrappedM, lb.wrappedM) &&
      sameBytes(la.wrappedM.ephemeral, lb.wrappedM.ephemeral) &&
      blob(la.wrappedAnchor, lb.wrappedAnchor) &&
      (la.wrappedSigning === undefined) === (lb.wrappedSigning === undefined) &&
      (la.wrappedSigning === undefined || blob(la.wrappedSigning, lb.wrappedSigning!))
    );
  });
}
