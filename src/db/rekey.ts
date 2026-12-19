import { UserError } from '../errors';
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  sameVaultHeader,
  type Bytes,
  type VaultHeader,
  type VaultHeaderV2,
  type VaultKeys,
} from '../crypto/vault';
import { parseContactRecord, type ContactRecord } from '../domain/contacts';
import { parseSettings } from '../domain/settings';
import { DEFAULT_SETTINGS, type PackageRecord, type Settings } from '../domain/types';
import { atomicWrite } from './atomic';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import type { Db, StoredRecord } from './database';

/**
 * Máquina de recifragem: lê tudo com a chave antiga, cifra com a chave nova e grava o cabeçalho novo
 * na MESMA transação (tudo ou nada). Serve à migração v1 -> v2, ao Reparar e ao "M local novo".
 * A troca de PIN do cofre v2 não usa isto: ela só reembrulha M e não toca nos registros.
 * Quem chama garante a trava de escrita entre abas.
 */

export type UnreadableStore = 'packages' | 'signatures' | 'contacts' | 'settings';

/** Registro que não decifra (ou não valida), guardado como está no banco. */
export interface UnreadableRecord {
  store: UnreadableStore;
  record: StoredRecord;
}

/** Há encomendas, assinaturas ou ajustes ilegíveis e a operação não foi autorizada a descartá-los. */
export class UnreadableRecordsError extends UserError {
  constructor(public readonly records: UnreadableRecord[]) {
    super(`Há ${records.length} registros corrompidos.`);
    this.name = 'UnreadableRecordsError';
  }
}

/** Interno: algo mudou no banco entre a leitura e o commit. */
class ChangedWhileRekeying extends Error {}

/** Identifica o conteúdo cifrado (id + IV: cada gravação usa IV novo) para detectar mudança. */
export function fingerprint(records: StoredRecord[]): string {
  return records
    .map((r) => `${r.id}:${Array.from(r.iv, (b) => b.toString(16).padStart(2, '0')).join('')}`)
    .sort()
    .join(',');
}

/** Decifra e valida os contatos; o que não decifra, não valida ou tem id diferente da chave do store vai em `unreadable`. */
export async function decryptContactsLenient(
  key: CryptoKey,
  stored: StoredRecord[],
): Promise<{ records: ContactRecord[]; unreadable: StoredRecord[] }> {
  const records: ContactRecord[] = [];
  const unreadable: StoredRecord[] = [];
  for (const r of stored) {
    try {
      const record = parseContactRecord(await decryptJson<unknown>(key, r, contactContext(r.id)));
      if (record.id !== r.id) throw new UserError('Contato inválido: id.');
      records.push(record);
    } catch {
      unreadable.push(r);
    }
  }
  return { records, unreadable };
}

interface Scan {
  rawPackages: StoredRecord[];
  rawSignatures: StoredRecord[];
  rawContacts: StoredRecord[];
  rawSettings: StoredRecord | undefined;
  packages: PackageRecord[];
  signatures: { id: string; bytes: Bytes }[];
  contacts: ContactRecord[];
  settings: Settings | null; // null: não existe ou ilegível
  unreadable: UnreadableRecord[];
}

/** Retrato único do banco (uma transação) decifrado com `key`; o que não decifra vai em `unreadable`. */
async function scan(db: Db, key: CryptoKey): Promise<Scan> {
  const tx = db.transaction(['meta', 'packages', 'signatures', 'contacts'], 'readonly');
  const [rawSettings, rawPackages, rawSignatures, rawContacts] = await Promise.all([
    tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
    tx.objectStore('packages').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.objectStore('contacts').getAll(),
    tx.done,
  ]).then(([s, p, g, c]) => [s, p, g, c] as const);

  const unreadable: UnreadableRecord[] = [];
  const packages: PackageRecord[] = [];
  for (const r of rawPackages) {
    try {
      packages.push(await decryptJson<PackageRecord>(key, r, pkgContext(r.id)));
    } catch {
      unreadable.push({ store: 'packages', record: r });
    }
  }
  const signatures: Scan['signatures'] = [];
  for (const r of rawSignatures) {
    try {
      signatures.push({ id: r.id, bytes: await decryptBytes(key, r, sigContext(r.id)) });
    } catch {
      unreadable.push({ store: 'signatures', record: r });
    }
  }
  const { records: contacts, unreadable: badContacts } = await decryptContactsLenient(key, rawContacts);
  for (const r of badContacts) unreadable.push({ store: 'contacts', record: r });
  let settings: Settings | null = null;
  if (rawSettings) {
    try {
      settings = parseSettings(await decryptJson<unknown>(key, rawSettings, SETTINGS_CONTEXT), 'lenient');
    } catch {
      unreadable.push({ store: 'settings', record: rawSettings });
    }
  }
  return { rawPackages, rawSignatures, rawContacts, rawSettings, packages, signatures, contacts, settings, unreadable };
}

/** Todos os registros ilegíveis com `key` (inclusive telefones), como estão no banco. */
export async function scanUnreadable(db: Db, key: CryptoKey): Promise<UnreadableRecord[]> {
  return (await scan(db, key)).unreadable;
}

export interface RekeyArgs {
  db: Db;
  oldKey: CryptoKey;
  /** Cabeçalho que o banco deve ter agora (conferido byte a byte dentro da transação). */
  expected: VaultHeader;
  next: { header: VaultHeaderV2; keys: VaultKeys };
  /**
   * false: encomenda, assinatura ou ajustes ilegíveis abortam com UnreadableRecordsError (nada é gravado).
   * true: são descartados (Reparar). Telefones ilegíveis são sempre descartados e contados.
   */
  dropUnreadable: boolean;
  /** Erro para quando o cabeçalho do banco já não é o esperado (outra janela trocou o cofre). */
  onHeaderMismatch: () => Error;
}

export interface RekeyResult {
  /** Encomendas já recifradas, com o registro cifrado que foi gravado (para o cache da sessão). */
  packages: { record: PackageRecord; stored: StoredRecord }[];
  settings: Settings;
  droppedContacts: number;
  /** Encomendas, assinaturas e ajustes ilegíveis descartados (só com dropUnreadable). */
  dropped: UnreadableRecord[];
}

async function seal(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

/** Uma tentativa: lê, recifra e grava com conferência no commit. */
async function rekeyOnce(a: RekeyArgs): Promise<RekeyResult> {
  const s = await scan(a.db, a.oldKey);
  const blocking = s.unreadable.filter((u) => u.store !== 'contacts');
  if (blocking.length > 0 && !a.dropUnreadable) throw new UnreadableRecordsError(blocking);
  const newKey = a.next.keys.data;

  const packages = await Promise.all(
    s.packages.map(async (record) => ({ record, stored: await seal(newKey, record.id, pkgContext(record.id), record) })),
  );
  const signatures: StoredRecord[] = [];
  for (const g of s.signatures) signatures.push({ id: g.id, ...(await encryptBytes(newKey, g.bytes, sigContext(g.id))) });
  const contacts: StoredRecord[] = [];
  for (const c of s.contacts) contacts.push(await seal(newKey, c.id, contactContext(c.id), c));
  const settings = s.settings ?? { ...DEFAULT_SETTINGS };
  const sealedSettings = s.settings ? await seal(newKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, s.settings) : null;

  const seen: Record<string, string> = {
    packages: fingerprint(s.rawPackages),
    signatures: fingerprint(s.rawSignatures),
    contacts: fingerprint(s.rawContacts),
    meta: fingerprint(s.rawSettings ? [s.rawSettings] : []),
  };
  await atomicWrite(
    a.db,
    ['meta', 'packages', 'signatures', 'contacts'],
    (tx, add) => {
      const meta = tx.objectStore('meta');
      add(meta.put(a.next.header, 'vault'));
      if (sealedSettings) add(meta.put(sealedSettings, 'settings'));
      add(meta.delete('needsVaultMigration'));
      add(meta.delete('migrationBlocked'));
      for (const p of packages) add(tx.objectStore('packages').put(p.stored));
      for (const r of signatures) add(tx.objectStore('signatures').put(r));
      for (const r of contacts) add(tx.objectStore('contacts').put(r));
      for (const u of s.unreadable) {
        if (u.store === 'settings') add(meta.delete('settings'));
        else add(tx.objectStore(u.store).delete(u.record.id));
      }
    },
    {
      accept: (h) => !!h && sameVaultHeader(h, a.expected),
      reject: a.onHeaderMismatch,
      snapshot: {
        stores: ['packages', 'signatures', 'contacts'],
        metaKeys: ['settings'],
        accept: (data) => Object.keys(seen).every((name) => fingerprint(data[name] ?? []) === seen[name]),
        reject: () => new ChangedWhileRekeying(),
      },
    },
  );
  return {
    packages,
    settings,
    droppedContacts: s.unreadable.filter((u) => u.store === 'contacts').length,
    dropped: blocking,
  };
}

/**
 * Recifra tudo com `next.keys` e grava `next.header`, atomicamente. Sem trava entre abas, outra janela
 * pode gravar entre a leitura e o commit: a transação confere e, se mudou, relê e tenta de novo uma vez.
 */
export async function rekeyAll(args: RekeyArgs): Promise<RekeyResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rekeyOnce(args);
    } catch (e) {
      if (!(e instanceof ChangedWhileRekeying)) throw e;
      if (attempt >= 1) throw new UserError('Os dados mudaram durante a operação. Tente de novo.');
    }
  }
}
