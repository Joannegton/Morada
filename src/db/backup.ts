import { UserError } from '../errors';
import { decryptBytes, decryptJson, encryptJson, openVault, type Bytes, type VaultHeader, type VaultKeys } from '../crypto/vault';
import { parseContactRecord, pickLatestPerUnit } from '../domain/contacts';
import { parsePackage } from '../domain/package-parse';
import { parseSettings } from '../domain/settings';
import type { ContactRecord } from '../domain/contacts';
import type { PackageRecord } from '../domain/types';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import { atomicWrite } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, StoredRecord } from './database';
import type { UnreadableRecord } from './rekey';

/**
 * Backup = cópia dos registros JÁ CIFRADOS + cabeçalho do cofre.
 * O arquivo sozinho não revela nada; para restaurar é preciso o PIN da época do backup.
 */

const FORMAT = 'portaria-encomendas-backup';
export const BACKUP_VERSION = 2;
export const MAX_BACKUP_CONTACTS = 5000;
export const MAX_CONTACT_CIPHERTEXT_BYTES = 2048;
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
// O aparelho herda as iterações do arquivo ao restaurar. O app sempre gravou 600k; não usar
// KDF_ITERATIONS direto para não rejeitar backups antigos se o padrão subir no futuro.
export const MIN_BACKUP_ITERATIONS = 600_000;
export const MAX_BACKUP_ITERATIONS = 2_000_000;

interface SerializedRecord {
  id: string;
  iv: string;
  data: string;
}

type SerializedBlob = { iv: string; data: string };
type SerializedVault =
  | { version: 1; salt: string; iterations: number; verifier: SerializedBlob }
  | { version: 2; salt: string; iterations: number; verifier: SerializedBlob; wrapped: SerializedBlob; keyId: string };

interface BackupFile {
  format: typeof FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  /** v1: arquivos antigos. v2: cofre com M embrulhado pelo PIN (o formato v3, sem M, é o ID-031). */
  vault: SerializedVault;
  settings: SerializedRecord | null;
  packages: SerializedRecord[];
  signatures: SerializedRecord[];
  contacts: SerializedRecord[];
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
  return out;
}

const ser = (r: StoredRecord): SerializedRecord => ({
  id: r.id,
  iv: toBase64(r.iv),
  data: toBase64(new Uint8Array(r.data)),
});

function de(r: unknown): StoredRecord {
  if (typeof r !== 'object' || r === null) throw new InvalidBackupError('registro');
  const { id, iv, data } = r as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new InvalidBackupError('id');
  const ivBytes = fromBase64(iv, 12);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  return { id, iv: ivBytes, data: fromBase64(data).buffer };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

const serBlob = (b: { iv: Uint8Array; data: ArrayBuffer }): SerializedBlob => ({
  iv: toBase64(b.iv),
  data: toBase64(new Uint8Array(b.data)),
});

function serVault(h: VaultHeader): SerializedVault {
  const base = { salt: toBase64(h.salt), iterations: h.iterations, verifier: serBlob(h.verifier) };
  if (h.version === 1) return { version: 1, ...base };
  return { version: 2, ...base, wrapped: serBlob(h.wrapped), keyId: toBase64(h.keyId) };
}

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

/**
 * `key`: com a chave de dados, o conjunto exportado passa pela MESMA verificação da restauração (sem gravar) antes
 * de sair; se algo não decifra ou não valida, recusa em vez de gerar um arquivo que não restaura.
 * Sem a chave, exporta tudo como está (sem verificar).
 */
export async function exportBackup(db: Db, key?: CryptoKey): Promise<Blob> {
  // Retrato único: uma transação só, para nunca misturar dados de antes e depois de uma troca de PIN.
  const tx = db.transaction(['meta', 'packages', 'signatures', 'contacts'], 'readonly');
  const [header, settings, packages, signatures, contacts] = await Promise.all([
    tx.objectStore('meta').get('vault') as Promise<VaultHeader | undefined>,
    tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
    tx.objectStore('packages').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.objectStore('contacts').getAll(),
    tx.done,
  ]).then(([h, s, p, g, c]) => [h, s, p, g, c] as const);
  if (!header) throw new UserError('Nada para exportar.');
  // Com a chave: os ajustes saem normalizados (leitura tolerante), para passarem na validação estrita da restauração.
  let exportedSettings = settings;
  if (key && settings) {
    try {
      const normalized = parseSettings(await decryptJson<unknown>(key, settings, SETTINGS_CONTEXT), 'lenient');
      exportedSettings = { id: settings.id, ...(await encryptJson(key, normalized, SETTINGS_CONTEXT)) };
    } catch {
      // não decifra: a verificação abaixo recusa o backup
    }
  }
  const file: BackupFile = {
    format: FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    vault: serVault(header),
    settings: exportedSettings ? ser(exportedSettings) : null,
    packages: packages.map(ser),
    signatures: signatures.map(ser),
    contacts: contacts.map(ser),
  };
  const text = JSON.stringify(file);
  if (key) {
    try {
      await verifyRecords(key, parseBackup(text));
    } catch {
      throw new UserError('Há registros corrompidos. Use Reparar em Ajustes antes de baixar o backup.');
    }
  }
  return new Blob([text], { type: 'application/json' });
}

export interface ParsedBackup {
  header: VaultHeader;
  settings: StoredRecord | null;
  packages: StoredRecord[];
  signatures: StoredRecord[];
  contacts: StoredRecord[];
  createdAt: string;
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
  if (f.version !== 1 && f.version !== BACKUP_VERSION) throw new InvalidBackupError('formato desconhecido');
  const vault = f.vault;
  if (typeof vault !== 'object' || vault === null || Array.isArray(vault)) throw new InvalidBackupError('cofre ausente');
  const { salt, iterations, verifier, version: vaultVersion, wrapped, keyId } = vault as Record<string, unknown>;
  if (vaultVersion !== undefined && vaultVersion !== 1 && vaultVersion !== 2) throw new InvalidBackupError('cofre');
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < MIN_BACKUP_ITERATIONS ||
    iterations > MAX_BACKUP_ITERATIONS
  ) {
    throw new InvalidBackupError('iterações');
  }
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
  if (f.version === BACKUP_VERSION) {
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
      iterations,
      wrapped: { iv: wrappedIv, data: wrappedData.buffer },
      keyId: keyIdBytes,
      verifier: verifierBlob,
    };
  } else {
    header = { version: 1, salt: saltBytes, iterations, verifier: verifierBlob };
  }
  return {
    header,
    settings: f.settings ? de(f.settings) : null,
    packages: f.packages.map(de),
    signatures: f.signatures.map(de),
    contacts: f.version === BACKUP_VERSION ? (f.contacts as unknown[]).map(deContact) : [],
    createdAt: typeof f.createdAt === 'string' ? f.createdAt : '',
  };
}

function assertUniqueIds(records: StoredRecord[], what: string): void {
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new InvalidBackupError(`${what} repetidas`);
}

/**
 * Decifra e valida tudo o que será gravado. Nenhuma transação aberta aqui: falhar não altera o aparelho.
 * Devolve os ids de assinatura referenciados por alguma encomenda e os contatos a manter (um por apartamento).
 */
interface VerifiedBackup {
  referenced: Set<string>;
  keptContactIds: Set<string>;
}

async function verifyRecords(key: CryptoKey, backup: ParsedBackup): Promise<VerifiedBackup> {
  assertUniqueIds(backup.packages, 'encomendas');
  assertUniqueIds(backup.signatures, 'assinaturas');
  assertUniqueIds(backup.contacts, 'contatos');
  const referenced = new Set<string>();

  for (const r of backup.packages) {
    let p: unknown;
    try {
      p = await decryptJson<unknown>(key, r, pkgContext(r.id));
    } catch {
      throw new InvalidBackupError('encomenda corrompida');
    }
    let pkg: PackageRecord;
    try {
      pkg = parsePackage(p);
    } catch {
      throw new InvalidBackupError('encomenda corrompida');
    }
    if (pkg.id !== r.id) throw new InvalidBackupError('encomenda corrompida');
    if (pkg.signatureId !== undefined) referenced.add(pkg.signatureId);
  }

  const available = new Set(backup.signatures.map((s) => s.id));
  for (const id of referenced) {
    if (!available.has(id)) throw new InvalidBackupError('assinatura ausente');
  }

  for (const s of backup.signatures) {
    try {
      await decryptBytes(key, s, sigContext(s.id));
    } catch {
      throw new InvalidBackupError('assinatura corrompida');
    }
  }

  if (backup.settings) {
    try {
      parseSettings(await decryptJson<unknown>(key, backup.settings, SETTINGS_CONTEXT), 'strict');
    } catch {
      throw new InvalidBackupError('ajustes corrompidos');
    }
  }

  const parsedContacts: ContactRecord[] = [];
  for (const r of backup.contacts) {
    try {
      const c = parseContactRecord(await decryptJson<unknown>(key, r, contactContext(r.id)));
      if (c.id !== r.id) throw new Error('id');
      parsedContacts.push(c);
    } catch {
      throw new InvalidBackupError('contato corrompido');
    }
  }
  const keptContactIds = new Set(pickLatestPerUnit(parsedContacts).map((c) => c.id));
  return { referenced, keptContactIds };
}

/**
 * Restaura substituindo todos os dados do aparelho.
 * Antes de apagar qualquer coisa, confere o PIN e decifra todos os registros:
 * se algo estiver corrompido, o aparelho continua intacto.
 * Assinaturas que nenhuma encomenda referencia não são gravadas.
 */
export async function restoreBackup(
  db: Db,
  backup: ParsedBackup,
  pin: string,
  coord: TabCoordinator = browserCoordinator(),
): Promise<VaultKeys> {
  const keys = await openVault(pin, backup.header);
  const { referenced, keptContactIds } = await verifyRecords(keys.data, backup);
  const signatures = backup.signatures.filter((s) => referenced.has(s.id));
  const contacts = backup.contacts.filter((c) => keptContactIds.has(c.id));

  // Derivação e verificação (lentas) ficaram fora; só a gravação fica na trava entre abas.
  await coord.withWriteLock(() =>
    atomicWrite(db, ['meta', 'packages', 'signatures', 'contacts', 'sync'], (tx, add) => {
      const meta = tx.objectStore('meta');
      add(meta.clear());
      add(tx.objectStore('sync').clear());
      add(tx.objectStore('contacts').clear()); // telefones de outro cofre não podem sobrar (backup v1 não os traz)
      add(tx.objectStore('packages').clear());
      add(tx.objectStore('signatures').clear());
      add(meta.put(backup.header, 'vault'));
      for (const r of backup.packages) add(tx.objectStore('packages').put(r));
      for (const r of signatures) add(tx.objectStore('signatures').put(r));
      for (const r of contacts) add(tx.objectStore('contacts').put(r));
      if (backup.settings) add(meta.put(backup.settings, 'settings'));
    }),
  );
  coord.announce('restored');
  return keys;
}
