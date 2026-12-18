import { UserError, VaultChangedError } from '../errors';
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
  type NewPackageInput,
} from '../domain/packages';
import { DEFAULT_SETTINGS, type PackageRecord, type Settings } from '../domain/types';
import { parseSettings } from '../domain/settings';
import { atomicWrite, type StoreName, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { readVaultHeader, wipe, type Db, type StoredRecord } from './database';
import { pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import { attemptPin, lockedUntil, type PinAttempt } from './pin';

export type PinCheck = { ok: true } | Exclude<PinAttempt, { ok: true }>;

async function sealPackage(key: CryptoKey, p: PackageRecord): Promise<StoredRecord> {
  return { id: p.id, ...(await encryptJson(key, p, pkgContext(p.id))) };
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
    for (const r of records) {
      packages.set(r.id, await decryptJson<PackageRecord>(key, r, pkgContext(r.id)));
    }
    return new Session(db, key, packages, settings, settings.lastOperator, coord, header);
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
        const sealedSettings = { id: SETTINGS_CONTEXT, ...(await encryptJson(this.key, nextSettings, SETTINGS_CONTEXT)) };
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
      for (const p of updated) this.packages.set(p.id, p);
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
      for (const id of expiredIds) this.packages.delete(id);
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
  async changePin(newPin: string): Promise<void> {
    // PBKDF2 (lento) antes de entrar na trava: não segura as outras abas durante a derivação.
    const { header, key } = await createVault(newPin);
    return this.exclusive(async () => {
      const oldKey = this.key;

      const plainPackages: PackageRecord[] = [];
      for (const r of await this.db.getAll('packages')) {
        plainPackages.push(await decryptJson<PackageRecord>(oldKey, r, pkgContext(r.id)));
      }
      const settingsNow = await this.readSettings();
      const packages = await Promise.all(plainPackages.map((p) => sealPackage(key, p)));
      const signatures: StoredRecord[] = [];
      for (const s of await this.db.getAll('signatures')) {
        const plain = await decryptBytes(oldKey, s, sigContext(s.id));
        signatures.push({ id: s.id, ...(await encryptBytes(key, plain, sigContext(s.id))) });
      }
      const settings = { id: SETTINGS_CONTEXT, ...(await encryptJson(key, settingsNow, SETTINGS_CONTEXT)) };

      await this.write(['meta', 'packages', 'signatures'], (tx, add) => {
        add(tx.objectStore('meta').put(header, 'vault'));
        add(tx.objectStore('meta').put(settings, 'settings'));
        for (const r of packages) add(tx.objectStore('packages').put(r));
        for (const r of signatures) add(tx.objectStore('signatures').put(r));
      });
      // só depois de confirmado: se falhar, a chave antiga e o estado em memória continuam valendo
      this.key = key;
      this.header = header;
      this.packages = new Map(plainPackages.map((p) => [p.id, p]));
      this.currentSettings = settingsNow;
      this.coord.announce('pin-changed');
      this.emit();
    });
  }

  // ---------- internos ----------

  /** Apaga o banco inteiro dentro da fila e encerra a sessão (nada enfileirado depois grava). */
  wipe(): Promise<void> {
    return this.exclusive(async () => {
      await wipe(this.db); // já estamos dentro da trava: nada de wipeAll aqui (a trava não é reentrante)
      this.disposed = true;
      this.coord.announce('wiped');
    });
  }

  /** Marca a sessão como encerrada: tarefas que ainda não começaram são rejeitadas; a em andamento termina. */
  dispose(): void {
    this.disposed = true;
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
  private write(stores: StoreName[], fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void): Promise<void> {
    return atomicWrite(this.db, stores.includes('meta') ? stores : ['meta', ...stores], fill, {
      accept: (h) => !!h && sameVaultHeader(h, this.header),
      reject: () => this.invalidate(),
    });
  }

  /** Lê todas as encomendas do banco, decifra e sincroniza o mapa em memória (avisa a tela se mudou). */
  private async syncPackages(): Promise<PackageRecord[]> {
    const list: PackageRecord[] = [];
    for (const r of await this.db.getAll('packages')) {
      list.push(await decryptJson<PackageRecord>(this.key, r, pkgContext(r.id)));
    }
    const same =
      list.length === this.packages.size && list.every((p) => JSON.stringify(this.packages.get(p.id)) === JSON.stringify(p));
    if (!same) {
      this.packages = new Map(list.map((p) => [p.id, p]));
      this.emit();
    }
    return list;
  }

  /** Ajustes como estão no banco agora (outra janela pode ter mudado algo desde que a sessão abriu). */
  private async readSettings(): Promise<Settings> {
    const stored = (await this.db.get('meta', 'settings')) as StoredRecord | undefined;
    return stored
      ? parseSettings(await decryptJson<unknown>(this.key, stored, SETTINGS_CONTEXT), 'lenient')
      : { ...DEFAULT_SETTINGS };
  }

  /** Encomenda como está no banco agora; sincroniza o mapa em memória (some, se outra janela removeu). */
  private async fresh(id: string): Promise<PackageRecord> {
    const stored = await this.db.get('packages', id);
    if (!stored) {
      if (this.packages.delete(id)) this.emit();
      throw new UserError('Encomenda não encontrada.');
    }
    const record = await decryptJson<PackageRecord>(this.key, stored, pkgContext(id));
    if (JSON.stringify(this.packages.get(id)) !== JSON.stringify(record)) {
      this.packages.set(id, record);
      this.emit();
    }
    return record;
  }

  private async writeSettings(patch: Partial<Settings>): Promise<void> {
    const next = { ...(await this.readSettings()), ...patch };
    const sealed = await encryptJson(this.key, next, SETTINGS_CONTEXT);
    await this.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').put({ id: SETTINGS_CONTEXT, ...sealed }, 'settings'));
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
