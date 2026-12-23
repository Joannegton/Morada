import { UserError, VaultKeyMismatchError } from '../errors';
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  type Bytes,
  type VaultHeaderV2,
  type VaultKeys,
} from '../crypto/vault';
import type { VaultHeaderV4 } from '../crypto/locks';
import { parseContactRecord, type ContactRecord } from '../domain/contacts';
import { parseStaffRecord, type StaffRecord } from '../domain/staff';
import { parsePackage } from '../domain/package-parse';
import { parseSettings } from '../domain/settings';
import { DEFAULT_SETTINGS, SIGNATURE_LOST_DETAIL, type PackageRecord, type Settings } from '../domain/types';
import { atomicWrite, type WriteTx } from './atomic';
import { contactContext, pkgContext, staffContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import type { Db, StoredRecord } from './database';
import { markVaultV4, sameStoredHeader, sealVaultEpoch, type StoredVaultHeader } from './vault-header';

/**
 * Máquina de recifragem: lê tudo com a chave antiga, cifra com a chave nova e grava o cabeçalho novo
 * na MESMA transação (tudo ou nada). Serve à migração v1 -> v2, ao Reparar e ao "M local novo".
 * A troca de PIN do cofre v2 não usa isto: ela só reembrulha M e não toca nos registros.
 * Quem chama garante a trava de escrita entre abas.
 */

export type UnreadableStore = 'packages' | 'signatures' | 'contacts' | 'staff' | 'settings';

/** Registro que não decifra (ou não valida), guardado como está no banco. */
export interface UnreadableRecord {
  store: UnreadableStore;
  record: StoredRecord;
}

/** Há encomendas, assinaturas ou ajustes ilegíveis e a operação não foi autorizada a descartá-los. */
export class UnreadableRecordsError extends UserError {
  constructor(public readonly records: UnreadableRecord[]) {
    super(`Há ${records.length} registros corrompidos. Use Reparar em Ajustes.`);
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

/** O registro autentica (AES-GCM) com a chave? Falhar aqui é divergência de chave; falhar só no esquema, depois, não é. */
async function authenticates(key: CryptoKey, r: StoredRecord, context: string): Promise<boolean> {
  try {
    await decryptBytes(key, r, context);
    return true;
  } catch {
    return false;
  }
}

/** Decifra e valida os contatos; o que não decifra, não valida ou tem id diferente da chave do store vai em `unreadable`. */
export async function decryptContactsLenient(
  key: CryptoKey,
  stored: StoredRecord[],
): Promise<{ records: ContactRecord[]; unreadable: StoredRecord[]; unauthenticated: number }> {
  const records: ContactRecord[] = [];
  const unreadable: StoredRecord[] = [];
  let unauthenticated = 0;
  for (const r of stored) {
    let plain: unknown;
    try {
      plain = await decryptJson<unknown>(key, r, contactContext(r.id));
    } catch {
      if (!(await authenticates(key, r, contactContext(r.id)))) unauthenticated++;
      unreadable.push(r);
      continue;
    }
    try {
      const record = parseContactRecord(plain);
      if (record.id !== r.id) throw new UserError('Contato inválido: id.');
      records.push(record);
    } catch {
      unreadable.push(r);
    }
  }
  return { records, unreadable, unauthenticated };
}

/** Decifra e valida a equipe; o que não decifra, não valida ou tem id diferente da chave do store vai em `unreadable`. */
export async function decryptStaffLenient(
  key: CryptoKey,
  stored: StoredRecord[],
): Promise<{ records: StaffRecord[]; unreadable: StoredRecord[]; unauthenticated: number }> {
  const records: StaffRecord[] = [];
  const unreadable: StoredRecord[] = [];
  let unauthenticated = 0;
  for (const r of stored) {
    let plain: unknown;
    try {
      plain = await decryptJson<unknown>(key, r, staffContext(r.id));
    } catch {
      if (!(await authenticates(key, r, staffContext(r.id)))) unauthenticated++;
      unreadable.push(r);
      continue;
    }
    try {
      const record = parseStaffRecord(plain);
      if (record.id !== r.id) throw new UserError('Equipe inválida: id.');
      records.push(record);
    } catch {
      unreadable.push(r);
    }
  }
  return { records, unreadable, unauthenticated };
}

export interface Scan {
  /** Ids de encomendas com referência de assinatura inexistente (o Reparar remove a referência). */
  dangling: string[];
  /** Encomendas legíveis (decifram e passam no parse estrito), com o registro cifrado de onde vieram. */
  packageEntries: { record: PackageRecord; stored: StoredRecord }[];
  rawPackages: StoredRecord[];
  rawSignatures: StoredRecord[];
  rawContacts: StoredRecord[];
  rawStaff: StoredRecord[];
  rawSettings: StoredRecord | undefined;
  packages: PackageRecord[];
  /** Ids das assinaturas legíveis. */
  signatures: { id: string; bytes: Bytes }[];
  contacts: ContactRecord[];
  staff: StaffRecord[];
  settings: Settings | null; // null: não existe ou ilegível
  unreadable: UnreadableRecord[];
  /** Quantos registros NÃO autenticam (AES-GCM) com a chave: no cofre v4, qualquer um é divergência de chave (R8). */
  unauthenticated: number;
}

/**
 * Retrato único do banco (uma transação) decifrado com `key`; o que não decifra vai em `unreadable`.
 * `light`: assinaturas e telefones só são conferidos (decifrados e descartados), para a abertura da sessão.
 */
export async function scan(db: Db, key: CryptoKey, opts: { light?: boolean } = {}): Promise<Scan> {
  const tx = db.transaction(['meta', 'packages', 'signatures', 'contacts', 'staff'], 'readonly');
  const [rawSettings, rawPackages, rawSignatures, rawContacts, rawStaff] = await Promise.all([
    tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
    tx.objectStore('packages').getAll(),
    tx.objectStore('signatures').getAll(),
    tx.objectStore('contacts').getAll(),
    tx.objectStore('staff').getAll(),
    tx.done,
  ]).then(([s, p, g, c, t]) => [s, p, g, c, t] as const);

  const unreadable: UnreadableRecord[] = [];
  let unauthenticated = 0;
  const packages: PackageRecord[] = [];
  const packageEntries: Scan['packageEntries'] = [];
  for (const r of rawPackages) {
    let plain: unknown;
    try {
      plain = await decryptJson<unknown>(key, r, pkgContext(r.id));
    } catch {
      if (!(await authenticates(key, r, pkgContext(r.id)))) unauthenticated++;
      unreadable.push({ store: 'packages', record: r });
      continue;
    }
    try {
      // Mesma validação estrita da restauração de backup: o que ela recusaria é tratado como ilegível.
      const record = parsePackage(plain);
      if (record.id !== r.id) throw new UserError('id');
      packages.push(record);
      packageEntries.push({ record, stored: r });
    } catch {
      unreadable.push({ store: 'packages', record: r });
    }
  }
  const signatures: Scan['signatures'] = [];
  for (const r of rawSignatures) {
    try {
      // light: só confere decifrando; não guarda os PNGs em memória.
      const bytes = await decryptBytes(key, r, sigContext(r.id));
      signatures.push({ id: r.id, bytes: opts.light ? new Uint8Array(0) : bytes });
    } catch {
      unauthenticated++; // assinatura é só bytes: não decifrar = não autenticar
      unreadable.push({ store: 'signatures', record: r });
    }
  }
  const { records: contacts, unreadable: badContacts, unauthenticated: badContactAuth } = await decryptContactsLenient(key, rawContacts);
  for (const r of badContacts) unreadable.push({ store: 'contacts', record: r });
  const { records: staff, unreadable: badStaff, unauthenticated: badStaffAuth } = await decryptStaffLenient(key, rawStaff);
  for (const r of badStaff) unreadable.push({ store: 'staff', record: r });
  unauthenticated += badContactAuth + badStaffAuth;
  if (opts.light) contacts.length = 0; // light: telefones só conferidos, não guardados
  let settings: Settings | null = null;
  if (rawSettings) {
    try {
      // Decifrou: leitura tolerante (campo inválido vira o padrão daquele campo). Só o que NÃO decifra é ilegível.
      settings = parseSettings(await decryptJson<unknown>(key, rawSettings, SETTINGS_CONTEXT), 'lenient');
    } catch {
      if (!(await authenticates(key, rawSettings, SETTINGS_CONTEXT))) unauthenticated++;
      unreadable.push({ store: 'settings', record: rawSettings });
    }
  }
  // Encomenda que cita uma assinatura que não existe no banco (nem ilegível): o backup não restauraria.
  const signatureIds = new Set(rawSignatures.map((r) => r.id));
  const dangling = packageEntries.filter((e) => e.record.signatureId && !signatureIds.has(e.record.signatureId)).map((e) => e.record.id);
  return { dangling, packageEntries, rawPackages, rawSignatures, rawContacts, rawStaff, rawSettings, packages, signatures, contacts, staff, settings, unreadable, unauthenticated };
}

/** Todos os registros ilegíveis com `key` (inclusive telefones), como estão no banco. */
export async function scanUnreadable(db: Db, key: CryptoKey): Promise<UnreadableRecord[]> {
  return (await scan(db, key)).unreadable;
}

export interface RekeyArgs {
  db: Db;
  oldKey: CryptoKey;
  /** Cabeçalho que o banco deve ter agora (conferido byte a byte dentro da transação). */
  expected: StoredVaultHeader;
  /**
   * Cofre novo: recifra tudo com `next.keys` e grava `next.header`. Cabeçalho v4 (só sobre v4): grava também o canário
   * `vault-epoch` na MESMA transação, recifra `audit:*`, `sync-config` e `pending-activation` (o R8 estrito os confere; um que
   * não autentica aborta com VaultKeyMismatchError, sem gravar) e, depois do commit, atualiza o marcador local (`markVaultV4`).
   * Esses auxiliares entram no instantâneo da transação; um registro NOVO desses grupos gravado por outra aba depois da leitura só
   * é excluído pela trava de escrita entre abas (`Session.exclusive`), de quem este código depende.
   * Ausente: modo "no lugar" (Reparar no cofre v2): mantém a chave e o cabeçalho e só apaga os ilegíveis.
   */
  next?: { header: VaultHeaderV2 | VaultHeaderV4; keys: VaultKeys };
  /**
   * false: encomenda, assinatura ou ajustes ilegíveis abortam com UnreadableRecordsError (nada é gravado).
   * true: são descartados (Reparar). Telefones ilegíveis são sempre descartados e contados.
   * Ao descartar, encomenda que referencia assinatura que não existe mais perde a referência, mantém o
   * status e ganha o evento "assinatura perdida (reparo)"; ajustes ilegíveis são regravados com o padrão.
   */
  dropUnreadable: boolean;
  /** Erro para quando o cabeçalho do banco já não é o esperado (outra janela trocou o cofre). */
  onHeaderMismatch: () => Error;
  /**
   * Gravações extras, síncronas e já cifradas, na MESMA transação do cabeçalho novo (tudo ou nada). O store `sync`
   * entra na transação. Usado ao entrar num condomínio com dados (ID-038): configuração nova e limpeza da antiga.
   */
  extra?: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void;
  /** Só com `next`: ajusta os ajustes legíveis antes de recifrar (entrada num condomínio: versão sentinela). */
  mapSettings?: (s: Settings) => Settings;
  /** Só com `next`: não recifra quarentenas e versões anteriores (`quarantine:*`, `prev:*`) de outro condomínio. */
  dropAux?: boolean;
  /**
   * Só com `next`: grupos de `meta` recifrados junto (o contexto de cada um é a própria chave). Padrão: `quarantine` e `prev`.
   * A rotação da chave do condomínio (ID-040) acrescenta `audit`, que continua valendo depois dela.
   */
  auxPrefixes?: readonly string[];
  /**
   * Chamado de forma SÍNCRONA dentro da transação, logo antes do commit (junto da conferência do cabeçalho). Se lançar,
   * nada é gravado e o erro sobe como está (cancelamento, prazo).
   */
  beforeCommit?: () => void;
}

export interface RekeyResult {
  /** Encomendas legíveis depois da operação, com o registro cifrado gravado (para o cache da sessão). */
  packages: { record: PackageRecord; stored: StoredRecord }[];
  settings: Settings;
  droppedContacts: number;
  /** Pessoas da equipe ilegíveis descartadas. */
  droppedStaff: number;
  /** Encomendas, assinaturas e ajustes ilegíveis descartados (só com dropUnreadable). */
  dropped: UnreadableRecord[];
}

/** v4: recifra um registro auxiliar em bytes. Não autenticar com a chave atual é divergência de chave: VaultKeyMismatchError. */
async function resealBytes(oldKey: CryptoKey, newKey: CryptoKey, rec: StoredRecord, context: string): Promise<StoredRecord> {
  let plain: Bytes;
  try {
    plain = await decryptBytes(oldKey, rec, context);
  } catch {
    throw new VaultKeyMismatchError();
  }
  return { id: rec.id, ...(await encryptBytes(newKey, plain, context)) };
}

async function seal(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

/** Uma tentativa: lê, recifra e grava com conferência no commit. */
async function rekeyOnce(a: RekeyArgs): Promise<RekeyResult> {
  const s = await scan(a.db, a.oldKey);
  const blocking = s.unreadable.filter((u) => u.store !== 'contacts' && u.store !== 'staff');
  if (blocking.length > 0 && !a.dropUnreadable) throw new UnreadableRecordsError(blocking);
  const inPlace = !a.next;
  const newKey = a.next?.keys.data ?? a.oldKey;

  // Referência pendente: assinatura que não decifrou (e foi descartada) deixa de ser citada pela encomenda.
  const keptSignatures = new Set(s.signatures.map((g) => g.id));
  const fixed = new Set<string>();
  const now = new Date().toISOString();
  const entries = s.packageEntries.map((e) => {
    const p = e.record;
    if (!a.dropUnreadable || !p.signatureId || keptSignatures.has(p.signatureId)) return { ...e, changed: false };
    fixed.add(p.id);
    const record: PackageRecord = {
      ...p,
      events: [...p.events, { at: now, by: 'reparo', action: 'reparo', detail: SIGNATURE_LOST_DETAIL }],
    };
    delete record.signatureId;
    return { record, stored: e.stored, changed: true };
  });
  const packages = await Promise.all(
    entries.map(async (e) =>
      inPlace && !e.changed ? { record: e.record, stored: e.stored } : { record: e.record, stored: await seal(newKey, e.record.id, pkgContext(e.record.id), e.record) },
    ),
  );
  const signatures: StoredRecord[] = [];
  const contacts: StoredRecord[] = [];
  const staff: StoredRecord[] = [];
  if (!inPlace) {
    for (const g of s.signatures) signatures.push({ id: g.id, ...(await encryptBytes(newKey, g.bytes, sigContext(g.id))) });
    for (const c of s.contacts) contacts.push(await seal(newKey, c.id, contactContext(c.id), c));
    for (const m of s.staff) staff.push(await seal(newKey, m.id, staffContext(m.id), m));
  }
  // Quarentenas e versões anteriores da sincronização (`meta['quarantine:*'|'prev:*']`) sobrevivem à troca de M:
  // o contexto de cada uma é a própria chave. As ilegíveis são descartadas.
  const aux: { key: string; rec: StoredRecord }[] = [];
  const nextV4 = a.next?.header.version === 4 ? a.next.header : null;
  const epochRecord = nextV4 ? await sealVaultEpoch(newKey, nextV4) : null;
  // Só no v4: os registros do meta que o R8 estrito confere (e que a recifragem leria). Entram no instantâneo da transação.
  const auxSeen: StoredRecord[] = [];
  const auxKeys: string[] = [];
  if (nextV4) {
    // Todo registro do meta que o R8 confere precisa autenticar com a chave nova: recifra em bytes. Um que já não autentica
    // com a chave atual é divergência de chave (VaultKeyMismatchError): nada é gravado, nem apagado em silêncio.
    for (const id of ['sync-config', 'pending-activation'] as const) {
      const rec = (await a.db.get('meta', id)) as StoredRecord | undefined;
      if (!rec) continue;
      auxSeen.push(rec);
      auxKeys.push(id);
      aux.push({ key: id, rec: await resealBytes(a.oldKey, newKey, rec, id) });
    }
  }
  if (!inPlace && !a.dropAux) {
    const prefixes = [...(a.auxPrefixes ?? ['quarantine', 'prev'])];
    if (nextV4 && !prefixes.includes('audit')) prefixes.push('audit');
    for (const p of prefixes) {
      const range = IDBKeyRange.bound(`${p}:`, `${p};`);
      const keys = (await a.db.getAllKeys('meta', range)) as string[];
      const vals = (await a.db.getAll('meta', range)) as StoredRecord[];
      for (const [i, k] of keys.entries()) {
        if (nextV4) {
          // Em bytes (o conteúdo não importa, só que continue autenticando); o que não autentica aborta (ver acima).
          auxSeen.push(vals[i]!);
          auxKeys.push(k);
          aux.push({ key: k, rec: await resealBytes(a.oldKey, newKey, vals[i]!, k) });
          continue;
        }
        try {
          aux.push({ key: k, rec: await seal(newKey, vals[i]!.id, k, await decryptJson<unknown>(a.oldKey, vals[i]!, k)) });
        } catch {
          // ilegível: não é regravada (fica de fora da lista) e a chave antiga some na troca
        }
      }
    }
  }
  const settingsLost = s.unreadable.some((u) => u.store === 'settings');
  const mapped = s.settings && !inPlace && a.mapSettings ? a.mapSettings(s.settings) : s.settings;
  const settings = mapped ?? { ...DEFAULT_SETTINGS };
  const sealedSettings =
    s.settings && !inPlace
      ? await seal(newKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, mapped)
      : settingsLost
        ? await seal(newKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, settings) // ajustes ilegíveis: regrava o padrão
        : null;

  const seen: Record<string, string> = {
    packages: fingerprint(s.rawPackages),
    signatures: fingerprint(s.rawSignatures),
    contacts: fingerprint(s.rawContacts),
    staff: fingerprint(s.rawStaff),
    meta: fingerprint(s.rawSettings ? [s.rawSettings, ...auxSeen] : auxSeen),
  };
  let veto: Error | null = null;
  await atomicWrite(
    a.db,
    a.extra ? ['meta', 'packages', 'signatures', 'contacts', 'staff', 'sync'] : ['meta', 'packages', 'signatures', 'contacts', 'staff'],
    (tx, add) => {
      const meta = tx.objectStore('meta');
      if (a.next) add(meta.put(a.next.header, 'vault'));
      if (epochRecord) add(meta.put(epochRecord, 'vault-epoch'));
      if (sealedSettings) add(meta.put(sealedSettings, 'settings'));
      for (const x of aux) add(meta.put(x.rec, x.key as never));
      add(meta.delete('migrationBlocked'));
      packages.forEach((p, i) => {
        if (!inPlace || entries[i]!.changed) add(tx.objectStore('packages').put(p.stored));
      });
      for (const r of signatures) add(tx.objectStore('signatures').put(r));
      for (const r of contacts) add(tx.objectStore('contacts').put(r));
      for (const r of staff) add(tx.objectStore('staff').put(r));
      for (const u of s.unreadable) {
        if (u.store !== 'settings') add(tx.objectStore(u.store).delete(u.record.id));
      }
      a.extra?.(tx, add);
    },
    {
      accept: (h) => {
        if (!h || !sameStoredHeader(h, a.expected)) return false;
        // Fail-closed: com cofre v4 gravado, só um cabeçalho v4 novo pode substituí-lo (nunca um v2, nunca "no lugar").
        if (h.version === 4 && (!a.next || a.next.header.version !== 4)) return false;
        // E um v4 novo só substitui um v4 (a migração v2 para v4 tem caminho próprio, ID-057d).
        if (a.next?.header.version === 4 && h.version !== 4) return false;
        try {
          a.beforeCommit?.();
        } catch (e) {
          veto = e instanceof Error ? e : new Error('vetado');
          return false;
        }
        return true;
      },
      reject: () => veto ?? a.onHeaderMismatch(),
      // O instantâneo cobre só o que o `rekey` recifra a partir de `seen`. O que `extra` lê (store `sync`, auditoria) não entra aqui:
      // `extra` assume o trinco de escrita (`Session.exclusive`, Web Locks entre abas), que mantém os outros escritores fora.
      snapshot: {
        stores: ['packages', 'signatures', 'contacts', 'staff'],
        metaKeys: ['settings', ...auxKeys],
        accept: (data) => Object.keys(seen).every((name) => fingerprint(data[name] ?? []) === seen[name]),
        reject: () => new ChangedWhileRekeying(),
      },
    },
  );
  if (nextV4) markVaultV4(nextV4.epoch);
  return {
    packages,
    settings,
    droppedContacts: s.unreadable.filter((u) => u.store === 'contacts').length,
    droppedStaff: s.unreadable.filter((u) => u.store === 'staff').length,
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
