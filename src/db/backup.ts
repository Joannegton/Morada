import { UserError, VaultChangedError, VaultTamperedError, WrongBackupPinError } from '../errors';
import { createLockedVault, rewrapAllLocks, type VaultHeaderV4 } from '../crypto/locks';
import { UUID_RE } from '../domain/uuid';
import { openBackupKey, WRAPPED_BACKUP_KEY_BYTES, type BackupKeyHeader } from '../crypto/backup-key';
import {
  createVault,
  decryptBytes,
  decryptJson,
  deriveUseKeys,
  encryptBytes,
  encryptJson,
  MASTER_BYTES,
  openVault,
  randomBytes,
  WrongPinError,
  type Bytes,
  type EncryptedBlob,
  type VaultHeader,
  type VaultHeaderV2,
  type VaultKeys,
} from '../crypto/vault';
import { parseContactRecord, pickLatestPerUnit } from '../domain/contacts';
import { parsePackage } from '../domain/package-parse';
import { parseSettings } from '../domain/settings';
import type { ContactRecord } from '../domain/contacts';
import { assertStaffList, normalizeUsername, parseStaffRecord, parseUsername, type StaffRecord } from '../domain/staff';
import { lockInfoOf, lockKindForRole, planAdminPerson, rosterProblems } from '../domain/lock-roster';
import { samePassword, validateNewPassword } from '../domain/password';
import type { PackageRecord } from '../domain/types';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext, staffContext } from './contexts';
import { atomicWrite, type StoreName, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, LoginIndex, StoredRecord } from './database';
import { markVaultV4, newVaultBaseEpoch, sameStoredHeader, sealVaultEpoch, VAULT_EPOCH_KEY, vaultV4MarkerEpoch, type StoredVaultHeader } from './vault-header';
import { bindNewLock } from './pin';
import { buildLoginIndex, indexPeople, writeLoginIndex } from './login-index';
import { assertCanChangeMaster, withAdmin } from './vault-admin';
import { decryptStaffLenient, type UnreadableRecord } from './rekey';
import { hasPendingRotation } from './sync-store';

const V4_RESTORE_TEXT = 'Este aparelho foi atualizado. Peça ao síndico para restaurar o backup.';
const ROTATION_PENDING_RESTORE_TEXT = 'Há uma troca de chave pendente neste aparelho. Entre com o PIN para concluí-la ou cancelá-la antes de restaurar. Se ela não abre, use "Apagar tudo e restaurar".';

/**
 * Backup v3 (atual): registros recifrados com uma chave de backup (BK) aleatória por arquivo, embrulhada pela KEK do
 * PIN (salt próprio do arquivo). O arquivo NÃO leva o segredo mestre M do aparelho nem nada derivado dele (keyId,
 * rid, verificador do cofre): quebrar o PIN de um backup revela só o conteúdo daquele arquivo.
 * Restaurar (v1, v2 ou v3) sempre cria um cofre v2 com M NOVO e recifra tudo com ele.
 * v1/v2 (arquivos antigos): cópia dos registros já cifrados + cabeçalho do cofre da época; só são lidos, nunca gerados.
 */

export const FORMAT = 'portaria-encomendas-backup';
export const BACKUP_VERSION = 3;
export const MAX_BACKUP_CONTACTS = 5000;
export const MAX_CONTACT_CIPHERTEXT_BYTES = 2048;
export const MAX_BACKUP_STAFF = 200;
export const MAX_STAFF_CIPHERTEXT_BYTES = 1024;
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
// Faixa aceita para as iterações do PBKDF2 do arquivo (usadas só para abrir o backup; o cofre novo da restauração
// sempre usa KDF_ITERATIONS). O app sempre gravou 600k; piso fixo para não rejeitar backups antigos se o padrão subir.
export const MIN_BACKUP_ITERATIONS = 600_000;
export const MAX_BACKUP_ITERATIONS = 2_000_000;
/**
 * Limites do v3, checados ANTES de decodificar (arquivo malicioso não trava a aba). Coerentes com o domínio:
 * - encomenda: poucas dezenas de campos curtos e uma lista pequena de eventos (texto limitado) => 64 KiB cifrados;
 * - assinatura: PNG do canvas (o sync limita o PNG a 190 KB; localmente damos folga) => 512 KiB cifrados;
 * - no máximo 100 mil encomendas e 100 mil assinaturas (uma por retirada), muito acima do uso real com retenção;
 * - manifest: 200 bytes fixos + 70 por registro (id de até 64 caracteres, aspas e vírgula) e a conta só vale depois
 *   de validar os arrays.
 */
export const MAX_PACKAGE_CIPHERTEXT_BYTES = 64 * 1024;
export const MAX_SIGNATURE_CIPHERTEXT_BYTES = 512 * 1024;
export const MAX_BACKUP_RECORDS = 100_000;
export const manifestMaxBytes = (records: number): number => 200 + 70 * records;
export const STAFF_TOO_BIG_MESSAGE = 'Equipe grande demais para o backup.';
export const BACKUP_TOO_BIG_MESSAGE = 'Backup grande demais para restaurar. Apague encomendas antigas.';
/** Contexto AAD do v3: separa os registros do backup dos registros do aparelho. */
const V3_PREFIX = 'backup:v3:';
const MANIFEST_CONTEXT = 'manifest';
const V3_TOP_KEYS = ['format', 'version', 'createdAt', 'backupKey', 'manifest', 'settings', 'packages', 'signatures', 'contacts'];
/** `staff` é opcional no v3: backups feitos antes da equipe não o trazem (equivale a lista vazia). */
const V3_STAFF_KEY = 'staff';

interface SerializedRecord {
  id: string;
  iv: string;
  data: string;
}

type SerializedBlob = { iv: string; data: string };

/** Arquivo v3 como é gravado. */
interface BackupFile {
  format: typeof FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  backupKey: { salt: string; iterations: number; wrapped: SerializedBlob };
  /** Lista autenticada (AES-GCM com BK) de data e ids: apagar, repetir ou acrescentar registro no arquivo é detectado. */
  manifest: SerializedBlob;
  settings: SerializedRecord | null;
  packages: SerializedRecord[];
  signatures: SerializedRecord[];
  contacts: SerializedRecord[];
  /** Ausente quando a equipe está vazia: o arquivo continua igual ao de antes da equipe (abre no app antigo). */
  staff?: SerializedRecord[];
}

interface Manifest {
  createdAt: string;
  settings: boolean;
  packages: string[];
  signatures: string[];
  contacts: string[];
  staff?: string[];
}

export class InvalidBackupError extends UserError {
  constructor(detail: string) {
    super(`Arquivo de backup inválido: ${detail}`);
    this.name = 'InvalidBackupError';
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** `maxBytes`: recusa pelo tamanho do texto ANTES de decodificar (arquivo malicioso não trava a aba). */
function fromBase64(text: unknown, maxBytes?: number): Bytes {
  if (typeof text !== 'string') throw new InvalidBackupError('base64');
  if (maxBytes !== undefined && text.length > Math.ceil(maxBytes / 3) * 4) throw new InvalidBackupError('tamanho');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new InvalidBackupError('base64');
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new InvalidBackupError('base64');
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  if (toBase64(out) !== text) throw new InvalidBackupError('base64'); // só a forma canônica: nenhum bit sobra livre
  return out;
}

const ser = (r: StoredRecord): SerializedRecord => ({
  id: r.id,
  iv: toBase64(r.iv),
  data: toBase64(new Uint8Array(r.data)),
});

function de(r: unknown, maxData?: number): StoredRecord {
  if (typeof r !== 'object' || r === null) throw new InvalidBackupError('registro');
  const { id, iv, data } = r as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new InvalidBackupError('id');
  const ivBytes = fromBase64(iv, 12);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  const dataBytes = fromBase64(data, maxData);
  if (maxData !== undefined && dataBytes.length > maxData) throw new InvalidBackupError('tamanho');
  return { id, iv: ivBytes, data: dataBytes.buffer };
}


/** Contato: id UUID minúsculo e tamanho limitado (tag GCM de 16 bytes + ao menos 1 byte). */
function deContact(r: unknown): StoredRecord {
  if (typeof r !== 'object' || r === null) throw new InvalidBackupError('contato');
  const { id, iv, data } = r as Record<string, unknown>;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new InvalidBackupError('id do contato');
  const ivBytes = fromBase64(iv, 12);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  const dataBytes = fromBase64(data, MAX_CONTACT_CIPHERTEXT_BYTES);
  if (dataBytes.length < 17 || dataBytes.length > MAX_CONTACT_CIPHERTEXT_BYTES) throw new InvalidBackupError('contato');
  return { id, iv: ivBytes, data: dataBytes.buffer };
}

/** Equipe: id UUID minúsculo e tamanho limitado. */
function deStaff(r: unknown): StoredRecord {
  if (typeof r !== 'object' || r === null) throw new InvalidBackupError('equipe');
  const { id, iv, data } = r as Record<string, unknown>;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new InvalidBackupError('id da equipe');
  const ivBytes = fromBase64(iv, 12);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  const dataBytes = fromBase64(data, MAX_STAFF_CIPHERTEXT_BYTES);
  if (dataBytes.length < 17 || dataBytes.length > MAX_STAFF_CIPHERTEXT_BYTES) throw new InvalidBackupError('equipe');
  return { id, iv: ivBytes, data: dataBytes.buffer };
}

const serBlob = (b: { iv: Uint8Array; data: ArrayBuffer }): SerializedBlob => ({
  iv: toBase64(b.iv),
  data: toBase64(new Uint8Array(b.data)),
});

/**
 * Cópia bruta cifrada dos registros ilegíveis (N13): os bytes exatamente como estão no banco, já que não
 * dá para decifrá-los. Não é um backup (não restaura) e não entra no arquivo de backup.
 */
export function exportUnreadableCopy(records: UnreadableRecord[]): Blob {
  const file = {
    format: 'portaria-encomendas-ilegiveis',
    version: 1,
    createdAt: new Date().toISOString(),
    records: records.map((u) => ({ store: u.store, ...ser(u.record) })),
  };
  return new Blob([JSON.stringify(file)], { type: 'application/json' });
}

const decoder = new TextDecoder();

const v3Context = (context: string) => V3_PREFIX + context;
const sameContext = (context: string) => context;

const RESTORE_USERS_TEXT = 'Este backup não tem os usuários de quem tem senha neste aparelho. Use um backup mais recente.';

const CORRUPT_MESSAGE = 'Há registros corrompidos. Use Reparar em Ajustes antes de baixar o backup.';

/**
 * Gera o backup v3. `key` é a chave de dados do aparelho (só para ler os registros); `backupKey` é a BK nova, já
 * embrulhada pelo PIN conferido (createBackupKey, feito antes da trava: PBKDF2 é lento). `expected`: cabeçalho do
 * cofre de quando o PIN foi conferido; se o do banco for outro (troca de PIN, restauração...), recusa.
 * O conjunto exportado passa pela MESMA verificação da restauração (sem gravar) antes de sair; se algo não decifra
 * ou não valida, recusa em vez de gerar um arquivo que não restaura.
 */
export async function exportBackup(
  db: Db,
  key: CryptoKey,
  backupKey: { header: BackupKeyHeader; key: CryptoKey },
  opts: { expected?: StoredVaultHeader; maxBytes?: number } = {},
): Promise<Blob> {
  // Retrato único: uma transação só, para nunca misturar dados de antes e depois de uma troca de PIN.
  const tx = db.transaction(['meta', 'packages', 'signatures', 'contacts', 'staff'], 'readonly');
  const [header, settings, packages, signatures, contacts, staff] = await Promise.all([
    tx.objectStore('meta').get('vault') as Promise<StoredVaultHeader | undefined>,
    tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
    tx.objectStore('packages').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.objectStore('contacts').getAll(),
    tx.objectStore('staff').getAll(),
    tx.done,
  ]).then(([h, s, p, g, c, t]) => [h, s, p, g, c, t] as const);
  if (!header) throw new UserError('Nada para exportar.');
  if (opts.expected && !sameStoredHeader(opts.expected, header)) throw new VaultChangedError();

  const { header: bkHeader, key: bk } = backupKey;
  const reseal = async (r: StoredRecord, context: string): Promise<SerializedRecord> => {
    let plain: Bytes;
    try {
      plain = await decryptBytes(key, r, context);
    } catch {
      throw new UserError(CORRUPT_MESSAGE);
    }
    return ser({ id: r.id, ...(await encryptBytes(bk, plain, v3Context(context))) });
  };

  let sealedSettings: SerializedRecord | null = null;
  if (settings) {
    // Ajustes saem normalizados (leitura tolerante), para passarem na validação estrita da restauração.
    try {
      const normalized = parseSettings(await decryptJson<unknown>(key, settings, SETTINGS_CONTEXT), 'lenient');
      sealedSettings = ser({ id: settings.id, ...(await encryptJson(bk, normalized, v3Context(SETTINGS_CONTEXT))) });
    } catch {
      throw new UserError(CORRUPT_MESSAGE);
    }
  }
  const outPackages = await Promise.all(packages.map((r) => reseal(r, pkgContext(r.id))));
  const outSignatures = await Promise.all(signatures.map((r) => reseal(r, sigContext(r.id))));
  const outContacts = await Promise.all(contacts.map((r) => reseal(r, contactContext(r.id))));
  if (staff.length > MAX_BACKUP_STAFF) throw new UserError(STAFF_TOO_BIG_MESSAGE);
  // Mesma validação da restauração: o que ela recusaria não sai no arquivo.
  const outStaff = await Promise.all(staff.map((r) => reseal(r, staffContext(r.id))));
  try {
    const parsed: StaffRecord[] = [];
    for (const r of staff) {
      const m = parseStaffRecord(await decryptJson<unknown>(key, r, staffContext(r.id)));
      if (m.id !== r.id) throw new Error('id');
      parsed.push(m);
    }
    assertStaffList(parsed);
  } catch {
    throw new UserError(CORRUPT_MESSAGE);
  }

  const createdAt = new Date().toISOString();
  const ids = (list: SerializedRecord[]) => list.map((r) => r.id).sort();
  const manifest: Manifest = {
    createdAt,
    settings: sealedSettings !== null,
    packages: ids(outPackages),
    signatures: ids(outSignatures),
    contacts: ids(outContacts),
    ...(outStaff.length > 0 && { staff: ids(outStaff) }),
  };
  const file: BackupFile = {
    format: FORMAT,
    version: BACKUP_VERSION,
    createdAt,
    backupKey: {
      salt: toBase64(bkHeader.salt),
      iterations: bkHeader.iterations,
      wrapped: serBlob(bkHeader.wrapped),
    },
    manifest: serBlob(await encryptJson(bk, manifest, v3Context(MANIFEST_CONTEXT))),
    settings: sealedSettings,
    packages: outPackages,
    signatures: outSignatures,
    contacts: outContacts,
    ...(outStaff.length > 0 && { staff: outStaff }),
  };
  const text = JSON.stringify(file);
  if (new Blob([text]).size > (opts.maxBytes ?? MAX_BACKUP_BYTES)) throw new UserError(BACKUP_TOO_BIG_MESSAGE);
  try {
    await verifyRecords(bk, parseBackup(text), v3Context);
  } catch {
    throw new UserError(CORRUPT_MESSAGE);
  }
  return new Blob([text], { type: 'application/json' });
}

export interface ParsedBackup {
  /** v1/v2: cofre da época do backup. v3: BK embrulhada pelo PIN (sem M). */
  header: VaultHeader | BackupKeyHeader;
  /** Só v3. */
  manifest: EncryptedBlob | null;
  settings: StoredRecord | null;
  packages: StoredRecord[];
  signatures: StoredRecord[];
  contacts: StoredRecord[];
  /** Equipe. `null`: arquivo sem o campo (v1, v2 ou v3 anterior à equipe). */
  staff: StoredRecord[] | null;
  createdAt: string;
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InvalidBackupError(what);
  return value as Record<string, unknown>;
}

/** v3 é estrito: nenhum campo além dos esperados. */
function exactKeys(o: Record<string, unknown>, keys: string[], what: string): void {
  const own = Object.keys(o);
  if (own.length !== keys.length || !keys.every((k) => own.includes(k))) throw new InvalidBackupError(what);
}

function blobOf(value: unknown, what: string, dataMin: number, dataMax: number): EncryptedBlob {
  const o = asObject(value, what);
  exactKeys(o, ['iv', 'data'], what);
  const iv = fromBase64(o.iv, 12);
  const data = fromBase64(o.data, dataMax);
  if (iv.length !== 12 || data.length < dataMin || data.length > dataMax) throw new InvalidBackupError(what);
  return { iv, data: data.buffer };
}

function checkIterations(iterations: unknown): number {
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < MIN_BACKUP_ITERATIONS ||
    iterations > MAX_BACKUP_ITERATIONS
  ) {
    throw new InvalidBackupError('iterações');
  }
  return iterations;
}

function strictRecord(r: unknown, what: string, parse: (r: unknown) => StoredRecord): StoredRecord {
  exactKeys(asObject(r, what), ['id', 'iv', 'data'], what);
  return parse(r);
}

function parseV3(f: Record<string, unknown>): ParsedBackup {
  exactKeys(f, 'staff' in f ? [...V3_TOP_KEYS, V3_STAFF_KEY] : V3_TOP_KEYS, 'campos');
  if (typeof f.createdAt !== 'string' || Number.isNaN(Date.parse(f.createdAt))) throw new InvalidBackupError('data');
  const bk = asObject(f.backupKey, 'chave de backup');
  exactKeys(bk, ['salt', 'iterations', 'wrapped'], 'chave de backup');
  const iterations = checkIterations(bk.iterations);
  const salt = fromBase64(bk.salt, 16);
  if (salt.length !== 16) throw new InvalidBackupError('salt');
  const wrapped = blobOf(bk.wrapped, 'chave de backup', WRAPPED_BACKUP_KEY_BYTES, WRAPPED_BACKUP_KEY_BYTES);
  if (!Array.isArray(f.packages) || !Array.isArray(f.signatures) || !Array.isArray(f.contacts)) {
    throw new InvalidBackupError('listas');
  }
  if (f.contacts.length > MAX_BACKUP_CONTACTS) throw new InvalidBackupError('contatos demais');
  if ('staff' in f && !Array.isArray(f.staff)) throw new InvalidBackupError('listas');
  if (Array.isArray(f.staff) && f.staff.length > MAX_BACKUP_STAFF) throw new InvalidBackupError('equipe demais');
  if (f.packages.length > MAX_BACKUP_RECORDS || f.signatures.length > MAX_BACKUP_RECORDS) {
    throw new InvalidBackupError('registros demais');
  }
  // O tamanho do manifest só vale depois de validar os arrays (a conta usa as contagens).
  const total = f.packages.length + f.signatures.length + f.contacts.length + (Array.isArray(f.staff) ? f.staff.length : 0);
  const manifest = blobOf(f.manifest, 'lista', 17, manifestMaxBytes(total));
  const settings = f.settings === null ? null : strictRecord(f.settings, 'ajustes', de);
  if (settings && settings.id !== SETTINGS_CONTEXT) throw new InvalidBackupError('ajustes');
  return {
    header: { version: 3, salt, iterations, wrapped },
    manifest,
    settings,
    packages: f.packages.map((r) => strictRecord(r, 'registro', (x) => de(x, MAX_PACKAGE_CIPHERTEXT_BYTES))),
    signatures: f.signatures.map((r) => strictRecord(r, 'registro', (x) => de(x, MAX_SIGNATURE_CIPHERTEXT_BYTES))),
    contacts: f.contacts.map((r) => strictRecord(r, 'contato', deContact)),
    staff: Array.isArray(f.staff) ? f.staff.map((r) => strictRecord(r, 'equipe', deStaff)) : null,
    createdAt: f.createdAt,
  };
}

export function parseBackup(text: string): ParsedBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new InvalidBackupError('não é JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InvalidBackupError('formato desconhecido');
  const f = raw as Record<string, unknown>;
  if (f.format !== FORMAT) throw new InvalidBackupError('formato desconhecido');
  if (typeof f.version === 'number' && Number.isInteger(f.version) && f.version > BACKUP_VERSION) {
    throw new InvalidBackupError('versão mais nova; atualize o app');
  }
  if (f.version === 3) return parseV3(f);
  if (f.version !== 1 && f.version !== 2) throw new InvalidBackupError('formato desconhecido');
  const vault = f.vault;
  if (typeof vault !== 'object' || vault === null || Array.isArray(vault)) throw new InvalidBackupError('cofre ausente');
  const { salt, iterations, verifier, version: vaultVersion, wrapped, keyId } = vault as Record<string, unknown>;
  if (vaultVersion !== undefined && vaultVersion !== 1 && vaultVersion !== 2) throw new InvalidBackupError('cofre');
  const iterationsOk = checkIterations(iterations);
  if (typeof verifier !== 'object' || verifier === null || Array.isArray(verifier)) {
    throw new InvalidBackupError('verificador ausente');
  }
  const saltBytes = fromBase64(salt);
  if (saltBytes.length !== 16) throw new InvalidBackupError('salt');
  const { iv: verifierIv, data: verifierData } = verifier as Record<string, unknown>;
  const verifierIvBytes = fromBase64(verifierIv);
  if (verifierIvBytes.length !== 12) throw new InvalidBackupError('iv do verificador');
  const verifierDataBytes = fromBase64(verifierData);
  if (verifierDataBytes.length === 0) throw new InvalidBackupError('verificador vazio');
  if (!Array.isArray(f.packages) || !Array.isArray(f.signatures)) throw new InvalidBackupError('listas');
  if (f.version === 1 && 'contacts' in f) throw new InvalidBackupError('listas');
  if (f.version === 2) {
    if (!Array.isArray(f.contacts)) throw new InvalidBackupError('listas');
    if (f.contacts.length > MAX_BACKUP_CONTACTS) throw new InvalidBackupError('contatos demais');
  }
  if (f.createdAt !== undefined && (typeof f.createdAt !== 'string' || Number.isNaN(Date.parse(f.createdAt)))) {
    throw new InvalidBackupError('data');
  }
  const verifierBlob = { iv: verifierIvBytes, data: verifierDataBytes.buffer };
  let header: VaultHeader;
  if (vaultVersion === 2) {
    if (typeof wrapped !== 'object' || wrapped === null || Array.isArray(wrapped)) throw new InvalidBackupError('cofre');
    const w = wrapped as Record<string, unknown>;
    const wrappedIv = fromBase64(w.iv);
    const wrappedData = fromBase64(w.data);
    const keyIdBytes = fromBase64(keyId);
    if (wrappedIv.length !== 12 || wrappedData.length === 0 || keyIdBytes.length !== 16) throw new InvalidBackupError('cofre');
    header = {
      version: 2,
      salt: saltBytes,
      iterations: iterationsOk,
      wrapped: { iv: wrappedIv, data: wrappedData.buffer },
      keyId: keyIdBytes,
      verifier: verifierBlob,
    };
  } else {
    header = { version: 1, salt: saltBytes, iterations: iterationsOk, verifier: verifierBlob };
  }
  return {
    header,
    manifest: null,
    settings: f.settings ? de(f.settings) : null,
    packages: f.packages.map((r) => de(r)),
    signatures: f.signatures.map((r) => de(r)),
    contacts: f.version === 2 ? (f.contacts as unknown[]).map(deContact) : [],
    staff: null,
    createdAt: typeof f.createdAt === 'string' ? f.createdAt : '',
  };
}

function assertUniqueIds(records: StoredRecord[], what: string): void {
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new InvalidBackupError(`${what} repetidas`);
}

/** Conteúdo já decifrado e validado, na forma em que será recifrado com o cofre novo. */
interface VerifiedBackup {
  settings: Bytes | null;
  packages: { id: string; plain: Bytes }[];
  /** Só as assinaturas que alguma encomenda referencia. */
  signatures: { id: string; plain: Bytes }[];
  /** Só um contato por apartamento (o mais recente). */
  contacts: { id: string; plain: Bytes }[];
  staff: { id: string; plain: Bytes }[];
}

async function verifyManifest(key: CryptoKey, backup: ParsedBackup, wrap: (c: string) => string): Promise<void> {
  if (!backup.manifest) throw new InvalidBackupError('lista ausente');
  let m: unknown;
  try {
    m = JSON.parse(decoder.decode(await decryptBytes(key, backup.manifest, wrap(MANIFEST_CONTEXT))));
  } catch {
    throw new InvalidBackupError('lista corrompida');
  }
  const bad = () => new InvalidBackupError('lista corrompida');
  const o = asObject(m, 'lista corrompida');
  // `staff` no manifesto só vale se o arquivo traz a lista (e vice-versa): nada é acrescentado nem tirado sem ser notado.
  exactKeys(o, backup.staff ? ['createdAt', 'settings', 'packages', 'signatures', 'contacts', 'staff'] : ['createdAt', 'settings', 'packages', 'signatures', 'contacts'], 'lista corrompida');
  if (o.createdAt !== backup.createdAt || o.settings !== (backup.settings !== null)) throw bad();
  const same = (expected: unknown, records: StoredRecord[]) => {
    if (!Array.isArray(expected) || expected.length !== records.length) throw bad();
    const actual = records.map((r) => r.id).sort();
    if (!actual.every((id, i) => id === expected[i])) throw bad();
  };
  same(o.packages, backup.packages);
  same(o.signatures, backup.signatures);
  same(o.contacts, backup.contacts);
  if (backup.staff) same(o.staff, backup.staff);
}

/**
 * Decifra e valida tudo o que será gravado. Nenhuma transação aberta aqui: falhar não altera o aparelho.
 * `wrap`: contexto AAD do arquivo (v1/v2: o do aparelho; v3: com o prefixo "backup:v3:").
 */
async function verifyRecords(key: CryptoKey, backup: ParsedBackup, wrap: (c: string) => string): Promise<VerifiedBackup> {
  assertUniqueIds(backup.packages, 'encomendas');
  assertUniqueIds(backup.signatures, 'assinaturas');
  assertUniqueIds(backup.contacts, 'contatos');
  assertUniqueIds(backup.staff ?? [], 'equipe');
  if (backup.header.version === 3) await verifyManifest(key, backup, wrap);
  const referenced = new Set<string>();
  const packages: VerifiedBackup['packages'] = [];

  for (const r of backup.packages) {
    let plain: Bytes;
    let pkg: PackageRecord;
    try {
      plain = await decryptBytes(key, r, wrap(pkgContext(r.id)));
      pkg = parsePackage(JSON.parse(decoder.decode(plain)));
    } catch {
      throw new InvalidBackupError('encomenda corrompida');
    }
    if (pkg.id !== r.id) throw new InvalidBackupError('encomenda corrompida');
    if (pkg.signatureId !== undefined) referenced.add(pkg.signatureId);
    packages.push({ id: r.id, plain });
  }

  const available = new Set(backup.signatures.map((s) => s.id));
  for (const id of referenced) {
    if (!available.has(id)) throw new InvalidBackupError('assinatura ausente');
  }

  const signatures: VerifiedBackup['signatures'] = [];
  for (const s of backup.signatures) {
    let plain: Bytes;
    try {
      plain = await decryptBytes(key, s, wrap(sigContext(s.id)));
    } catch {
      throw new InvalidBackupError('assinatura corrompida');
    }
    if (referenced.has(s.id)) signatures.push({ id: s.id, plain });
  }

  let settings: Bytes | null = null;
  if (backup.settings) {
    try {
      settings = await decryptBytes(key, backup.settings, wrap(SETTINGS_CONTEXT));
      parseSettings(JSON.parse(decoder.decode(settings)), 'strict');
    } catch {
      throw new InvalidBackupError('ajustes corrompidos');
    }
  }

  const parsedContacts: ContactRecord[] = [];
  const contactPlain = new Map<string, Bytes>();
  for (const r of backup.contacts) {
    try {
      const plain = await decryptBytes(key, r, wrap(contactContext(r.id)));
      const c = parseContactRecord(JSON.parse(decoder.decode(plain)));
      if (c.id !== r.id) throw new Error('id');
      parsedContacts.push(c);
      contactPlain.set(r.id, plain);
    } catch {
      throw new InvalidBackupError('contato corrompido');
    }
  }
  const contacts = pickLatestPerUnit(parsedContacts).map((c) => ({ id: c.id, plain: contactPlain.get(c.id)! }));
  const parsedStaff: StaffRecord[] = [];
  const staff: VerifiedBackup['staff'] = [];
  for (const r of backup.staff ?? []) {
    try {
      const plain = await decryptBytes(key, r, wrap(staffContext(r.id)));
      const m = parseStaffRecord(JSON.parse(decoder.decode(plain)));
      if (m.id !== r.id) throw new Error('id');
      parsedStaff.push(m);
      staff.push({ id: r.id, plain });
    } catch {
      throw new InvalidBackupError('equipe corrompida');
    }
  }
  try {
    assertStaffList(parsedStaff);
  } catch {
    throw new InvalidBackupError('equipe corrompida');
  }
  return { settings, packages, signatures, contacts, staff };
}

/** Mudanças locais ainda não enviadas (`dirty` no store `sync`). Sem sincronização, sempre 0. */
export async function countUnsentChanges(db: Db): Promise<number> {
  let n = 0;
  for (const v of await db.getAll('sync')) if (v.dirty) n++;
  return n;
}

/** Registros do backup já recifrados com a chave do cofre novo, prontos para a transação. */
interface SealedBackup {
  packages: StoredRecord[];
  signatures: StoredRecord[];
  contacts: StoredRecord[];
  staff: StoredRecord[];
  settings: StoredRecord | null;
}

async function sealVerified(verified: VerifiedBackup, key: CryptoKey): Promise<SealedBackup> {
  const seal = async (r: { id: string; plain: Bytes }, context: string): Promise<StoredRecord> => ({
    id: r.id,
    ...(await encryptBytes(key, r.plain, context)),
  });
  return {
    packages: await Promise.all(verified.packages.map((r) => seal(r, pkgContext(r.id)))),
    signatures: await Promise.all(verified.signatures.map((r) => seal(r, sigContext(r.id)))),
    contacts: await Promise.all(verified.contacts.map((r) => seal(r, contactContext(r.id)))),
    staff: await Promise.all(verified.staff.map((r) => seal(r, staffContext(r.id)))),
    settings: verified.settings ? await seal({ id: SETTINGS_CONTEXT, plain: verified.settings }, SETTINGS_CONTEXT) : null,
  };
}

/** As lojas que a restauração apaga e regrava, na mesma transação. */
const RESTORE_STORES: StoreName[] = ['meta', 'packages', 'signatures', 'contacts', 'staff', 'sync'];

/**
 * Apaga tudo o que é do aparelho (inclusive a sincronização e a equipe de outro cofre) e grava o cofre novo com os dados do backup.
 * `keepLockout`: restauração de aparelho com cofre v4 preserva o bloqueio progressivo (`lockout`). Sem isso, quem tem um arquivo
 * de backup zeraria as tentativas de PIN erradas só restaurando. O cabeçalho e o canário são sempre regravados.
 */
function clearAndPut(
  tx: WriteTx,
  add: (op: Promise<unknown>) => void,
  vault: { header: VaultHeader | VaultHeaderV4 | VaultHeaderV2; epoch: StoredRecord | null },
  sealed: SealedBackup,
  keepLockout: boolean,
  loginIndex: LoginIndex | null = null,
): void {
  const meta = tx.objectStore('meta');
  if (keepLockout) {
    // Tudo do meta, menos os bloqueios ('approval-lockout' < 'lockout'); 'vault' e 'vault-epoch' caem na faixa e são regravados logo abaixo.
    add(meta.delete(IDBKeyRange.upperBound('approval-lockout', true)));
    add(meta.delete(IDBKeyRange.bound('approval-lockout', 'lockout', true, true)));
    add(meta.delete(IDBKeyRange.lowerBound('lockout', true)));
  } else {
    add(meta.clear()); // inclui `sync-config`: a sincronização do aparelho é desligada
  }
  add(tx.objectStore('sync').clear());
  add(tx.objectStore('staff').clear()); // equipe de outro cofre não pode sobrar
  add(tx.objectStore('contacts').clear()); // telefones de outro cofre não podem sobrar (backup v1 não os traz)
  add(tx.objectStore('packages').clear());
  add(tx.objectStore('signatures').clear());
  add(meta.put(vault.header, 'vault'));
  if (vault.epoch) add(meta.put(vault.epoch, VAULT_EPOCH_KEY));
  for (const r of sealed.packages) add(tx.objectStore('packages').put(r));
  for (const r of sealed.signatures) add(tx.objectStore('signatures').put(r));
  for (const r of sealed.contacts) add(tx.objectStore('contacts').put(r));
  for (const r of sealed.staff) add(tx.objectStore('staff').put(r));
  if (sealed.settings) add(meta.put(sealed.settings, 'settings'));
  // O índice de entrada é local (fora do backup): o meta foi apagado, então o novo sai da equipe restaurada, na mesma transação.
  if (loginIndex) writeLoginIndex(tx, add, loginIndex);
}

/** Abre e confere o backup (nada é gravado). O PIN do backup errado é um erro próprio, que não conta no bloqueio do aparelho. */
async function verifyBackupWithPin(backup: ParsedBackup, backupPin: string): Promise<VerifiedBackup> {
  const h = backup.header;
  try {
    return h.version === 3
      ? await verifyRecords(await openBackupKey(backupPin, h), backup, v3Context)
      : await verifyRecords((await openVault(backupPin, h)).data, backup, sameContext);
  } catch (e) {
    throw e instanceof WrongPinError ? new WrongBackupPinError() : e;
  }
}

/** Síndico do aparelho vazio (ID-058c): quem entra depois de restaurar. Só a fechadura dele é criada (nada de fechadura 0). */
export interface V4Restore {
  /** Usuário de entrada (normalizado aqui). Backup antigo sem usuário: é o síndico quem o define. */
  username: string;
  /** Senha do síndico: 12 ou mais caracteres e diferente da senha do backup. */
  password: string;
  /** Pessoa ativa do backup com papel síndico ou subsíndico. Sem ela nem `newStaffName`, procura pelo usuário. */
  staffId?: string;
  /** Cria a pessoa (papel síndico, número livre) na mesma transação. */
  newStaffName?: string;
}

/**
 * Síndicos e subsíndicos ativos da equipe do backup (confere a senha do backup; não grava nada). Para a tela escolher quem entra.
 * Custa uma derivação PBKDF2 do backup aqui e outra em `restoreBackup`: duas esperas, uma por passo da tela.
 */
export async function backupAdmins(backup: ParsedBackup, backupPin: string): Promise<StaffRecord[]> {
  const verified = await verifyBackupWithPin(backup, backupPin);
  return verified.staff
    .map((r) => parseStaffRecord(JSON.parse(decoder.decode(r.plain))))
    .filter((p) => p.active && lockKindForRole(p.role) === 'admin');
}

/**
 * Restaura substituindo todos os dados do aparelho.
 * Antes de apagar qualquer coisa, confere o PIN e decifra todos os registros:
 * se algo estiver corrompido, o aparelho continua intacto.
 * Sempre cria um cofre com M novo e recifra tudo com ele (o M do aparelho de origem nunca é reaproveitado).
 * Limpa também a sincronização (`sync` e `sync-config`), na mesma transação.
 * Assinaturas que nenhuma encomenda referencia não são gravadas.
 *
 * `opts.v4` (aparelho VAZIO, ID-058c): cria um cofre v4 só com a fechadura do síndico (administração, senha de 12+ caracteres,
 * diferente da senha do backup), sem fechadura 0. A pessoa é síndico/subsíndico ativo da equipe do backup, ou criada com papel
 * síndico (e usuário) na mesma transação; o usuário vai para a equipe, que passa por `rosterProblems` antes de gravar. O índice de
 * entrada e o canário `vault-epoch` saem na mesma transação. Devolve as chaves já amarradas à fechadura do síndico. Recusa se já
 * existe cofre (de qualquer versão): aparelho com cofre v4 restaura por `restoreIntoLocked`.
 */
export async function restoreBackup(
  db: Db,
  backup: ParsedBackup,
  pin: string,
  coord: TabCoordinator = browserCoordinator(),
  opts: { v4?: V4Restore } = {},
): Promise<VaultKeys> {
  // Restaurar apagaria M′ (e o código novo anotado) de uma troca de chave em andamento: recusa antes de qualquer trabalho.
  if (await hasPendingRotation(db)) throw new UserError(ROTATION_PENDING_RESTORE_TEXT);
  // R3: um aparelho que já foi v4 (marcador local) nunca volta a v2, nem por restauração.
  if (!opts.v4 && vaultV4MarkerEpoch() !== null) throw new VaultTamperedError();
  // Senha do síndico: confere antes de qualquer derivação lenta (não conta tentativa nenhuma).
  let sindicoUser = '';
  if (opts.v4) {
    sindicoUser = parseUsername(opts.v4.username);
    const invalid = validateNewPassword(opts.v4.password, { admin: true, username: sindicoUser });
    if (invalid) throw new UserError(invalid);
    if (samePassword(opts.v4.password, pin)) throw new UserError('A senha do síndico precisa ser diferente da senha do backup.');
  }
  const h = backup.header;
  const verified =
    h.version === 3
      ? await verifyRecords(await openBackupKey(pin, h), backup, v3Context)
      : await verifyRecords((await openVault(pin, h)).data, backup, sameContext);

  let loginIndex: LoginIndex | null = null;
  let next: Awaited<ReturnType<typeof createVault>> | Awaited<ReturnType<typeof createLockedVault>>;
  if (opts.v4) {
    const people = verified.staff.map((r) => parseStaffRecord(JSON.parse(decoder.decode(r.plain))));
    const plan = planAdminPerson(
      people,
      { ...(opts.v4.newStaffName !== undefined ? { name: opts.v4.newStaffName } : { staffId: opts.v4.staffId }), username: sindicoUser },
      { roles: ['sindico', 'subsindico'], now: new Date().toISOString(), newId: () => crypto.randomUUID() },
    );
    const vault = await createLockedVault(plan.record.number, opts.v4.password, { baseEpoch: newVaultBaseEpoch() });
    next = vault;
    // A pessoa nova (ou com usuário definido agora) entra na lista que será recifrada, junto com o cofre.
    verified.staff = [...verified.staff.filter((r) => r.id !== plan.record.id), { id: plan.record.id, plain: new TextEncoder().encode(JSON.stringify(plan.record)) }];
    loginIndex = await buildLoginIndex(indexPeople(plan.staff, vault.header));
  } else {
    next = await createVault(pin);
  }
  const epoch = next.header.version === 4 ? await sealVaultEpoch(next.keys.data, next.header) : null;
  const sealed = await sealVerified(verified, next.keys.data);

  // Derivação e verificação (lentas) ficaram fora; só a gravação fica na trava entre abas.
  await coord.withWriteLock(async () => {
    if (await hasPendingRotation(db)) throw new UserError(ROTATION_PENDING_RESTORE_TEXT); // outra janela preparou no meio
    await atomicWrite(db, RESTORE_STORES, (tx, add) => clearAndPut(tx, add, { header: next.header, epoch }, sealed, false, loginIndex), {
      // Fail-closed: o caminho v2 grava um cofre v2 e, com cofre v4 gravado, nunca rebaixa (R3). O v4 só entra em aparelho vazio.
      accept: opts.v4 ? (cur) => !cur : (cur) => !cur || cur.version !== 4,
      reject: () => new UserError(V4_RESTORE_TEXT),
      // Cofre v2 com canário `vault-epoch` gravado é rebaixamento (R3), mesmo sem o marcador local.
      ...(!opts.v4 && {
        snapshot: {
          stores: [],
          metaKeys: [VAULT_EPOCH_KEY],
          accept: (data: Record<string, StoredRecord[]>) => !data.meta?.length,
          reject: () => new VaultTamperedError(),
        },
      }),
    });
  });
  if (next.header.version === 4) markVaultV4(next.header.epoch);
  coord.announce('restored');
  return next.header.version === 4 ? bindNewLock(next.keys, next.header) : next.keys;
}

/**
 * Restaura num aparelho que JÁ tem cofre v4 (R3). Só quem tem fechadura de administração restaura: `number` e `pin` são os do
 * aparelho. Ordem, parando no primeiro problema sem apagar nada:
 * 1. confere o backup com o PIN dele (`WrongBackupPinError` se não abre; não conta no bloqueio do aparelho). Vem ANTES da
 *    administração porque não depende do cofre do aparelho e, sendo trabalho de quem tem o arquivo, não deve gastar tentativa de PIN;
 * 2. administração (`withAdmin`): PIN errado conta; cabeçalho reposto ou canário que não bate (`VaultKeyMismatchError`) recusam;
 * 3. R10 (`assertCanChangeMaster`) e uma transação só, conferida contra o cabeçalho que autenticou.
 * Sempre M NOVO: `rewrapAllLocks` mantendo TODAS as fechaduras (mesma lista, mesmos PINs), então o M do aparelho antigo, o de
 * backups e o de cabeçalhos guardados deixam de abrir os dados novos. Os dados são recifrados com o M novo, e o canário
 * `vault-epoch` é regravado junto. Apaga dados e marcas auxiliares (equipe, telefones, `sync`, `sync-config`...), preservando
 * `lockout` (ver `clearAndPut`). Se o aparelho sincronizava, a configuração some: ele sai do condomínio já com M próprio, sem
 * precisar de `master-renewal`. Devolve as chaves novas, amarradas à fechadura `number`.
 */
export async function restoreIntoLocked(
  db: Db,
  backup: ParsedBackup,
  backupPin: string,
  admin: { number: number; pin: string; username?: string },
  coord: TabCoordinator = browserCoordinator(),
): Promise<VaultKeys> {
  if (await hasPendingRotation(db)) throw new UserError(ROTATION_PENDING_RESTORE_TEXT);
  const verified = await verifyBackupWithPin(backup, backupPin);
  const people = verified.staff.map((r) => parseStaffRecord(JSON.parse(decoder.decode(r.plain))));
  if (admin.number >= 1) {
    // Fechadura de pessoa (1 a 99) só abre sessão se a equipe tiver essa pessoa ativa. Um backup sem ela deixaria quem restaura
    // sem poder entrar depois de apagar tudo: recusa antes de apagar.
    if (!people.some((m) => m.active && m.number === admin.number)) {
      throw new UserError('Este backup não tem o seu número na equipe. Use um backup mais recente.');
    }
  }
  const keys = await withAdmin(
    db,
    admin.number,
    admin.pin,
    async (access, header, bind) => {
      // Antes de apagar qualquer coisa: toda fechadura pessoal mantida precisa ter pessoa ativa com usuário no backup (senão ela
      // ficaria sem poder entrar), e o administrador que restaura precisa ser, no backup, o usuário que digitou (número reutilizado).
      const kept = header.locks.filter((l) => l.number >= 1).map((l) => l.number);
      if (kept.some((n) => !people.some((p) => p.active && p.number === n && p.username !== undefined))) throw new UserError(RESTORE_USERS_TEXT);
      if (admin.number >= 1 && admin.username !== undefined) {
        const me = people.find((p) => p.active && p.number === admin.number);
        if (!me || me.username !== normalizeUsername(admin.username.trim())) throw new UserError(RESTORE_USERS_TEXT);
      }
      // Dono ATUAL de cada fechadura pessoal mantida: se tem outro usuário que o do backup, o backup é de outra identidade.
      const master = await crypto.subtle.importKey('raw', access.m, 'HKDF', false, ['deriveKey', 'deriveBits']);
      const current = (await decryptStaffLenient((await deriveUseKeys(master)).data, (await db.getAll('staff')) as StoredRecord[])).records;
      for (const n of kept) {
        const owner = current.find((p) => p.active && p.number === n);
        const incoming = people.find((p) => p.active && p.number === n);
        if (owner?.username !== undefined && owner.username !== incoming?.username) throw new UserError(RESTORE_USERS_TEXT);
      }
      assertCanChangeMaster(header);
      // D10 (ID-058d): quem tem fechadura neste aparelho mantém o registro ATUAL (nome, papel, usuário); a pessoa do backup no mesmo
      // número é descartada. A equipe que sobra precisa casar com as fechaduras (papel x administração) ANTES de apagar qualquer coisa.
      // Sem registro atual legível (ou sem usuário nele), vale o do backup (já conferido acima); nunca os dois.
      const owners: StaffRecord[] = [];
      for (const n of kept) {
        const owner = current.find((p) => p.active && p.number === n);
        const incoming = people.find((p) => p.active && p.number === n);
        if (owner) owners.push(owner.username === undefined && incoming?.username !== undefined ? { ...owner, username: incoming.username } : owner);
        else if (incoming) owners.push(incoming);
        else throw new UserError(RESTORE_USERS_TEXT);
      }
      const ownerIds = new Set(owners.map((o) => o.id));
      const merged = [...people.filter((p) => !ownerIds.has(p.id) && !(p.active && kept.includes(p.number))), ...owners];
      try {
        assertStaffList(merged);
      } catch {
        throw new UserError(RESTORE_USERS_TEXT);
      }
      const roster = rosterProblems(merged, lockInfoOf(header));
      if (roster.length > 0) throw new UserError(roster[0]!);
      const original = new Map(verified.staff.map((r, i) => [people[i]!, r.plain] as const));
      const sealedStaff = merged.map((p) => ({ id: p.id, plain: original.get(p) ?? new TextEncoder().encode(JSON.stringify(p)) }));
      const m = randomBytes(MASTER_BYTES);
      let next: Awaited<ReturnType<typeof rewrapAllLocks>>;
      try {
        next = await rewrapAllLocks(header, access, m, { keep: header.locks.map((l) => l.number) });
      } finally {
        m.fill(0);
      }
      const sealed = await sealVerified({ ...verified, staff: sealedStaff }, next.keys.data);
      const epoch = await sealVaultEpoch(next.keys.data, next.header);
      // Só quem tem fechadura e usuário entra no índice (backup sem usuário: sem índice, vale o modo degradado).
      const entries = indexPeople(merged, next.header);
      let loginIndex: LoginIndex | null = null;
      try {
        loginIndex = entries.length > 0 ? await buildLoginIndex(entries) : null;
      } catch (e) {
        if (!(e instanceof UserError)) throw e; // equipe do backup inconsistente: restaura sem índice
      }
      await coord.withWriteLock(async () => {
        if (await hasPendingRotation(db)) throw new UserError(ROTATION_PENDING_RESTORE_TEXT);
        await atomicWrite(db, RESTORE_STORES, (tx, add) => clearAndPut(tx, add, { header: next.header, epoch }, sealed, true, loginIndex), {
          accept: (cur) => !!cur && sameStoredHeader(cur, header),
          reject: () => new VaultChangedError(),
        });
      });
      markVaultV4(next.header.epoch);
      return bind(next.keys);
    },
    coord,
  );
  coord.announce('restored');
  return keys;
}
