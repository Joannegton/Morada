import { UserError } from '../errors';
import {
  createVault,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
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
import type { Db, StoredRecord } from './database';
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

  private constructor(
    private readonly db: Db,
    private key: CryptoKey,
    private packages: Map<string, PackageRecord>,
    private currentSettings: Settings,
    public operator: string,
  ) {}

  static async open(db: Db, key: CryptoKey): Promise<Session> {
    const stored = (await db.get('meta', 'settings')) as StoredRecord | undefined;
    const settings = stored
      ? parseSettings(await decryptJson<unknown>(key, stored, SETTINGS_CONTEXT), 'lenient')
      : { ...DEFAULT_SETTINGS };
    const records = await db.getAll('packages');
    const packages = new Map<string, PackageRecord>();
    for (const r of records) {
      packages.set(r.id, await decryptJson<PackageRecord>(key, r, pkgContext(r.id)));
    }
    return new Session(db, key, packages, settings, settings.lastOperator);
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

  async loadSignature(signatureId: string): Promise<Blob> {
    const stored = await this.db.get('signatures', signatureId);
    if (!stored) throw new UserError('Assinatura não encontrada.');
    const bytes = await decryptBytes(this.key, stored, sigContext(signatureId));
    return new Blob([bytes], { type: 'image/png' });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---------- escrita ----------

  async setOperator(name: string): Promise<void> {
    const clean = cleanText(name, LIMITS.operator);
    if (!clean) throw new UserError('Informe seu nome.');
    this.operator = clean;
    await this.updateSettings({ lastOperator: clean });
  }

  async updateSettings(patch: Partial<Settings>): Promise<void> {
    const next = { ...this.currentSettings, ...patch };
    const sealed = await encryptJson(this.key, next, SETTINGS_CONTEXT);
    await this.db.put('meta', { id: SETTINGS_CONTEXT, ...sealed }, 'settings');
    this.currentSettings = next;
    this.emit();
  }

  async receive(input: NewPackageInput): Promise<PackageRecord> {
    const existing = this.findPendingByCode(input.code);
    if (existing) throw new DuplicatePackageError(existing);
    const record = createPackage(input, this.requireOperator(), new Date(), crypto.randomUUID());
    await this.db.put('packages', await sealPackage(this.key, record));
    this.packages.set(record.id, record);
    if (record.block !== this.currentSettings.lastBlock) await this.updateSettings({ lastBlock: record.block });
    this.emit();
    return record;
  }

  /** Baixa várias encomendas com uma única assinatura, tudo ou nada. */
  async deliver(ids: string[], pickedUpBy: string, signaturePng: Bytes): Promise<void> {
    if (ids.length === 0) throw new UserError('Selecione ao menos uma encomenda.');
    if (!cleanText(pickedUpBy, LIMITS.name)) throw new UserError('Informe o nome de quem está retirando.');
    const operator = this.requireOperator();
    const now = new Date();
    const signatureId = crypto.randomUUID();
    const updated = ids.map((id) => markDelivered(this.mustGet(id), pickedUpBy, signatureId, operator, now));

    const sealedSignature = { id: signatureId, ...(await encryptBytes(this.key, signaturePng, sigContext(signatureId))) };
    const sealedPackages = await Promise.all(updated.map((p) => sealPackage(this.key, p)));

    const tx = this.db.transaction(['packages', 'signatures'], 'readwrite');
    await Promise.all([
      tx.objectStore('signatures').put(sealedSignature),
      ...sealedPackages.map((r) => tx.objectStore('packages').put(r)),
      tx.done,
    ]);
    for (const p of updated) this.packages.set(p.id, p);
    this.emit();
  }

  async close(id: string, status: 'devolvido' | 'cancelado', reason: string): Promise<void> {
    await this.replace(markClosed(this.mustGet(id), status, reason, this.requireOperator(), new Date()));
  }

  async moveToUnit(id: string, block: string, unit: string): Promise<void> {
    await this.replace(changeUnit(this.mustGet(id), block, unit, this.requireOperator(), new Date()));
  }

  /** Remove registros baixados há mais tempo que o prazo de retenção. Retorna quantos saíram. */
  async purgeExpired(now = new Date()): Promise<number> {
    const expired = [...this.packages.values()].filter((p) => isExpired(p, this.currentSettings.retentionDays, now));
    if (expired.length === 0) return 0;
    const expiredIds = new Set(expired.map((p) => p.id));
    const stillUsed = new Set(
      [...this.packages.values()].filter((p) => !expiredIds.has(p.id) && p.signatureId).map((p) => p.signatureId),
    );
    const signatures = new Set(expired.map((p) => p.signatureId).filter((s): s is string => !!s && !stillUsed.has(s)));

    const tx = this.db.transaction(['packages', 'signatures'], 'readwrite');
    await Promise.all([
      ...expired.map((p) => tx.objectStore('packages').delete(p.id)),
      ...[...signatures].map((s) => tx.objectStore('signatures').delete(s)),
      tx.done,
    ]);
    for (const id of expiredIds) this.packages.delete(id);
    this.emit();
    return expired.length;
  }

  /** Confere o PIN atual contra o cabeçalho gravado; conta no bloqueio progressivo; não troca a chave da sessão. */
  async checkPin(pin: string): Promise<PinCheck> {
    const r = await attemptPin(this.db, pin);
    return r.ok ? { ok: true } : r;
  }

  lockedUntil(): Promise<number> {
    return lockedUntil(this.db);
  }

  /** Troca o PIN recifrando tudo com a chave nova, numa transação só. */
  async changePin(newPin: string): Promise<void> {
    const { header, key } = await createVault(newPin);
    const packages = await Promise.all([...this.packages.values()].map((p) => sealPackage(key, p)));
    const signatures: StoredRecord[] = [];
    for (const s of await this.db.getAll('signatures')) {
      const plain = await decryptBytes(this.key, s, sigContext(s.id));
      signatures.push({ id: s.id, ...(await encryptBytes(key, plain, sigContext(s.id))) });
    }
    const settings = { id: SETTINGS_CONTEXT, ...(await encryptJson(key, this.currentSettings, SETTINGS_CONTEXT)) };

    const tx = this.db.transaction(['meta', 'packages', 'signatures'], 'readwrite');
    await Promise.all([
      tx.objectStore('meta').put(header, 'vault'),
      tx.objectStore('meta').put(settings, 'settings'),
      ...packages.map((r) => tx.objectStore('packages').put(r)),
      ...signatures.map((r) => tx.objectStore('signatures').put(r)),
      tx.done,
    ]);
    this.key = key;
  }

  // ---------- internos ----------

  private async replace(record: PackageRecord): Promise<void> {
    await this.db.put('packages', await sealPackage(this.key, record));
    this.packages.set(record.id, record);
    this.emit();
  }

  private mustGet(id: string): PackageRecord {
    const p = this.packages.get(id);
    if (!p) throw new UserError('Encomenda não encontrada.');
    return p;
  }

  private requireOperator(): string {
    if (!this.operator) throw new UserError('Informe quem está no turno.');
    return this.operator;
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }
}

/** Primeira configuração: cria o cofre e grava o cabeçalho. */
export async function initializeVault(db: Db, pin: string): Promise<CryptoKey> {
  const { header, key } = await createVault(pin);
  await db.put('meta', header satisfies VaultHeader, 'vault');
  return key;
}
