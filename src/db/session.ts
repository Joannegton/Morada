import { UnreadableContactsError, UserError, VaultChangedError } from '../errors';
import {
  createVault,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  keyOpensHeader,
  rewrapMaster,
  sameVaultHeader,
  validateNewPin,
  WrongPinError,
  type Bytes,
  type VaultHeader,
  type VaultKeys,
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
import { createBackupKey } from '../crypto/backup-key';
import { exportBackup, exportUnreadableCopy } from './backup';
import { readVaultHeader, wipe, type Db, type MigrationBlocked, type StoredRecord } from './database';
import { decryptContactsLenient, rekeyAll, scan, scanUnreadable, type RekeyResult, type UnreadableRecord } from './rekey';
import { parsePackage } from '../domain/package-parse';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import { abortSyncRequests } from './sync-transport';
import { attemptPin, lockedUntil, type PinAttempt } from './pin';

export type PinCheck = { ok: true } | Exclude<PinAttempt, { ok: true }>;

async function seal(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

const sealPackage = (key: CryptoKey, p: PackageRecord) => seal(key, p.id, pkgContext(p.id), p);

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
  /**
   * Ilegíveis por store (não decifram ou não validam). Ficam fora da lista até o Reparar. Atualizado na abertura e
   * nas leituras seguintes de encomendas e telefones.
   */
  private unreadable: Record<'packages' | 'signatures' | 'contacts' | 'settings' | 'dangling', number> = {
    dangling: 0, // encomendas que citam assinatura inexistente
    packages: 0,
    signatures: 0,
    contacts: 0,
    settings: 0,
  };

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
  static async open(db: Db, keys: VaultKeys, coord: TabCoordinator = browserCoordinator()): Promise<Session> {
    const key = keys.data;
    // O cabeçalho é lido antes e depois do scan: se outra aba trocou o cofre no meio (recifragem), refaz,
    // em vez de acusar registros "corrompidos" que apenas estavam com outra chave.
    let header: VaultHeader | undefined;
    let found: Awaited<ReturnType<typeof scan>> | undefined;
    for (let attempt = 0; attempt < 3 && !found; attempt++) {
      const before = await readVaultHeader(db);
      if (!before || !(await keyOpensHeader(key, before))) throw new VaultChangedError();
      const snapshot = await scan(db, key, { light: true });
      const after = await readVaultHeader(db);
      if (after && sameVaultHeader(before, after)) {
        header = before;
        found = snapshot;
      }
    }
    if (!header || !found) throw new VaultChangedError();
    // Ajustes ausentes ou que não decifram: padrão (os que não decifram são contados como ilegíveis).
    const settings = found.settings ?? { ...DEFAULT_SETTINGS };
    const packages = new Map(found.packageEntries.map((e) => [e.record.id, e.record]));
    const cache = new Map(found.packageEntries.map((e) => [e.record.id, cached(e.stored, e.record)]));
    const session = new Session(db, key, packages, settings, settings.lastOperator, coord, header);
    session.cache = cache;
    for (const u of found.unreadable) session.unreadable[u.store]++;
    session.unreadable.dangling = found.dangling.length;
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
      // Ajustes ilegíveis: não grava (não sobrescreve); o nome do turno fica só em memória.
      if (this.unreadable.settings === 0) await this.writeSettings({ lastOperator: clean });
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
      if (this.unreadable.settings > 0) {
        // Ajustes ilegíveis: não os sobrescreve; o último bloco fica só em memória.
        await this.write(['packages'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
        });
        this.currentSettings = { ...this.currentSettings, lastBlock: record.block };
      } else if (record.block !== latest.lastBlock) {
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

  /**
   * Remove registros baixados há mais tempo que o prazo de retenção. Retorna quantos saíram.
   * Não toca em registros ilegíveis (não dá para saber a data deles); só o Reparar os apaga.
   */
  purgeExpired(now = new Date()): Promise<number> {
    return this.exclusive(async () => {
      if (this.unreadable.settings > 0) return 0; // sem os ajustes (prazo de retenção) não dá para decidir o que apagar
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

  /** Versão do cofre desta sessão: 1 (legado, ainda não migrado) ou 2. */
  get vaultVersion(): 1 | 2 {
    return this.header.version;
  }

  /** Total de registros ilegíveis (encomendas, assinaturas, telefones e ajustes); 0 em condições normais. */
  get unreadableCount(): number {
    const u = this.unreadable;
    return u.packages + u.signatures + u.contacts + u.settings + u.dangling;
  }

  /** Marca gravada pela migração quando há registros corrompidos (sem dado pessoal), ou null. */
  async migrationBlock(): Promise<MigrationBlocked | null> {
    return ((await this.db.get('meta', 'migrationBlocked')) as MigrationBlocked | undefined) ?? null;
  }

  /**
   * Troca o PIN. Confere o PIN atual aqui dentro (conta no bloqueio progressivo) e valida o novo.
   * - Aparelho NÃO sincronizado (sem `meta['sync-config']`; hoje sempre): gera M novo e recifra tudo, como o v1 fazia.
   *   Backups e PIN antigos não leem dados novos.
   * - Aparelho sincronizado (ID-036): M precisa continuar o mesmo para os outros aparelhos; só reembrulha M com o
   *   PIN novo (nenhum registro é recifrado, IVs não mudam). As outras abas detectam pelo cabeçalho (M2).
   */
  async changePin(currentPin: string, newPin: string): Promise<{ droppedContacts: number }> {
    const invalid = validateNewPin(newPin);
    if (invalid) throw new UserError(invalid);
    await this.verifyPin(currentPin);
    if (await this.syncActive()) {
      const base = this.header;
      if (base.version !== 2) throw new UserError('Repare os registros corrompidos antes de trocar o PIN.');
      // PBKDF2 (lento) antes de entrar na trava: não segura as outras abas durante a derivação.
      const next = await rewrapMaster(base, currentPin, newPin);
      await this.exclusive(async () => {
        if (!sameVaultHeader(base, this.header)) throw new UserError('Os dados mudaram durante a troca de PIN. Tente de novo.');
        await this.write(['meta'], (tx, add) => {
          add(tx.objectStore('meta').put(next, 'vault'));
        });
        this.header = next;
        this.coord.announce('pin-changed');
        this.emit();
      });
      return { droppedContacts: 0 };
    }
    const next = await createVault(newPin);
    const done = await this.exclusive(() => this.rekey(next, false));
    return { droppedContacts: done.droppedContacts };
  }

  /** Sincronização ligada neste aparelho? (ID-036 grava `meta['sync-config']`.) */
  private async syncActive(): Promise<boolean> {
    return (await this.db.get('meta', 'sync-config')) !== undefined;
  }

  /**
   * "M local novo": gera um M novo e recifra tudo com ele (documento, 3.3 e 3.8/N14). Pede o PIN porque o
   * M novo é embrulhado por ele. Sem `dropUnreadable`, registros corrompidos abortam a operação
   * (UnreadableRecordsError) e nada é gravado. Telefones ilegíveis são sempre descartados e contados.
   */
  async renewLocalMaster(pin: string, opts: { dropUnreadable?: boolean } = {}): Promise<{ droppedContacts: number; dropped: UnreadableRecord[] }> {
    await this.verifyPin(pin);
    const next = await createVault(pin); // PBKDF2 antes da trava
    const done = await this.exclusive(() => this.rekey(next, opts.dropUnreadable ?? false));
    return { droppedContacts: done.droppedContacts, dropped: done.dropped };
  }

  /**
   * Reparar (N13): exige o PIN e descarta os registros ilegíveis. No cofre v1 isso também conclui a migração
   * (M novo); no v2 só apaga os ilegíveis (sem M novo, sem recifrar o resto). Encomenda cuja assinatura foi
   * apagada mantém o status e ganha o evento "assinatura perdida (reparo)"; ajustes ilegíveis voltam ao padrão.
   * A tela oferece antes a cópia bruta (`exportUnreadableCopy`) e avisa que eles não entram no backup.
   */
  async repair(pin: string): Promise<{ droppedContacts: number; dropped: UnreadableRecord[] }> {
    await this.verifyPin(pin);
    const next = this.header.version === 1 ? await createVault(pin) : undefined;
    const done = await this.exclusive(() => this.rekey(next, true));
    return { droppedContacts: done.droppedContacts, dropped: done.dropped };
  }

  /** Registros ilegíveis como estão no banco (cifrados). */
  listUnreadable(): Promise<UnreadableRecord[]> {
    return this.exclusive(() => scanUnreadable(this.db, this.key));
  }

  /**
   * Backup atual (v3): exige o PIN (a chave de backup nova é embrulhada por ele) e o confere, contando no bloqueio.
   * Recusa se algo não decifra ou não valida (o arquivo não restauraria): use Reparar antes.
   */
  async backup(pin: string): Promise<Blob> {
    await this.verifyPin(pin);
    const expected = this.header; // cofre de quando o PIN foi conferido
    const backupKey = await createBackupKey(pin); // PBKDF2 antes da trava
    return this.exclusive(() => exportBackup(this.db, this.key, backupKey, { expected }));
  }

  /** Arquivo com os bytes cifrados dos registros ilegíveis, exatamente como estão no banco. */
  exportUnreadableCopy(): Promise<Blob> {
    return this.exclusive(async () => exportUnreadableCopy(await scanUnreadable(this.db, this.key)));
  }

  /** Confere o PIN (conta no bloqueio progressivo) e lança se não abrir o cofre. Fora da fila: attemptPin pega a trava. */
  private async verifyPin(pin: string): Promise<void> {
    if (!pin) throw new WrongPinError();
    const r = await this.checkPin(pin);
    if (r.ok) return;
    if (r.reason === 'wrong') throw new WrongPinError();
    throw new UserError('Muitas tentativas. Aguarde.');
  }

  /** Dentro da fila: recifra tudo com o cofre `next` e troca a chave desta sessão só depois do commit. */
  private async rekey(next: Awaited<ReturnType<typeof createVault>> | undefined, dropUnreadable: boolean): Promise<RekeyResult> {
    const result = await rekeyAll({
      db: this.db,
      oldKey: this.key,
      expected: this.header,
      next,
      dropUnreadable,
      onHeaderMismatch: () => this.invalidate(),
    });
    if (next) {
      this.key = next.keys.data;
      this.header = next.header;
    }
    this.packages = new Map(result.packages.map((p) => [p.record.id, p.record]));
    // chave nova (ou registros regravados): repovoa o cache com os registros gravados
    this.cache = new Map(result.packages.map((p) => [p.record.id, cached(p.stored, p.record)]));
    this.unreadable = { dangling: 0, packages: 0, signatures: 0, contacts: 0, settings: 0 };
    this.currentSettings = result.settings;
    if (next || result.settings.lastOperator) this.operator = result.settings.lastOperator;
    if (next) this.coord.announce('pin-changed');
    this.emit();
    return result;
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
    abortSyncRequests(); // bloquear derruba qualquer requisição de sincronização em andamento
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

  /**
   * Confere (dentro da trava) que o cabeçalho do banco é, byte a byte, o desta sessão e que a chave ainda o abre
   * (M2: a troca de PIN no cofre v2 não muda a chave de dados; só a comparação de bytes a detecta). Cobre as leituras.
   */
  private async assertVaultCurrent(): Promise<void> {
    const header = (await this.db.get('meta', 'vault')) as VaultHeader | undefined;
    if (header && sameVaultHeader(header, this.header) && (await keyOpensHeader(this.key, header))) return;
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
    let changed = false;
    let unreadable = 0;
    for (const r of stored) {
      let entry = this.cache.get(r.id);
      if (!matches(entry, r)) {
        try {
          const record = parsePackage(await decryptJson<unknown>(this.key, r, pkgContext(r.id)));
          if (record.id !== r.id) throw new UserError('id');
          entry = cached(r, record);
        } catch {
          unreadable++; // ilegível: fica fora da lista (o Reparar trata)
          continue;
        }
        changed = true;
      }
      cache.set(r.id, entry);
      list.push(entry.record);
    }
    if (cache.size !== this.cache.size) changed = true;
    if (!this.disposed) this.unreadable.packages = unreadable;
    return { list, cache, changed };
  }

  private contactKey(block: string, unit: string): string {
    if (!normalizeUnit(unit)) throw new UserError('Informe o apartamento.');
    return unitKey(block, unit);
  }

  private async readContactsLenient(): Promise<{ records: ContactRecord[]; unreadable: StoredRecord[] }> {
    const r = await decryptContactsLenient(this.key, await this.db.getAll('contacts'));
    if (!this.disposed) this.unreadable.contacts = r.unreadable.length;
    return r;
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
    if (!stored) return { ...DEFAULT_SETTINGS };
    try {
      return parseSettings(await decryptJson<unknown>(this.key, stored, SETTINGS_CONTEXT), 'lenient');
    } catch {
      return { ...DEFAULT_SETTINGS }; // ilegível: segue com o padrão; a próxima gravação ou o Reparar a substitui
    }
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
      try {
        entry = cached(stored, parsePackage(await decryptJson<unknown>(this.key, stored, pkgContext(id))));
      } catch {
        throw new UserError('Encomenda ilegível. Use Reparar em Ajustes.');
      }
      this.cache.set(id, entry);
    }
    if (this.packages.get(id) !== entry.record) {
      this.packages.set(id, entry.record);
      this.emit();
    }
    return entry.record;
  }

  private async writeSettings(patch: Partial<Settings>): Promise<void> {
    if (this.unreadable.settings > 0) throw new UserError('Ajustes corrompidos. Use Reparar em Ajustes.');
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
export async function initializeVault(db: Db, pin: string, coord: TabCoordinator = browserCoordinator()): Promise<VaultKeys> {
  const { header, keys } = await createVault(pin);
  await coord.withWriteLock(async () => {
    if (await readVaultHeader(db)) throw new UserError('O app já foi configurado em outra janela.');
    await db.put('meta', header satisfies VaultHeader, 'vault');
  });
  coord.announce('created');
  return keys;
}
