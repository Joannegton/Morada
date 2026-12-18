import { UserError } from '../errors';
import { decryptBytes, decryptJson, openVault, type Bytes, type VaultHeader } from '../crypto/vault';
import { parsePackage } from '../domain/package-parse';
import { parseSettings } from '../domain/settings';
import type { PackageRecord } from '../domain/types';
import { pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import { atomicWrite } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, StoredRecord } from './database';

/**
 * Backup = cópia dos registros JÁ CIFRADOS + cabeçalho do cofre.
 * O arquivo sozinho não revela nada; para restaurar é preciso o PIN da época do backup.
 */

const FORMAT = 'portaria-encomendas-backup';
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
  const ivBytes = fromBase64(iv);
  if (ivBytes.length !== 12) throw new InvalidBackupError('iv');
  return { id, iv: ivBytes, data: fromBase64(data).buffer };
}

export async function exportBackup(db: Db): Promise<Blob> {
  // Retrato único: uma transação só, para nunca misturar dados de antes e depois de uma troca de PIN.
  const tx = db.transaction(['meta', 'packages', 'signatures'], 'readonly');
  const [header, settings, packages, signatures] = await Promise.all([
    tx.objectStore('meta').get('vault') as Promise<VaultHeader | undefined>,
    tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
    tx.objectStore('packages').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.done,
  ]).then(([h, s, p, g]) => [h, s, p, g] as const);
  if (!header) throw new UserError('Nada para exportar.');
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
    packages: packages.map(ser),
    signatures: signatures.map(ser),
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
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InvalidBackupError('formato desconhecido');
  const f = raw as Record<string, unknown>;
  if (f.format !== FORMAT || f.version !== 1) throw new InvalidBackupError('formato desconhecido');
  const vault = f.vault;
  if (typeof vault !== 'object' || vault === null || Array.isArray(vault)) throw new InvalidBackupError('cofre ausente');
  const { salt, iterations, verifier } = vault as Record<string, unknown>;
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
  if (f.createdAt !== undefined && (typeof f.createdAt !== 'string' || Number.isNaN(Date.parse(f.createdAt)))) {
    throw new InvalidBackupError('data');
  }
  return {
    header: {
      version: 1,
      salt: saltBytes,
      iterations,
      verifier: { iv: verifierIvBytes, data: verifierDataBytes.buffer },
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
export async function restoreBackup(
  db: Db,
  backup: ParsedBackup,
  pin: string,
  coord: TabCoordinator = browserCoordinator(),
): Promise<CryptoKey> {
  const key = await openVault(pin, backup.header);
  const referenced = await verifyRecords(key, backup);
  const signatures = backup.signatures.filter((s) => referenced.has(s.id));

  // Derivação e verificação (lentas) ficaram fora; só a gravação fica na trava entre abas.
  await coord.withWriteLock(() =>
    atomicWrite(db, ['meta', 'packages', 'signatures', 'contacts'], (tx, add) => {
      const meta = tx.objectStore('meta');
      add(meta.clear());
      add(tx.objectStore('contacts').clear()); // telefones de outro cofre não podem sobrar (backup v1 não os traz)
      add(tx.objectStore('packages').clear());
      add(tx.objectStore('signatures').clear());
      add(meta.put(backup.header, 'vault'));
      for (const r of backup.packages) add(tx.objectStore('packages').put(r));
      for (const r of signatures) add(tx.objectStore('signatures').put(r));
      if (backup.settings) add(meta.put(backup.settings, 'settings'));
    }),
  );
  coord.announce('restored');
  return key;
}
