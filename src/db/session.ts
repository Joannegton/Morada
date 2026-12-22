import { UnreadableContactsError, UserError, VaultChangedError } from '../errors';
import {
  createVault,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  keyOpensHeader,
  sameVaultHeader,
  type Bytes,
  type VaultHeader,
} from '../crypto/vault';
import {
  changeUnit,
  createPackage,
  isExpired,
  markClosed,
  markDelivered,
  cleanText,
  LIMITS,
  normalizeBlock,
  normalizeUnit,
  unitKey,
  type NewPackageInput,
} from '../domain/packages';
import { DEFAULT_SETTINGS, type PackageRecord, type Settings } from '../domain/types';
import { parseSettings } from '../domain/settings';
import { normalizeContactEntries, parseContactRecord, pickLatestPerUnit, type ContactEntry, type ContactRecord } from '../domain/contacts';
import { atomicWrite, type StoreName, type VaultGuard, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { readVaultHeader, wipe, type Db, type StoredRecord } from './database';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import { attemptPin, lockedUntil, type PinAttempt } from './pin';

export type PinCheck = { ok: true } | Exclude<PinAttempt, { ok: true }>;

async function seal(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

const sealPackage = (key: CryptoKey, p: PackageRecord) => seal(key, p.id, pkgContext(p.id), p);

/** Interno: algo mudou no banco entre a leitura e o commit da troca de PIN. */
class ChangedWhileRekeying extends Error {}

/** Identifica o conteúdo cifrado (id + IV: cada gravação usa IV novo) para detectar mudança. */
function fingerprint(records: StoredRecord[]): string {
  return records
    .map((r) => `${r.id}:${Array.from(r.iv, (b) => b.toString(16).padStart(2, '0')).join('')}`)
    .sort()
    .join(',');
}

/** Registro decifrado + IV do texto cifrado de onde veio (só em memória, nunca persistido). */
type CachedPackage = { iv: Uint8Array; tag: Uint8Array; record: PackageRecord };

const TAG_BYTES = 16;

/** Entrada de cache para um registro cifrado: IV + tag GCM (últimos 16 bytes de data) + conteúdo decifrado. */
function cached(blob: { iv: Uint8Array; data: ArrayBuffer }, record: PackageRecord): CachedPackage {
  return { iv: blob.iv, tag: new Uint8Array(blob.data).slice(-TAG_BYTES), record };
}

/** O registro do banco ainda é o que está em cache? Exige IV e tag iguais (a tag cobre texto cifrado adulterado). */
function matches(entry: CachedPackage | undefined, blob: { iv: Uint8Array; data: ArrayBuffer }): entry is CachedPackage {
  return !!entry && sameBytes(entry.iv, blob.iv) && sameBytes(entry.tag, new Uint8Array(blob.data).slice(-TAG_BYTES));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class DuplicatePackageError extends UserError {
  constructor(public readonly existing: PackageRecord) {
    super('Encomenda já registrada');
    this.name = 'DuplicatePackageError';
  }
}

/**
 * Sessão desbloqueada: guarda a chave em memória e uma cópia decifrada das encomendas.
 * Ao bloquear, a instância é descartada e nada decifrado fica para trás.
 * Toda gravação cifra antes e depois escreve numa única transação.
 */
export class Session {
  private listeners = new Set<() => void>();
  private invalidatedListeners = new Set<() => void>();
  private writeQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  /**
   * Cache de encomendas decifradas por id. Premissas de segurança:
   * - TODA gravação cifra com IV novo e aleatório (encryptJson), então, com a mesma chave, IV igual no
   *   banco => mesmo texto cifrado => mesmo conteúdo. Se outra aba regravar o registro, o IV muda e ele
   *   é decifrado de novo.
   * - A integridade continua conferida: o cache só vale se IV e tag GCM batem (texto cifrado adulterado
   *   com o mesmo IV muda a tag e é decifrado de novo, falhando como antes) e Session.open decifra tudo.
   * Vive só na memória da instância; nunca é persistido; zerado em dispose/wipe e na troca de PIN.
   */
  private cache = new Map<string, CachedPackage>();

  private constructor(
    private readonly db: Db,
    private key: CryptoKey,
    private packages: Map<string, PackageRecord>,
    private currentSettings: Settings,
    public operator: string,
    private readonly coord: TabCoordinator,
    /** Cabeçalho do cofre que esta sessão conhece (abertura ou última troca de PIN dela). */
    private header: VaultHeader,
  ) {}

  /**
   * Abre a sessão com um retrato único do banco (uma transação) e confere que a chave ainda é a do
   * cabeçalho gravado: se outra janela trocou o PIN, restaurou ou apagou, rejeita com VaultChangedError.
   */
  static async open(db: Db, key: CryptoKey, coord: TabCoordinator = browserCoordinator()): Promise<Session> {
    const tx = db.transaction(['meta', 'packages'], 'readonly');
    const [header, stored, records] = await Promise.all([
      tx.objectStore('meta').get('vault') as Promise<VaultHeader | undefined>,
      tx.objectStore('meta').get('settings') as Promise<StoredRecord | undefined>,
      tx.objectStore('packages').getAll(),
      tx.done,
    ]).then(([h, s, r]) => [h, s, r] as const);
    if (!header || !(await keyOpensHeader(key, header))) throw new VaultChangedError();
    const settings = stored
      ? parseSettings(await decryptJson<unknown>(key, stored, SETTINGS_CONTEXT), 'lenient')
      : { ...DEFAULT_SETTINGS };
    const packages = new Map<string, PackageRecord>();
    const cache = new Map<string, CachedPackage>();
    for (const r of records) {
      const record = await decryptJson<PackageRecord>(key, r, pkgContext(r.id));
      packages.set(r.id, record);
      cache.set(r.id, cached(r, record));
    }
    const session = new Session(db, key, packages, settings, settings.lastOperator, coord, header);
    session.cache = cache;
    return session;
  }

  // ---------- leitura ----------

  get settings(): Settings {
    return this.currentSettings;
  }

  list(): PackageRecord[] {
    return [...this.packages.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }

  get(id: string): PackageRecord | undefined {
    return this.packages.get(id);
  }

  findPendingByCode(code: string): PackageRecord | undefined {
    for (const p of this.packages.values()) {
      if (p.status === 'aguardando' && p.code === code) return p;
    }
    return undefined;
  }

  loadSignature(signatureId: string): Promise<Blob> {
    // Na fila: a chave pode estar sendo trocada por changePin.
    return this.exclusive(async () => {
      const stored = await this.db.get('signatures', signatureId);
      if (!stored) throw new UserError('Assinatura não encontrada.');
      const bytes = await decryptBytes(this.key, stored, sigContext(signatureId));
      return new Blob([bytes], { type: 'image/png' });
    });
  }

  /** Todos os apartamentos com telefone, ordenados por bloco e apto. Lê do banco a cada chamada. */
  listContacts(): Promise<ContactRecord[]> {
    return this.exclusive(async () =>
      pickLatestPerUnit(await this.readContactsStrict()).sort(
        (a, b) =>
          a.block.localeCompare(b.block, 'pt-BR', { numeric: true }) ||
          a.unit.localeCompare(b.unit, 'pt-BR', { numeric: true }),
      ),
    );
  }

  /** Tolerante: ignora registros ilegíveis (a tela não pode travar por causa deles). */
  getContact(block: string, unit: string): Promise<ContactRecord | undefined> {
    return this.exclusive(async () => {
      const key = this.contactKey(block, unit);
      return pickLatestPerUnit((await this.readContactsLenient()).records.filter((c) => unitKey(c.block, c.unit) === key))[0];
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Chamado quando a sessão descobre que outra janela invalidou a chave (ela já foi descartada). */
  onInvalidated(listener: () => void): () => void {
    this.invalidatedListeners.add(listener);
    return () => this.invalidatedListeners.delete(listener);
  }

  // ---------- escrita ----------
  // Regra: todo método público que grava chama this.exclusive(...) como primeira instrução e, lá dentro,
  // só usa as versões privadas (sem fila). O estado (chave, mapa, ajustes) só é lido dentro da seção crítica.

  setOperator(name: string): Promise<void> {
    return this.exclusive(async () => {
      const clean = cleanText(name, LIMITS.operator);
      if (!clean) throw new UserError('Informe seu nome.');
      await this.writeSettings({ lastOperator: clean });
      this.operator = clean;
    });
  }

  updateSettings(patch: Partial<Settings>): Promise<void> {
    return this.exclusive(() => this.writeSettings(patch));
  }

  /** Grava os telefones do apto (lista vazia remove). Devolve o registro gravado, ou null se removeu. */
  saveContact(block: string, unit: string, entries: ContactEntry[]): Promise<ContactRecord | null> {
    return this.exclusive(async () => {
      const key = this.contactKey(block, unit);
      const clean = normalizeContactEntries(entries);
      // Registros ilegíveis são ignorados (não dá para saber a que apto pertencem); "Apagar todos" os remove.
      const same = (await this.readContactsLenient()).records.filter((c) => unitKey(c.block, c.unit) === key);
      if (clean.length === 0) {
        await this.deleteContacts(same);
        return null;
      }
      const latest = pickLatestPerUnit(same)[0];
      const record: ContactRecord = {
        id: latest?.id ?? crypto.randomUUID(),
        block: normalizeBlock(block),
        unit: normalizeUnit(unit),
        entries: clean,
        updatedAt: new Date().toISOString(),
      };
      const sealed = await seal(this.key, record.id, contactContext(record.id), record);
      const duplicates = same.filter((c) => c.id !== record.id);
      await this.write(['contacts'], (tx, add) => {
        add(tx.objectStore('contacts').put(sealed));
        for (const d of duplicates) add(tx.objectStore('contacts').delete(d.id));
      });
      return record;
    });
  }

  /** Apaga os telefones do apto (todos os registros dele). Idempotente. Ignora ilegíveis de outros aptos. */
  removeContact(block: string, unit: string): Promise<void> {
    return this.exclusive(async () => {
      const key = this.contactKey(block, unit);
      const { records } = await this.readContactsLenient();
      await this.deleteContacts(records.filter((c) => unitKey(c.block, c.unit) === key));
    });
  }

  /** Apaga todos os telefones sem ler nem decifrar nada (funciona mesmo com registros ilegíveis). */
  clearContacts(): Promise<void> {
    return this.exclusive(() =>
      this.write(['contacts'], (tx, add) => {
        add(tx.objectStore('contacts').clear());
      }),
    );
  }

  receive(input: NewPackageInput): Promise<PackageRecord> {
    return this.exclusive(async () => {
      // Duplicidade conferida contra o banco (outra aba pode ter registrado a mesma etiqueta).
      const existing = (await this.syncPackages()).find((p) => p.status === 'aguardando' && p.code === input.code);
      if (existing) throw new DuplicatePackageError(existing);
      const record = createPackage(input, this.requireOperator(), new Date(), crypto.randomUUID());
      const sealed = await sealPackage(this.key, record);
      const latest = await this.readSettings();
      if (record.block !== latest.lastBlock) {
        const nextSettings = { ...latest, lastBlock: record.block };
        const sealedSettings = await seal(this.key, SETTINGS_CONTEXT, SETTINGS_CONTEXT, nextSettings);
        await this.write(['packages', 'meta'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
          add(tx.objectStore('meta').put(sealedSettings, 'settings'));
        });
        this.currentSettings = nextSettings;
      } else {
        await this.write(['packages'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
        });
        this.currentSettings = latest;
      }
      this.packages.set(record.id, record);
      this.cache.set(record.id, cached(sealed, record));
      this.emit();
      return record;
    });
  }

  /** Baixa várias encomendas com uma única assinatura, tudo ou nada. */
  deliver(ids: string[], pickedUpBy: string, signaturePng: Bytes): Promise<void> {
    return this.exclusive(async () => {
      if (ids.length === 0) throw new UserError('Selecione ao menos uma encomenda.');
      if (!cleanText(pickedUpBy, LIMITS.name)) throw new UserError('Informe o nome de quem está retirando.');
      const operator = this.requireOperator();
      const now = new Date();
      const signatureId = crypto.randomUUID();
      const current = await Promise.all(ids.map((id) => this.fresh(id)));
      const updated = current.map((p) => markDelivered(p, pickedUpBy, signatureId, operator, now));

      const sealedSignature = { id: signatureId, ...(await encryptBytes(this.key, signaturePng, sigContext(signatureId))) };
      const sealedPackages = await Promise.all(updated.map((p) => sealPackage(this.key, p)));

      await this.write(['packages', 'signatures'], (tx, add) => {
        add(tx.objectStore('signatures').put(sealedSignature));
        for (const r of sealedPackages) add(tx.objectStore('packages').put(r));
      });
      for (const [i, p] of updated.entries()) {
        this.packages.set(p.id, p);
        this.cache.set(p.id, cached(sealedPackages[i]!, p));
      }
      this.emit();
    });
  }

  close(id: string, status: 'devolvido' | 'cancelado', reason: string): Promise<void> {
    return this.exclusive(async () =>
      this.replace(markClosed(await this.fresh(id), status, reason, this.requireOperator(), new Date())),
    );
  }

  moveToUnit(id: string, block: string, unit: string): Promise<void> {
    return this.exclusive(async () =>
      this.replace(changeUnit(await this.fresh(id), block, unit, this.requireOperator(), new Date())),
    );
  }

  /** Remove registros baixados há mais tempo que o prazo de retenção. Retorna quantos saíram. */
  purgeExpired(now = new Date()): Promise<number> {
    return this.exclusive(async () => {
      // Decide com o que está no banco agora: outra aba pode ter aumentado a retenção ou reaproveitado assinaturas.
      const settings = await this.readSettings();
      this.currentSettings = settings;
      const all = await this.syncPackages();
      const expired = all.filter((p) => isExpired(p, settings.retentionDays, now));
      if (expired.length === 0) return 0;
      const expiredIds = new Set(expired.map((p) => p.id));
      const stillUsed = new Set(all.filter((p) => !expiredIds.has(p.id) && p.signatureId).map((p) => p.signatureId));
      const signatures = new Set(expired.map((p) => p.signatureId).filter((s): s is string => !!s && !stillUsed.has(s)));

      await this.write(['packages', 'signatures'], (tx, add) => {
        for (const p of expired) add(tx.objectStore('packages').delete(p.id));
        for (const s of signatures) add(tx.objectStore('signatures').delete(s));
      });
      for (const id of expiredIds) {
        this.packages.delete(id);
        this.cache.delete(id);
      }
      this.emit();
      return expired.length;
    });
  }

  /** Confere o PIN atual contra o cabeçalho gravado; conta no bloqueio progressivo; não troca a chave da sessão. */
  async checkPin(pin: string): Promise<PinCheck> {
    const r = await attemptPin(this.db, pin, Date.now, this.coord);
    return r.ok ? { ok: true } : r;
  }

  lockedUntil(): Promise<number> {
    return lockedUntil(this.db);
  }

  /**
   * Troca o PIN recifrando tudo com a chave nova, numa transação só, na fila de escrita.
   * Lê tudo do banco (não da memória): outra janela pode ter gravado desde que esta sessão abriu.
   */
  async changePin(newPin: string): Promise<{ droppedContacts: number }> {
    // PBKDF2 (lento) antes de entrar na trava: não segura as outras abas durante a derivação.
    const { header, key } = await createVault(newPin);
    return this.exclusive(async () => {
      // Sem trava entre abas, outra janela pode gravar entre a leitura e o commit: a transação confere
      // que nada mudou e, se mudou, relê tudo e tenta de novo uma vez.
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.rekey(header, key);
        } catch (e) {
          if (!(e instanceof ChangedWhileRekeying)) throw e;
          if (attempt >= 1) throw new UserError('Os dados mudaram durante a troca de PIN. Tente de novo.');
        }
      }
    });
  }

  /** Uma tentativa de troca de chave (dentro da fila): lê, recifra e grava com conferência no commit. */
  private async rekey(header: VaultHeader, key: CryptoKey): Promise<{ droppedContacts: number }> {
    const oldKey = this.key;
    const rawPackages = await this.db.getAll('packages');
    const rawSignatures = await this.db.getAll('signatures');
    const rawContacts = await this.db.getAll('contacts');

    // Reaproveita o cache (IV+tag iguais) da chave antiga; o fingerprint do commit garante que nada mudou. Cache novo só após o commit.
    const plainPackages = (await this.decryptPackages(rawPackages)).list;
    // Telefone ilegível não trava a troca: é descartado (apagado na mesma transação) e contado.
    const { records: plainContacts, unreadable } = await this.decryptContactsLenient(rawContacts);
    const rawSettings = (await this.db.get('meta', 'settings')) as StoredRecord | undefined;
    const settingsNow = await this.parseStoredSettings(rawSettings);
    const packages = await Promise.all(plainPackages.map((p) => sealPackage(key, p)));
    const signatures: StoredRecord[] = [];
    for (const s of rawSignatures) {
      const plain = await decryptBytes(oldKey, s, sigContext(s.id));
      signatures.push({ id: s.id, ...(await encryptBytes(key, plain, sigContext(s.id))) });
    }
    const contacts: StoredRecord[] = [];
    for (const c of plainContacts) {
      contacts.push(await seal(key, c.id, contactContext(c.id), c));
    }
    const settings = await seal(key, SETTINGS_CONTEXT, SETTINGS_CONTEXT, settingsNow);

    const seen: Record<string, string> = {
      packages: fingerprint(rawPackages),
      signatures: fingerprint(rawSignatures),
      contacts: fingerprint(rawContacts),
      meta: fingerprint(rawSettings ? [rawSettings] : []),
    };
    await this.write(
      ['meta', 'packages', 'signatures', 'contacts'],
      (tx, add) => {
        add(tx.objectStore('meta').put(header, 'vault'));
        add(tx.objectStore('meta').put(settings, 'settings'));
        for (const r of packages) add(tx.objectStore('packages').put(r));
        for (const r of signatures) add(tx.objectStore('signatures').put(r));
        for (const r of contacts) add(tx.objectStore('contacts').put(r));
        for (const r of unreadable) add(tx.objectStore('contacts').delete(r.id));
      },
      {
        stores: ['packages', 'signatures', 'contacts'],
        metaKeys: ['settings'],
        accept: (data) => Object.keys(seen).every((name) => fingerprint(data[name] ?? []) === seen[name]),
        reject: () => new ChangedWhileRekeying(),
      },
    );
    // só depois de confirmado: se falhar, a chave antiga e o estado em memória continuam valendo
    this.key = key;
    this.header = header;
    this.packages = new Map(plainPackages.map((p) => [p.id, p]));
    // chave nova: IVs e tags antigos não valem; repovoa com os registros recifrados (IV novos)
    this.cache = new Map(plainPackages.map((p, i) => [p.id, cached(packages[i]!, p)]));
    this.currentSettings = settingsNow;
    this.coord.announce('pin-changed');
    this.emit();
    return { droppedContacts: unreadable.length };
  }

  // ---------- internos ----------

  /** Apaga o banco inteiro dentro da fila e encerra a sessão (nada enfileirado depois grava). */
  wipe(): Promise<void> {
    return this.exclusive(async () => {
      await wipe(this.db); // já estamos dentro da trava: nada de wipeAll aqui (a trava não é reentrante)
      this.disposed = true;
      this.cache.clear();
      this.coord.announce('wiped');
    });
  }

  /** Marca a sessão como encerrada: tarefas que ainda não começaram são rejeitadas; a em andamento termina. */
  dispose(): void {
    this.disposed = true;
    this.cache.clear();
    // Sem encomendas decifradas na memória. Ajustes e operador ficam: a tela ainda pode renderizar
    // uma vez entre o dispose e a troca de fase (App.lock/onInvalidated) e lê session.settings/operator.
    this.packages = new Map();
  }

  /** Serializa as gravações: cada uma só começa quando a anterior terminou (com sucesso ou não). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(() =>
      this.coord.withWriteLock(async () => {
        if (this.disposed) throw new UserError('Sessão encerrada.');
        await this.assertVaultCurrent();
        return fn();
      }),
    );
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  /** Confere (dentro da trava) que a chave desta sessão ainda abre o cabeçalho do banco. Cobre as leituras. */
  private async assertVaultCurrent(): Promise<void> {
    const header = (await this.db.get('meta', 'vault')) as VaultHeader | undefined;
    if (header && (await keyOpensHeader(this.key, header))) return;
    throw this.invalidate();
  }

  /** Encerra a sessão, avisa quem escuta e devolve o erro para lançar. */
  private invalidate(): VaultChangedError {
    this.dispose();
    for (const l of [...this.invalidatedListeners]) {
      try {
        l();
      } catch {
        // ouvinte quebrado não muda o resultado
      }
    }
    return new VaultChangedError();
  }

  /**
   * Toda gravação da sessão: a transação inclui o store meta e confere o cabeçalho do cofre dentro dela
   * antes de gravar (fecha a janela entre a conferência e o commit quando não há trava entre abas).
   */
  private write(
    stores: StoreName[],
    fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void,
    snapshot?: VaultGuard['snapshot'],
  ): Promise<void> {
    return atomicWrite(this.db, stores.includes('meta') ? stores : ['meta', ...stores], fill, {
      accept: (h) => !!h && sameVaultHeader(h, this.header),
      reject: () => this.invalidate(),
      snapshot,
    });
  }

  /** Lê todas as encomendas do banco, decifra e sincroniza o mapa em memória (avisa a tela se mudou). */
  private async syncPackages(): Promise<PackageRecord[]> {
    const { list, cache, changed } = await this.decryptPackages(await this.db.getAll('packages'));
    if (!this.disposed) this.cache = cache;
    const same =
      list.length === this.packages.size &&
      list.every((p) => {
        const mine = this.packages.get(p.id);
        return mine === p || (changed && JSON.stringify(mine) === JSON.stringify(p));
      });
    if (!same) {
      this.packages = new Map(list.map((p) => [p.id, p]));
      this.emit();
    }
    return list;
  }

  /** Decifra só o que mudou (IV diferente do cache ou id novo); ids que sumiram ficam fora do cache novo. */
  private async decryptPackages(
    stored: StoredRecord[],
  ): Promise<{ list: PackageRecord[]; cache: Map<string, CachedPackage>; changed: boolean }> {
    const cache = new Map<string, CachedPackage>();
    const list: PackageRecord[] = [];
    let changed = stored.length !== this.cache.size;
    for (const r of stored) {
      let entry = this.cache.get(r.id);
      if (!matches(entry, r)) {
        entry = cached(r, await decryptJson<PackageRecord>(this.key, r, pkgContext(r.id)));
        changed = true;
      }
      cache.set(r.id, entry);
      list.push(entry.record);
    }
    return { list, cache, changed };
  }

  private contactKey(block: string, unit: string): string {
    if (!normalizeUnit(unit)) throw new UserError('Informe o apartamento.');
    return unitKey(block, unit);
  }

  /** Decifra e valida os contatos; o que não decifra, não valida ou tem id diferente da chave do store vai em `unreadable`. */
  private async decryptContactsLenient(stored: StoredRecord[]): Promise<{ records: ContactRecord[]; unreadable: StoredRecord[] }> {
    const records: ContactRecord[] = [];
    const unreadable: StoredRecord[] = [];
    for (const r of stored) {
      try {
        const record = parseContactRecord(await decryptJson<unknown>(this.key, r, contactContext(r.id)));
        if (record.id !== r.id) throw new UserError('Contato inválido: id.');
        records.push(record);
      } catch {
        unreadable.push(r);
      }
    }
    return { records, unreadable };
  }

  private async readContactsLenient(): Promise<{ records: ContactRecord[]; unreadable: StoredRecord[] }> {
    return this.decryptContactsLenient(await this.db.getAll('contacts'));
  }

  /** Estrita: qualquer registro ilegível vira UnreadableContactsError (a tela oferece apagar todos). */
  private async readContactsStrict(): Promise<ContactRecord[]> {
    const { records, unreadable } = await this.readContactsLenient();
    if (unreadable.length > 0) throw new UnreadableContactsError();
    return records;
  }

  private async deleteContacts(records: ContactRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.write(['contacts'], (tx, add) => {
      for (const r of records) add(tx.objectStore('contacts').delete(r.id));
    });
  }

  /** Ajustes como estão no banco agora (outra janela pode ter mudado algo desde que a sessão abriu). */
  private async readSettings(): Promise<Settings> {
    return this.parseStoredSettings((await this.db.get('meta', 'settings')) as StoredRecord | undefined);
  }

  private async parseStoredSettings(stored: StoredRecord | undefined): Promise<Settings> {
    return stored
      ? parseSettings(await decryptJson<unknown>(this.key, stored, SETTINGS_CONTEXT), 'lenient')
      : { ...DEFAULT_SETTINGS };
  }

  /** Encomenda como está no banco agora; sincroniza o mapa em memória (some, se outra janela removeu). */
  private async fresh(id: string): Promise<PackageRecord> {
    const stored = await this.db.get('packages', id);
    if (!stored) {
      this.cache.delete(id);
      if (this.packages.delete(id)) this.emit();
      throw new UserError('Encomenda não encontrada.');
    }
    let entry = this.cache.get(id);
    if (!matches(entry, stored)) {
      entry = cached(stored, await decryptJson<PackageRecord>(this.key, stored, pkgContext(id)));
      this.cache.set(id, entry);
    }
    if (this.packages.get(id) !== entry.record) {
      this.packages.set(id, entry.record);
      this.emit();
    }
    return entry.record;
  }

  private async writeSettings(patch: Partial<Settings>): Promise<void> {
    const next = { ...(await this.readSettings()), ...patch };
    const sealed = await seal(this.key, SETTINGS_CONTEXT, SETTINGS_CONTEXT, next);
    await this.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').put(sealed, 'settings'));
    });
    this.currentSettings = next;
    this.emit();
  }

  private async replace(record: PackageRecord): Promise<void> {
    const sealed = await sealPackage(this.key, record);
    await this.write(['packages'], (tx, add) => {
      add(tx.objectStore('packages').put(sealed));
    });
    this.packages.set(record.id, record);
    this.cache.set(record.id, cached(sealed, record));
    this.emit();
  }

  private requireOperator(): string {
    if (!this.operator) throw new UserError('Informe quem está no turno.');
    return this.operator;
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (e) {
        console.error('Erro em listener da sessão:', e instanceof Error ? e.name : 'desconhecido');
      }
    }
  }
}

/** Primeira configuração: cria o cofre e grava o cabeçalho (recusa se outra janela já configurou). */
export async function initializeVault(db: Db, pin: string, coord: TabCoordinator = browserCoordinator()): Promise<CryptoKey> {
  const { header, key } = await createVault(pin);
  await coord.withWriteLock(async () => {
    if (await readVaultHeader(db)) throw new UserError('O app já foi configurado em outra janela.');
    await db.put('meta', header satisfies VaultHeader, 'vault');
  });
  coord.announce('created');
  return key;
}
