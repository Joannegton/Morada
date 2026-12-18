import { UserError } from '../errors';
import { decryptBytes, decryptJson, openVault, type Bytes, type VaultHeader } from '../crypto/vault';
import { parsePackage } from '../domain/package-parse';
import { parseSettings } from '../domain/settings';
import type { PackageRecord } from '../domain/types';
import { pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import type { Db, StoredRecord } from './database';

/**
 * Backup = cópia dos registros JÁ CIFRADOS + cabeçalho do cofre.
 * O arquivo sozinho não revela nada; para restaurar é preciso o PIN da época do backup.
 */

const FORMAT = 'portaria-encomendas-backup';
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

interface SerializedRecord {
  id: string;
  iv: string;
  data: string;
}

interface BackupFile {
  format: typeof FORMAT;
  version: 1;
  createdAt: string;
  vault: { version: 1; salt: string; iterations: number; verifier: { iv: string; data: string } };
  settings: SerializedRecord | null;
  packages: SerializedRecord[];
  signatures: SerializedRecord[];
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

function fromBase64(text: unknown): Bytes {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new InvalidBackupError('base64');
  const binary = atob(text);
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
  const ivBytes = fromBase64(iv);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  return { id, iv: ivBytes, data: fromBase64(data).buffer };
}

export async function exportBackup(db: Db): Promise<Blob> {
  const header = (await db.get('meta', 'vault')) as VaultHeader | undefined;
  if (!header) throw new UserError('Nada para exportar.');
  const settings = (await db.get('meta', 'settings')) as StoredRecord | undefined;
  const file: BackupFile = {
    format: FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    vault: {
      version: 1,
      salt: toBase64(header.salt),
      iterations: header.iterations,
      verifier: { iv: toBase64(header.verifier.iv), data: toBase64(new Uint8Array(header.verifier.data)) },
    },
    settings: settings ? ser(settings) : null,
    packages: (await db.getAll('packages')).map(ser),
    signatures: (await db.getAll('signatures')).map(ser),
  };
  return new Blob([JSON.stringify(file)], { type: 'application/json' });
}

export interface ParsedBackup {
  header: VaultHeader;
  settings: StoredRecord | null;
  packages: StoredRecord[];
  signatures: StoredRecord[];
  createdAt: string;
}

export function parseBackup(text: string): ParsedBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new InvalidBackupError('não é JSON');
  }
  const f = raw as Partial<BackupFile>;
  if (f?.format !== FORMAT || f.version !== 1 || !f.vault) throw new InvalidBackupError('formato desconhecido');
  const { salt, iterations, verifier } = f.vault;
  if (typeof iterations !== 'number' || iterations < 100_000 || iterations > 10_000_000) {
    throw new InvalidBackupError('iterações');
  }
  if (!Array.isArray(f.packages) || !Array.isArray(f.signatures)) throw new InvalidBackupError('listas');
  return {
    header: {
      version: 1,
      salt: fromBase64(salt),
      iterations,
      verifier: { iv: fromBase64(verifier.iv), data: fromBase64(verifier.data).buffer },
    },
    settings: f.settings ? de(f.settings) : null,
    packages: f.packages.map(de),
    signatures: f.signatures.map(de),
    createdAt: typeof f.createdAt === 'string' ? f.createdAt : '',
  };
}

function assertUniqueIds(records: StoredRecord[], what: string): void {
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new InvalidBackupError(`${what} repetidas`);
}

/**
 * Decifra e valida tudo o que será gravado. Nenhuma transação aberta aqui: falhar não altera o aparelho.
 * Devolve os ids de assinatura referenciados por alguma encomenda.
 */
async function verifyRecords(key: CryptoKey, backup: ParsedBackup): Promise<Set<string>> {
  assertUniqueIds(backup.packages, 'encomendas');
  assertUniqueIds(backup.signatures, 'assinaturas');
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
  return referenced;
}

/**
 * Restaura substituindo todos os dados do aparelho.
 * Antes de apagar qualquer coisa, confere o PIN e decifra todos os registros:
 * se algo estiver corrompido, o aparelho continua intacto.
 * Assinaturas que nenhuma encomenda referencia não são gravadas.
 */
export async function restoreBackup(db: Db, backup: ParsedBackup, pin: string): Promise<CryptoKey> {
  const key = await openVault(pin, backup.header);
  const referenced = await verifyRecords(key, backup);
  const signatures = backup.signatures.filter((s) => referenced.has(s.id));

  const tx = db.transaction(['meta', 'packages', 'signatures'], 'readwrite');
  const meta = tx.objectStore('meta');
  const ops: Promise<unknown>[] = [
    meta.clear(),
    tx.objectStore('packages').clear(),
    tx.objectStore('signatures').clear(),
    meta.put(backup.header, 'vault'),
    ...backup.packages.map((r) => tx.objectStore('packages').put(r)),
    ...signatures.map((r) => tx.objectStore('signatures').put(r)),
  ];
  if (backup.settings) ops.push(meta.put(backup.settings, 'settings'));
  await Promise.all([...ops, tx.done]);
  return key;
}
