import { RotationUnreadableError, SyncAbortedError, UnreadableContactsError, UserError, VaultChangedError, VaultKeyMismatchError, VaultTamperedError } from '../errors';
import { openPendingRotation, sameLockAnchors, type PendingRotation } from '../crypto/rotation';
import { ROTATION_BLOCKS_TEXT } from '../domain/rotation';
import {
  createVault,
  createVaultFromMaster,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  keyOpensHeader,
  MASTER_BYTES,
  randomBytes,
  rewrapMaster,
  unwrapMasterBytes,
  validateNewPin,
  WrongPinError,
  type Bytes,
  type VaultHeaderV2,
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
import { DEFAULT_SETTINGS, type AuditEvent, type PackageRecord, type Settings } from '../domain/types';
import { parseSettings } from '../domain/settings';
import { normalizeContactEntries, parseContactRecord, pickLatestPerUnit, type ContactEntry, type ContactRecord } from '../domain/contacts';
import { normalizeStaffInput, staffConflict, type StaffInput, type StaffRecord } from '../domain/staff';
import { canonicalJson } from '../domain/canonical';
import { syncPinProblem } from '../domain/sync-pin';
import { samePassword, validateNewPassword } from '../domain/password';
import { atomicWrite, type StoreName, type VaultGuard, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { createBackupKey } from '../crypto/backup-key';
import { exportBackup, exportUnreadableCopy } from './backup';
import { ALL_STORES, clearAllStores, wipe, type Db, type MigrationBlocked, type StoredRecord } from './database';
import { closeAdmin, createSharedLockVault, openAdminLock, promoteFromShared, rewrapAllLocks, rotateAdminKey, unwrapLockMasterBytes, type VaultHeaderV4 } from '../crypto/locks';
import { assertEpochNotBehind, assertNotDowngraded, assertVaultEpoch, markVaultV4, newVaultBaseEpoch, readStoredHeader, sameStoredHeader, sealVaultEpoch, VAULT_EPOCH_KEY, type StoredVaultHeader } from './vault-header';
import { ADMIN_ONLY_TEXT, assertCanChangeMaster, CHANGED_TEXT, withAdmin } from './vault-admin';
import { lockInfoOf, newStaffNumberProblem, planAdminPerson, rosterProblems, sharedOperatorBlocked, sharedOperatorMessage, staffEditProblem } from '../domain/lock-roster';
import { decryptContactsLenient, decryptStaffLenient, rekeyAll, scan, scanUnreadable, type RekeyArgs, type RekeyResult, type UnreadableRecord } from './rekey';
import { parsePackage } from '../domain/package-parse';
import { auditContext, contactContext, pkgContext, SETTINGS_CONTEXT, sigContext, staffContext } from './contexts';
import { parseAuditBody } from '../domain/sync-envelope';
import { abortSyncRequests } from './sync-transport';
import { sha256, toHex } from '../crypto/keys';
import { isAuditExpired, isPackageExpired, canPurgeSignatureLocally, signaturesLeftOrphan, type LocalPackages } from '../domain/sync-rules';
import { condoFieldsChanged, normalizeCondoFields } from '../domain/sync-normalize';
import { infoContext, auditKey, clearSyncAux, clearSyncData, clearSyncMarkers, hasPendingRotation, markDirty, pendingRotationState, readPendingSeen, samePendingSeen, type PendingSeen, openInfo, readMetaGroup, readPendingRotation, readSyncConfig, ridHexOf, sealInfo, sealSyncConfig, type SyncTouch, type TouchSpec } from './sync-store';
import { JOIN_SETTINGS_AT, type SyncConfig } from '../domain/sync-config';
import type { SyncHost } from './sync-host';
import { buildLoginIndex, indexPeople, readLoginIndex, staffFingerprint, writeLoginIndex } from './login-index';
import { adminExit, adminExitPlan, canRetireShared, changeOwnPassword, createPersonPin, retireStatus, peopleWithoutPin, removePersonPin, removePersonWithPin, resetPersonPin, retireSharedPin, type AdminExitInput, type AdminExitPlan, type LockHost, type OwnPasswordOptions, type Progress, type RemoveOptions } from './staff-locks';
import { attemptPin, attemptWith, bindSharedLock, lockedUntil, openedLockOf, pinFailure, type PinAttempt } from './pin';

const SYNC_FIRST_TEXT = 'Saia da sincronização antes. Chame o síndico.';
const REPAIR_SYNC_TEXT = 'Para reparar, este aparelho precisa sair da sincronização. Chame o síndico.';

/** Cofre novo para o `rekey`: v2 (PIN único) ou v4 (fechaduras, só sobre v4). */
type NextVault = { header: VaultHeaderV2 | VaultHeaderV4; keys: VaultKeys };

/** Quem vira síndico na promoção: membro ativo com papel síndico (usuário só se ainda não tem) ou pessoa nova. */
export type PromoteTarget = { staffId: string; username?: string } | { name: string; username: string };

export type PinCheck = { ok: true } | Exclude<PinAttempt, { ok: true }>;

async function seal(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

const sealPackage = (key: CryptoKey, p: PackageRecord) => seal(key, p.id, pkgContext(p.id), p);

/** Marca de uma encomenda gravada aqui: a baixa feita neste aparelho conta como vista no instante dela. */
function pkgTouch(p: PackageRecord, replace: boolean): TouchSpec {
  return { kind: 'pkg', id: p.id, replace, info: p.status !== 'aguardando' && p.deliveredAt ? { closedSeenAt: p.deliveredAt } : {} };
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
  /** Chave de ids (HMAC) do cofre v2; ausente no v1 (sem sincronização possível). */
  private ridKey: CryptoKey | undefined;
  /** Este aparelho sincroniza? Só decide se vale calcular o que marcar; a transação confere de novo. */
  private syncOn = false;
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
  private unreadable: Record<'packages' | 'signatures' | 'contacts' | 'staff' | 'settings' | 'dangling', number> = {
    dangling: 0, // encomendas que citam assinatura inexistente
    packages: 0,
    signatures: 0,
    contacts: 0,
    staff: 0,
    settings: 0,
  };

  private constructor(
    private readonly db: Db,
    private key: CryptoKey,
    private packages: Map<string, PackageRecord>,
    private currentSettings: Settings,
    private currentOperator: string,
    private readonly coord: TabCoordinator,
    /** Cabeçalho do cofre que esta sessão conhece (abertura ou última troca de PIN dela). */
    private header: StoredVaultHeader,
    /** Fechadura que abriu esta sessão (sempre 0 no v1/v2). É o número autenticado (o nome da equipe não é). */
    public readonly lockNumber: number = 0,
    /** Pessoa da equipe dona da fechadura (só fechadura 1 a 99), só em memória. */
    public readonly staffId: string | undefined = undefined,
  ) {}

  /**
   * Abre a sessão com um retrato único do banco (uma transação) e confere que a chave ainda é a do
   * cabeçalho gravado: se outra janela trocou o PIN, restaurou ou apagou, rejeita com VaultChangedError.
   * Também recusa (sem gravar nada): rebaixamento para v1/v2 num aparelho que já foi v4 (R3, VaultTamperedError). No v4,
   * VaultKeyMismatchError se: epoch do cabeçalho menor que a maior já vista (marcador local); canário `vault-epoch` ausente,
   * ilegível ou diferente do cabeçalho (R15); qualquer registro que não autentica com a chave (R8 estrito). v1/v2 como sempre.
   * No v4 a fechadura que abriu vem amarrada às `keys` por `attemptPin` (`openedLockOf`); sem ela, ou se não existe no
   * cabeçalho, recusa. A 0 segue o fluxo de hoje ("Quem está no turno?"); de 1 a 99 exige EXATAMENTE uma pessoa ativa da
   * equipe com o mesmo número, que passa a ser o operador (e `setOperator` é recusado).
   */
  static async open(db: Db, keys: VaultKeys, coord: TabCoordinator = browserCoordinator()): Promise<Session> {
    const key = keys.data;
    // O cabeçalho é lido antes e depois do scan: se outra aba trocou o cofre no meio (recifragem), refaz,
    // em vez de acusar registros "corrompidos" que apenas estavam com outra chave. As conferências do v4 rodam no mesmo
    // intervalo e só valem se o cabeçalho continuou o mesmo; se mudou, é VaultChangedError, nunca VaultKeyMismatchError.
    let header: StoredVaultHeader | undefined;
    let found: Awaited<ReturnType<typeof scan>> | undefined;
    let v4Problem: unknown = null;
    for (let attempt = 0; attempt < 3 && !found; attempt++) {
      const before = await readStoredHeader(db);
      if (!before) throw new VaultChangedError();
      await assertNotDowngraded(db, before);
      if (!(await keyOpensHeader(key, before))) throw new VaultChangedError();
      const snapshot = await scan(db, key, { light: true });
      let problem: unknown = null;
      if (before.version === 4) {
        try {
          await assertV4Consistent(db, key, before, snapshot);
        } catch (e) {
          problem = e;
        }
      }
      const after = await readStoredHeader(db);
      if (after && sameStoredHeader(before, after)) {
        header = before;
        found = snapshot;
        v4Problem = problem;
      }
    }
    if (!header || !found) throw new VaultChangedError();
    if (v4Problem) throw v4Problem;
    if (header.version === 4) {
      assertEpochNotBehind(header);
      markVaultV4(header.epoch);
    }
    const { lock, person } = resolveOpener(header, keys, found.staff);
    const operator = person?.name;
    const staffId = person?.id;
    // Ajustes ausentes ou que não decifram: padrão (os que não decifram são contados como ilegíveis).
    const settings = found.settings ?? { ...DEFAULT_SETTINGS };
    const packages = new Map(found.packageEntries.map((e) => [e.record.id, e.record]));
    const cache = new Map(found.packageEntries.map((e) => [e.record.id, cached(e.stored, e.record)]));
    const session = new Session(db, key, packages, settings, operator ?? settings.lastOperator, coord, header, lock, staffId);
    session.cache = cache;
    session.ridKey = keys.rid;
    session.syncOn = keys.rid !== undefined && (await readSyncConfig(db, key)) !== null;
    for (const u of found.unreadable) session.unreadable[u.store]++;
    session.unreadable.dangling = found.dangling.length;
    return session;
  }

  // ---------- leitura ----------

  get settings(): Settings {
    return this.currentSettings;
  }

  /** Todos os registros, sem ordenar (quem precisa de ordem própria, como o Histórico, ordena sozinho). */
  all(): PackageRecord[] {
    return [...this.packages.values()];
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

  /** Equipe cadastrada (ativas e removidas), como está no banco agora. Ilegíveis ficam de fora. */
  listStaff(): Promise<StaffRecord[]> {
    return this.exclusive(async () => (await this.readStaffLenient()).records);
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

  /** Quem está no turno (fechadura pessoal: o nome da pessoa da equipe). */
  get operator(): string {
    return this.currentOperator;
  }

  /**
   * Lê o cabeçalho GRAVADO agora (nunca o da abertura): permissão e fechaduras valem pelo que está no banco.
   * v1/v2: PIN único manda no cofre (administração, sem fechaduras de pessoas).
   */
  private async lockState(): Promise<{ admin: boolean; numbers: number[] }> {
    const h = await readStoredHeader(this.db);
    if (!h) throw new UserError(CHANGED_TEXT);
    if (h.version !== 4) {
      if (this.header.version === 4) throw new VaultTamperedError(); // rebaixamento: nunca vira "PIN único = administração"
      return { admin: true, numbers: [] };
    }
    return {
      admin: h.locks.some((l) => l.number === this.lockNumber && l.wrappedSigning !== undefined),
      numbers: h.locks.map((l) => l.number).filter((n) => n >= 1),
    };
  }

  /** Números de pessoas (1 a 99) que já têm fechadura. Dica para a tela; a regra vale na gravação. */
  lockedNumbers(): Promise<number[]> {
    return this.exclusive(async () => (await this.lockState()).numbers);
  }

  /** Nomes que a sessão da fechadura 0 pode escolher como operador: fora quem tem PIN próprio (D7). */
  operatorChoices(): Promise<StaffRecord[]> {
    return this.exclusive(async () => {
      const { records } = await this.readStaffLenient();
      if (this.lockNumber !== 0) return records;
      const { numbers } = await this.lockState();
      return records.filter((p) => !(p.active && numbers.includes(p.number)));
    });
  }

  setOperator(name: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.staffId !== undefined) throw new UserError('O seu nome vem do número do PIN.');
      const clean = cleanText(name, LIMITS.operator);
      if (!clean) throw new UserError('Informe seu nome.');
      if (this.lockNumber === 0) {
        const { numbers } = await this.lockState();
        if (numbers.length > 0 && sharedOperatorBlocked(clean, (await this.readStaffLenient()).records, numbers)) {
          throw new UserError(sharedOperatorMessage(clean));
        }
      }
      // Ajustes ilegíveis: não grava (não sobrescreve); o nome do turno fica só em memória.
      if (this.unreadable.settings === 0) await this.writeSettings({ lastOperator: clean });
      this.currentOperator = clean;
    });
  }

  updateSettings(patch: Partial<Settings>): Promise<void> {
    return this.exclusive(() => this.writeSettings(patch));
  }

  /** Cadastra (sem `id`) ou edita uma pessoa da equipe. Número único entre as ativas. Não entra na sincronização. */
  saveStaff(input: StaffInput, id?: string): Promise<StaffRecord> {
    return this.exclusive(async () => {
      const { admin, numbers } = await this.lockState();
      if (!admin) throw new UserError(ADMIN_ONLY_TEXT); // antes de qualquer derivação, sem contar tentativa
      const clean = normalizeStaffInput(input);
      const { records } = await this.readStaffLenient();
      const current = id === undefined ? undefined : records.find((s) => s.id === id && s.active);
      if (id !== undefined && !current) throw new UserError('Pessoa não encontrada.');
      const problem = staffConflict(records, clean, id);
      if (problem) throw new UserError(problem);
      if (current) {
        const edit = staffEditProblem(current, clean, numbers.includes(current.number));
        if (edit) throw new UserError(edit);
      }
      if (!current || clean.number !== current.number) {
        const orphan = newStaffNumberProblem(clean.number, numbers);
        if (orphan) throw new UserError(orphan);
      }
      const record: StaffRecord = { id: id ?? crypto.randomUUID(), ...clean, active: true, updatedAt: new Date().toISOString() };
      const sealed = await seal(this.key, record.id, staffContext(record.id), record);
      await this.write(['staff'], (tx, add) => {
        add(tx.objectStore('staff').put(sealed));
      });
      return record;
    });
  }

  /**
   * Remove a pessoa: apaga o registro de verdade (sem marca de remoção). Enquanto a equipe não sincroniza não há
   * outro aparelho a avisar; o ID-063 decide a retenção das marcas. Idempotente.
   * Quem tem senha própria só sai com a senha do administrador (ID-058d): a senha e o registro saem na mesma transação, com a
   * troca de chave por padrão sem sync (`opt.changeKey`, ver `removePersonPin`).
   */
  async removeStaff(id: string, adminPassword?: string, opt: RemoveOptions = {}): Promise<void> {
    const locked = await this.exclusive(async () => {
      const { admin, numbers } = await this.lockState();
      if (!admin) throw new UserError(ADMIN_ONLY_TEXT);
      if ((await this.db.get('staff', id)) === undefined) return false;
      const person = (await this.readStaffLenient()).records.find((p) => p.id === id);
      if (!person && numbers.length > 0) throw new UserError('Registro ilegível. Chame o síndico.');
      if (person?.active && numbers.includes(person.number)) return true;
      await this.write(['staff'], (tx, add) => {
        add(tx.objectStore('staff').delete(id));
      });
      return false;
    });
    if (!locked) return;
    if (!adminPassword) throw new UserError('Quem tem senha só sai com a sua senha de administrador.');
    await removePersonWithPin(this.lockHost(), adminPassword, id, opt);
  }

  /** Cria a senha da pessoa neste aparelho (só administração; ver `staff-locks.ts`). */
  createPersonPin(adminPassword: string, staffId: string, newPassword: string, onProgress?: Progress): Promise<void> {
    return createPersonPin(this.lockHost(), adminPassword, staffId, newPassword, onProgress);
  }

  /** Redefine a senha de quem tem fechadura comum (só administração). */
  resetPersonPin(adminPassword: string, staffId: string, newPassword: string, onProgress?: Progress): Promise<void> {
    return resetPersonPin(this.lockHost(), adminPassword, staffId, newPassword, onProgress);
  }

  /** "Trocar minha senha" de quem entrou com fechadura pessoal (porteiro com confirmação do síndico; administrador sozinho). */
  changeOwnPassword(currentPassword: string, newPassword: string, opt: OwnPasswordOptions = {}): Promise<void> {
    return changeOwnPassword(this.lockHost(), currentPassword, newPassword, opt);
  }

  /** Remove a senha da pessoa (ela continua na equipe, sem senha). `changeKey`: troca a chave junto (R9). */
  removePersonPin(adminPassword: string, staffId: string, opt: RemoveOptions = {}): Promise<void> {
    return removePersonPin(this.lockHost(), adminPassword, staffId, opt);
  }

  /** Aposenta a senha da portaria (fechadura 0). Devolve quem da equipe ainda não tem senha própria. */
  retireSharedPin(adminPassword: string, opt: RemoveOptions = {}): Promise<StaffRecord[]> {
    return retireSharedPin(this.lockHost(), adminPassword, opt);
  }

  /** O que a saída de administrador faz com esta pessoa (quem fica, quem perde a senha). Só leitura, sem derivar nada. */
  adminExitPlan(leavingId: string): Promise<AdminExitPlan> {
    return adminExitPlan(this.lockHost(), leavingId);
  }

  /** Tira o acesso de um administrador (ID-058f). Todas as senhas mudam: a sessão se encerra ao fim e a tela bloqueia o app. */
  async adminExit(input: AdminExitInput): Promise<void> {
    await adminExit(this.lockHost(), input);
    this.dispose();
  }

  /** Pessoas ativas sem senha própria neste aparelho (cofre v4). */
  staffWithoutPin(): Promise<StaffRecord[]> {
    return peopleWithoutPin(this.lockHost());
  }

  /** Uma leitura: pode aposentar a senha da portaria e quem ainda não tem senha própria. */
  retireSharedStatus(): Promise<{ can: boolean; without: StaffRecord[] }> {
    return retireStatus(this.lockHost());
  }

  /** A senha da portaria ainda convive com senhas de pessoas (pode ser aposentada)? */
  canRetireSharedPin(): Promise<boolean> {
    return canRetireShared(this.lockHost());
  }

  /** O que `staff-locks.ts` usa da sessão: uma interface estreita, sem expor o estado privado. */
  private lockHost(): LockHost {
    return {
      db: this.db,
      coord: this.coord,
      lockNumber: this.lockNumber,
      staffId: this.staffId,
      session: () => this.header,
      queue: (fn) => this.exclusive(fn),
      queueFrom: (base, fn) => this.exclusiveFrom(base, fn),
      syncActive: () => this.syncActive(),
      inQueueReadStaff: () => this.readStaffLenient(),
      readFingerprint: async () => staffFingerprint((await this.db.getAll('staff')) as StoredRecord[]),
      inQueueAssertState: (local) => (local ? this.assertV4Local(SYNC_FIRST_TEXT) : this.assertV4Idle()),
      inQueueWriteHeader: (next, more) => this.writeHeaderV4(next, more),
      inQueueRekey: async (next, extra) => {
        await this.rekey(next, false, extra);
      },
      inQueueCommitted: () => {
        this.coord.announce('pin-changed');
        this.emit();
      },
      sealStaff: (record, key) => seal(key ?? this.key, record.id, staffContext(record.id), record),
    };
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
      const touches = await this.touches([{ kind: 'contact', id: key, replace: true }]);
      await this.write(
        ['contacts'],
        (tx, add) => {
          add(tx.objectStore('contacts').put(sealed));
          for (const d of duplicates) add(tx.objectStore('contacts').delete(d.id));
        },
        undefined,
        touches,
      );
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

  /**
   * Apaga todos os telefones (funciona mesmo com registros ilegíveis, que são só descartados).
   * Com sincronização, cada apartamento apagado vira exclusão lógica para os outros aparelhos.
   */
  clearContacts(): Promise<void> {
    return this.exclusive(async () => {
      const readable = this.ridKey ? (await this.readContactsLenient()).records : [];
      const touches = await this.contactDeletionTouches(readable);
      await this.write(
        ['contacts'],
        (tx, add) => {
          add(tx.objectStore('contacts').clear());
        },
        undefined,
        touches,
      );
    });
  }

  receive(input: NewPackageInput): Promise<PackageRecord> {
    return this.exclusive(async () => {
      // Duplicidade conferida contra o banco (outra aba pode ter registrado a mesma etiqueta).
      const existing = (await this.syncPackages()).find((p) => p.status === 'aguardando' && p.code === input.code);
      if (existing) throw new DuplicatePackageError(existing);
      const record = createPackage(input, this.requireOperator(), new Date(), crypto.randomUUID());
      const sealed = await sealPackage(this.key, record);
      const latest = await this.readSettings();
      const touches = await this.touches([pkgTouch(record, true)]);
      if (this.unreadable.settings > 0) {
        // Ajustes ilegíveis: não os sobrescreve; o último bloco fica só em memória.
        await this.write(['packages'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
        }, undefined, touches);
        this.currentSettings = { ...this.currentSettings, lastBlock: record.block };
      } else if (record.block !== latest.lastBlock) {
        const nextSettings = { ...latest, lastBlock: record.block };
        const sealedSettings = await seal(this.key, SETTINGS_CONTEXT, SETTINGS_CONTEXT, nextSettings);
        await this.write(['packages', 'meta'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
          add(tx.objectStore('meta').put(sealedSettings, 'settings'));
        }, undefined, touches);
        this.currentSettings = nextSettings;
      } else {
        await this.write(['packages'], (tx, add) => {
          add(tx.objectStore('packages').put(sealed));
        }, undefined, touches);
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
      // O SHA-256 do PNG vai junto da baixa: é o que permite aos outros aparelhos conferir a assinatura que receberem.
      const hash = toHex(await sha256(signaturePng));
      const updated = current.map((p) => ({ ...markDelivered(p, pickedUpBy, signatureId, operator, now), signatureHashes: { [signatureId]: hash } }));

      const sealedSignature = { id: signatureId, ...(await encryptBytes(this.key, signaturePng, sigContext(signatureId))) };
      const sealedPackages = await Promise.all(updated.map((p) => sealPackage(this.key, p)));
      const touches = await this.touches([{ kind: 'sig', id: signatureId, info: { seenAt: now.toISOString() } }, ...updated.map((p) => pkgTouch(p, true))]);

      await this.write(['packages', 'signatures'], (tx, add) => {
        add(tx.objectStore('signatures').put(sealedSignature));
        for (const r of sealedPackages) add(tx.objectStore('packages').put(r));
      }, undefined, touches);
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

  /** Devolve/cancela várias encomendas numa única transação, tudo ou nada. Se alguma já foi baixada, recusa todas. */
  closeMany(ids: string[], status: 'devolvido' | 'cancelado', reason: string): Promise<void> {
    return this.exclusive(async () => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) throw new UserError('Selecione ao menos uma encomenda.');
      const why = cleanText(reason, LIMITS.batchReason + 1);
      if (!why) throw new UserError('Informe o motivo.');
      if (why.length > LIMITS.batchReason) throw new UserError(`O motivo aceita até ${LIMITS.batchReason} caracteres.`);
      const operator = this.requireOperator();
      const now = new Date();
      const current = await Promise.all(unique.map((id) => this.fresh(id)));
      const updated = current.map((p) => markClosed(p, status, reason, operator, now));
      const sealed = await Promise.all(updated.map((p) => sealPackage(this.key, p)));
      const touches = await this.touches(updated.map((p) => pkgTouch(p, true)));
      await this.write(['packages'], (tx, add) => {
        for (const r of sealed) add(tx.objectStore('packages').put(r));
      }, undefined, touches);
      for (const [i, p] of updated.entries()) {
        this.packages.set(p.id, p);
        this.cache.set(p.id, cached(sealed[i]!, p));
      }
      this.emit();
    });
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
      if (this.syncOn) return this.purgeSynced(all, settings, now);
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

  /**
   * Expurgo com sincronização ligada (4.8): a retenção efetiva e o `closedSeenAt` decidem (nada some por data
   * remota), assinaturas só saem se este aparelho as viu há mais que a retenção, e cada saída vira tombstone
   * (encomendas, assinaturas e auditorias com mais de 365 dias).
   */
  private async purgeSynced(all: PackageRecord[], settings: Settings, now: Date): Promise<number> {
    const ridKey = this.ridKey;
    if (!ridKey) return 0;
    const [keys, entries] = await Promise.all([this.db.getAllKeys('sync'), this.db.getAll('sync')]);
    const byRid = new Map(keys.map((k, i) => [k, entries[i]!]));
    const infoOf = async (kind: 'pkg' | 'sig' | 'audit', id: string) => {
      const rid = await ridHexOf(ridKey, kind, id);
      return openInfo(this.key, rid, byRid.get(rid));
    };
    const days = settings.retentionDays;
    const withSeen: LocalPackages[] = [];
    for (const p of all) {
      const closedSeenAt = p.status === 'aguardando' ? undefined : (await infoOf('pkg', p.id))?.closedSeenAt;
      withSeen.push({ record: p, ...(closedSeenAt !== undefined && { closedSeenAt }) });
    }
    const expired = withSeen.filter((p) => isPackageExpired(p.record, p.closedSeenAt, days, now));
    const expiredIds = new Set(expired.map((p) => p.record.id));
    const remaining = all.filter((p) => !expiredIds.has(p.id));

    const sigIds = new Set<string>();
    for (const p of expired) {
      for (const s of [p.record.signatureId, ...(p.record.extraSignatureIds ?? [])]) if (s) sigIds.add(s);
    }
    const sigSeenAt: Record<string, string | undefined> = {};
    for (const id of sigIds) sigSeenAt[id] = (await infoOf('sig', id))?.seenAt;
    const sigDeletes = new Set<string>();
    for (const p of expired) for (const s of signaturesLeftOrphan(p.record, remaining, sigSeenAt, days, now)) sigDeletes.add(s);

    // Assinaturas órfãs (nenhuma encomenda as cita) há mais que a retenção e a carência.
    const referenced = new Set(all.flatMap((p) => [p.signatureId, ...(p.extraSignatureIds ?? [])]).filter((s): s is string => !!s));
    for (const id of await this.db.getAllKeys('signatures')) {
      if (referenced.has(id) || sigDeletes.has(id)) continue;
      const seenAt = (await infoOf('sig', id))?.seenAt;
      if (canPurgeSignatureLocally({ id, ...(seenAt !== undefined && { seenAt }) }, withSeen, days, now)) sigDeletes.add(id);
    }

    const auditDeletes: string[] = [];
    for (const [id, rec] of await this.readAudits()) {
      const seenAt = (await infoOf('audit', id))?.seenAt;
      if (isAuditExpired(rec.at, seenAt, now)) auditDeletes.push(id);
    }
    if (expired.length === 0 && sigDeletes.size === 0 && auditDeletes.length === 0) return 0;

    const purgedAt = now.toISOString();
    const touches = await this.touches([
      ...expired.map((p) => ({ kind: 'pkg' as const, id: p.record.id, tomb: true, replace: true, info: { purgedAt } })),
      ...[...sigDeletes].map((id) => ({ kind: 'sig' as const, id, tomb: true, replace: true, info: { purgedAt } })),
      ...auditDeletes.map((id) => ({ kind: 'audit' as const, id, tomb: true, replace: true, info: { purgedAt } })),
    ]);
    await this.write(
      ['packages', 'signatures', 'meta'],
      (tx, add) => {
        for (const p of expired) add(tx.objectStore('packages').delete(p.record.id));
        for (const s of sigDeletes) add(tx.objectStore('signatures').delete(s));
        for (const a of auditDeletes) add(tx.objectStore('meta').delete(auditKey(a)));
      },
      undefined,
      touches,
    );
    for (const id of expiredIds) {
      this.packages.delete(id);
      this.cache.delete(id);
    }
    this.emit();
    return expired.length;
  }

  /** Auditorias locais (id -> evento). Ilegíveis são ignoradas. */
  private async readAudits(): Promise<Map<string, AuditEvent>> {
    const out = new Map<string, AuditEvent>();
    for (const r of await readMetaGroup(this.db, 'audit')) {
      try {
        const rec = parseAuditBody(await decryptJson<unknown>(this.key, r, auditContext(r.id)));
        if (rec) out.set(r.id, rec);
      } catch {
        // ilegível: não decide nada
      }
    }
    return out;
  }

  /**
   * Registra um evento de auditoria deste aparelho (imutável; expurgado com mais de 365 dias). Com sincronização,
   * sobe para os outros aparelhos. Devolve o id.
   */
  addAudit(event: AuditEvent): Promise<string> {
    return this.exclusive(async () => {
      const id = crypto.randomUUID();
      const sealed = await seal(this.key, id, auditContext(id), event);
      const touches = await this.touches([{ kind: 'audit', id, info: { seenAt: event.at } }]);
      await this.write(['meta'], (tx, add) => {
        add(tx.objectStore('meta').put(sealed, auditKey(id)));
      }, undefined, touches);
      return id;
    });
  }

  /** Confere o PIN atual contra o cabeçalho gravado; conta no bloqueio progressivo; não troca a chave da sessão. */
  async checkPin(pin: string): Promise<PinCheck> {
    const r = await attemptPin(this.db, pin, Date.now, this.coord, { lock: this.lockNumber });
    return r.ok ? { ok: true } : r;
  }

  lockedUntil(): Promise<number> {
    return lockedUntil(this.db);
  }

  /** Versão do cofre desta sessão: 1 (legado, ainda não migrado), 2 ou 4 (fechaduras). */
  get vaultVersion(): 1 | 2 | 4 {
    return this.header.version;
  }

  /** Total de registros ilegíveis (encomendas, assinaturas, telefones e ajustes); 0 em condições normais. */
  get unreadableCount(): number {
    const u = this.unreadable;
    return u.packages + u.signatures + u.contacts + u.staff + u.settings + u.dangling;
  }

  /** A troca do M local depois de sair/ser removido da sincronização ainda está pendente? */
  async hasPendingRenewal(): Promise<boolean> {
    return (await this.db.get('meta', 'master-renewal')) !== undefined;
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
  async changePin(currentPin: string, newPin: string): Promise<{ droppedContacts: number; droppedStaff: number }> {
    if (this.header.version === 4) return this.changePinV4(currentPin, newPin);
    // Cofre v2: a senha nova segue a regra de senha (o PIN antigo de 6 a 9 dígitos não vale mais como novo).
    const invalid = validateNewPassword(newPin, { admin: false });
    if (invalid) throw new UserError(invalid);
    if (samePassword(newPin, currentPin)) throw new UserError('A senha nova precisa ser diferente da atual.');
    const syncing = await this.syncActive();
    const tooShort = syncing ? syncPinProblem(newPin) : null;
    if (tooShort) throw new UserError(tooShort);
    await this.verifyPin(currentPin);
    if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
    if (syncing) {
      const base = this.header;
      if (base.version !== 2) throw new UserError('Repare os registros corrompidos antes de trocar o PIN.');
      // PBKDF2 (lento) antes de entrar na trava: não segura as outras abas durante a derivação.
      const next = await rewrapMaster(base, currentPin, newPin);
      await this.exclusive(async () => {
        if (!sameStoredHeader(base, this.header)) throw new UserError('Os dados mudaram durante a troca de PIN. Tente de novo.');
        // De novo, já com a trava: uma troca de chave preparada entre a primeira conferência e aqui sela M′ com a KEK do PIN velho.
        if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
        await this.write(['meta'], (tx, add) => {
          add(tx.objectStore('meta').put(next, 'vault'));
        });
        this.header = next;
        this.coord.announce('pin-changed');
        this.emit();
      });
      return { droppedContacts: 0, droppedStaff: 0 };
    }
    const next = await createVault(newPin);
    const done = await this.exclusive(async () => {
      if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
      return this.rekey(next, false);
    });
    return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff };
  }

  /**
   * Troca de PIN no cofre v4 (só quando a fechadura desta sessão é a única do cofre, o caso do PIN compartilhado, nº 0).
   * Sempre `rotateAdminKey` (âncora e par de assinatura novos, recusa PIN igual): a chave de assinatura antiga deixa de valer.
   * - Com sincronização: só isso (M continua o mesmo para os outros aparelhos); PIN de 8 ou mais dígitos.
   * - Sem: depois `rewrapAllLocks` com M novo e recifragem de tudo (o PIN e o backup antigos não leem dados novos).
   * O PIN atual é conferido por `withAdmin` (conta no bloqueio). Cabeçalho e canário saem na mesma transação.
   */
  private async changePinV4(currentPin: string, newPin: string): Promise<{ droppedContacts: number; droppedStaff: number }> {
    const base = this.header;
    const number = this.lockNumber;
    if (base.version !== 4 || base.locks.length !== 1 || base.locks[0]!.number !== number) {
      throw new UserError('Para trocar o PIN, chame o síndico.');
    }
    if (!currentPin) throw new WrongPinError();
    const invalid = validateNewPassword(newPin, { admin: number !== 0 });
    if (invalid) throw new UserError(invalid);
    if (samePassword(newPin, currentPin)) throw new UserError('A senha nova precisa ser diferente da atual.');
    const syncing = await this.syncActive();
    const tooShort = syncing ? syncPinProblem(newPin) : null;
    if (tooShort) throw new UserError(tooShort);
    if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
    if (!syncing) await this.assertV4Local(SYNC_FIRST_TEXT); // M novo: o que depende do M atual (sync) não pode existir
    return withAdmin(
      this.db,
      number,
      currentPin,
      async (admin, h) => {
        if (!sameStoredHeader(h, this.header)) throw new UserError(CHANGED_TEXT);
        const h1 = await rotateAdminKey(h, admin, [{ number, currentPin, newPin }]);
        if (syncing) {
          await this.exclusiveFrom(h, async () => {
            // Dentro da fila: o "tem sync?" pode ter mudado desde a primeira conferência.
            if (!(await this.syncActive())) throw new UserError(CHANGED_TEXT);
            await this.assertV4Idle();
            await this.writeHeaderV4(h1);
            this.coord.announce('pin-changed');
            this.emit();
          });
          return { droppedContacts: 0, droppedStaff: 0 };
        }
        assertCanChangeMaster(h1);
        const admin1 = await openAdminLock(h1, number, newPin);
        let next: Awaited<ReturnType<typeof rewrapAllLocks>>;
        const m = randomBytes(MASTER_BYTES);
        try {
          next = await rewrapAllLocks(h1, admin1, m, { keep: [number] });
        } finally {
          m.fill(0);
          closeAdmin(admin1);
        }
        const done = await this.exclusiveFrom(h, async () => {
          await this.assertV4Local(SYNC_FIRST_TEXT);
          return this.rekey(next, false);
        });
        return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff };
      },
      this.coord,
    );
  }

  /**
   * Cofre v4 só com a fechadura 0 de administração (a senha compartilhada da portaria, ainda sem síndico)? Dica de UI para o
   * cartão "Crie o acesso do síndico"; `promoteSindico` confere pelo cabeçalho gravado.
   */
  get isSharedAdmin(): boolean {
    const h = this.header;
    return h.version === 4 && h.locks.length === 1 && h.locks[0]!.number === 0 && h.locks[0]!.wrappedSigning !== undefined;
  }

  /**
   * Plano da promoção (dentro da fila, sem derivar nada): quem é o síndico, a equipe como ficará e o que conferir de novo no commit.
   * Só valida e monta; falha antes de gastar PBKDF2 ou contar tentativa.
   */
  private async planPromotion(
    person: PromoteTarget,
    sindicoPassword: string,
    sharedPin: string,
    keepShared: { newPin: string } | undefined,
    syncing: boolean,
  ): Promise<{ record: StaffRecord; staff: StaffRecord[]; fingerprint: string }> {
    const { records, unreadable } = await this.readStaffLenient();
    // Registro ilegível pode esconder alguém com o mesmo número ou usuário: Reparar primeiro.
    if (unreadable.length > 0) throw new UserError('Há registros da equipe corrompidos. Repare em Ajustes antes.');
    const fingerprint = staffFingerprint((await this.db.getAll('staff')) as StoredRecord[]);
    const { record, staff } = planAdminPerson(
      records,
      'staffId' in person ? { staffId: person.staffId, ...(person.username !== undefined && { username: person.username }) } : { name: person.name, username: person.username },
      { roles: ['sindico'], now: new Date().toISOString(), newId: () => crypto.randomUUID() },
    );
    const invalid = validateNewPassword(sindicoPassword, { admin: true, username: record.username });
    if (invalid) throw new UserError(invalid);
    if (samePassword(sindicoPassword, sharedPin)) throw new UserError('A senha do síndico não pode ser a senha da portaria.');
    if (keepShared) {
      const bad = validateNewPassword(keepShared.newPin, { admin: false }) ?? (syncing ? syncPinProblem(keepShared.newPin) : null);
      if (bad) throw new UserError(bad);
      if (samePassword(keepShared.newPin, sharedPin)) throw new UserError('A senha nova da portaria precisa ser diferente da atual.');
      if (samePassword(keepShared.newPin, sindicoPassword)) throw new UserError('A senha da portaria precisa ser diferente da senha do síndico.');
    }
    return { record, staff, fingerprint };
  }

  /**
   * Cria o acesso do síndico no cofre que só tem a senha compartilhada da portaria (fechadura 0 de administração), ID-058c.
   * A senha compartilhada atual é conferida por `withAdmin` (a falha CONTA no bloqueio global). Pessoa: membro ativo com papel
   * síndico (`staffId`; se ainda sem usuário, `username`) ou nova (`name` + `username`, papel síndico, número livre), gravada na
   * MESMA transação do cabeçalho. `promoteFromShared` troca o par de assinatura; a 0 sai (padrão) ou fica sem administração com
   * senha nova (`keepShared`; com sync a senha nova também precisa de 8+).
   * - Sem sync e com a 0 fora: M NOVO (`rewrapAllLocks` só com o síndico) e recifragem de tudo (`rekey`): a senha antiga e os
   *   backups antigos não leem dados novos.
   * - Com sync, ou mantendo a 0 (R10: a 0 viva proíbe trocar M): só o cabeçalho; quem sabia a senha antiga ainda conhece M.
   * Cabeçalho, canário, equipe e índice de entrada saem numa transação só, com `rosterProblems` vazio antes do commit. Depois
   * dela a sessão é encerrada (`dispose`): quem chama bloqueia o app e pede usuário e senha.
   */
  async promoteSindico(sharedPin: string, person: PromoteTarget, sindicoPassword: string, keepShared?: { newPin: string }): Promise<void> {
    if (this.header.version !== 4 || this.lockNumber !== 0 || !this.isSharedAdmin) throw new UserError(ADMIN_ONLY_TEXT);
    if (!sharedPin) throw new WrongPinError();
    const syncing = await this.syncActive();
    const plan = await this.exclusive(() => this.planPromotion(person, sindicoPassword, sharedPin, keepShared, syncing));
    const number = plan.record.number;
    const newM = !syncing && !keepShared;
    await this.assertV4Idle();
    if (newM) await this.assertV4Local(SYNC_FIRST_TEXT); // M novo: o que depende do M atual (sync) não pode existir
    await withAdmin(
      this.db,
      0,
      sharedPin,
      async (admin, h) => {
        if (!sameStoredHeader(h, this.header)) throw new UserError(CHANGED_TEXT);
        const h1 = await promoteFromShared(h, admin, sharedPin, { number, pin: sindicoPassword }, keepShared);
        let next: Awaited<ReturnType<typeof rewrapAllLocks>> | undefined;
        if (newM) {
          const admin1 = await openAdminLock(h1, number, sindicoPassword);
          const m = randomBytes(MASTER_BYTES);
          try {
            next = await rewrapAllLocks(h1, admin1, m, { keep: [number] });
          } finally {
            m.fill(0);
            closeAdmin(admin1);
          }
        }
        const finalHeader = next?.header ?? h1;
        const dataKey = next?.keys.data ?? this.key;
        const problems = rosterProblems(plan.staff, lockInfoOf(finalHeader));
        if (problems.length > 0) throw new UserError(problems[0]!);
        const sealed = await seal(dataKey, plan.record.id, staffContext(plan.record.id), plan.record);
        await this.exclusiveFrom(h, async () => {
          // De novo, já na fila: sync, troca de chave e equipe podem ter mudado durante a derivação.
          if ((await this.syncActive()) !== syncing) throw new UserError(CHANGED_TEXT);
          await this.assertV4Idle();
          if (newM) await this.assertV4Local(SYNC_FIRST_TEXT);
          if (staffFingerprint((await this.db.getAll('staff')) as StoredRecord[]) !== plan.fingerprint) throw new UserError(CHANGED_TEXT);
          const index = await buildLoginIndex(indexPeople(plan.staff, finalHeader), (await readLoginIndex(this.db))?.key);
          if (next) {
            await this.rekey(next, false, (tx, add) => {
              add(tx.objectStore('staff').put(sealed));
              writeLoginIndex(tx, add, index);
            });
          } else {
            await this.writeHeaderV4(h1, {
              stores: ['staff'],
              fill: (tx, add) => {
                add(tx.objectStore('staff').put(sealed));
                writeLoginIndex(tx, add, index);
              },
              snapshot: { stores: ['staff'], accept: (d) => staffFingerprint(d.staff ?? []) === plan.fingerprint, reject: () => new UserError(CHANGED_TEXT) },
            });
            this.coord.announce('pin-changed');
            this.emit();
          }
        });
      },
      this.coord,
    );
    // Sessão da fechadura 0 não vale mais (a 0 saiu ou perdeu a administração): encerra aqui, sem depender da tela.
    this.dispose();
  }

  /** Grava um cabeçalho v4 novo com o canário `vault-epoch` na MESMA transação e atualiza o marcador. Dentro da fila. */
  private async writeHeaderV4(
    next: VaultHeaderV4,
    more?: { stores: StoreName[]; fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void; snapshot?: VaultGuard['snapshot'] },
  ): Promise<void> {
    const canary = await sealVaultEpoch(this.key, next);
    await this.write(
      ['meta', ...(more?.stores ?? [])],
      (tx, add) => {
        add(tx.objectStore('meta').put(next, 'vault'));
        add(tx.objectStore('meta').put(canary, 'vault-epoch'));
        more?.fill(tx, add);
      },
      more?.snapshot,
    );
    this.header = next;
    markVaultV4(next.epoch);
  }

  /** Como `exclusive`, mas só roda se o cabeçalho da sessão ainda é `base` (o que o PIN conferido autenticou). */
  private exclusiveFrom<T>(base: StoredVaultHeader, fn: () => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      if (!sameStoredHeader(base, this.header)) throw new UserError(CHANGED_TEXT);
      return fn();
    });
  }

  /**
   * v4: pré-condições de uma troca de M que NÃO é a do condomínio (renovação, Reparar, troca de PIN sem sync): sem troca de chave
   * pendente, sem sincronização (`sync-config` ou ativação em andamento) e sem entradas no store `sync` (o `info` delas está
   * cifrado com o M atual e a recifragem não o reescreve: a sessão nova não abriria). Roda antes do PBKDF2, para falhar
   * barato, e de novo DENTRO da fila, onde outra aba já não consegue mudar nada (fecha a corrida do "tem sync?").
   */
  private async assertV4Local(syncText: string): Promise<void> {
    await this.assertV4Idle();
    if ((await this.syncActive()) || (await this.db.getKey('meta', 'pending-activation')) !== undefined) throw new UserError(syncText);
    if ((await this.db.count('sync')) > 0) throw new UserError(SYNC_FIRST_TEXT);
  }

  /**
   * v4: abre a administração desta fechadura (PIN errado conta), troca M (o dado em `master`, ou um novo aleatório) em TODAS as
   * fechaduras com `rewrapAllLocks` e entrega o cabeçalho novo e as chaves a `fn`, que grava (dentro da fila) com `rekey`.
   * O M em bytes e o `AdminAccess` morrem aqui; `master`, se dado, quem chamou zera.
   */
  private withRewrap<T>(pin: string, master: Bytes | undefined, fn: (next: NextVault, base: VaultHeaderV4) => Promise<T>): Promise<T> {
    return withAdmin(
      this.db,
      this.lockNumber,
      pin,
      async (admin, h) => {
        if (!sameStoredHeader(h, this.header)) throw new UserError(CHANGED_TEXT);
        assertCanChangeMaster(h); // R10
        const m = master ?? randomBytes(MASTER_BYTES);
        let next: NextVault;
        try {
          next = await rewrapAllLocks(h, admin, m, { keep: h.locks.map((l) => l.number) });
        } finally {
          if (!master) m.fill(0);
        }
        return fn(next, h);
      },
      this.coord,
    );
  }

  /**
   * Troca de chave do condomínio no cofre v4 (ID-057c, preparação): abre a administração desta fechadura (PIN errado conta), confere
   * R10 e embrulha o M′ dado em TODAS as fechaduras (`rewrapAllLocks`, mesmos PINs). Devolve o cabeçalho v4 já assinado (epoch + 1)
   * e as chaves de M′, mais o cabeçalho de que partiu (a gravação do pendente confere que ele não mudou). Não grava nada; `m` é de quem chamou.
   */
  rewrapForRotation(pin: string, m: Bytes): Promise<{ base: VaultHeaderV4; next: { header: VaultHeaderV4; keys: Required<VaultKeys> } }> {
    if (this.header.version !== 4) throw new UserError('Atualize o cofre antes de trocar a chave.');
    return withAdmin(
      this.db,
      this.lockNumber,
      pin,
      async (admin, h) => {
        if (!sameStoredHeader(h, this.header)) throw new UserError(CHANGED_TEXT);
        assertCanChangeMaster(h); // R10
        const next = await rewrapAllLocks(h, admin, m, { keep: h.locks.map((l) => l.number) });
        return { base: h, next };
      },
      this.coord,
    );
  }

  /** O cofre v4 não aceita estas operações com troca de chave pendente (ela guarda um M′ que esta troca invalidaria). */
  private async assertV4Idle(): Promise<void> {
    if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
  }

  /** A fechadura que abriu esta sessão é de administração? (sempre sim no v1/v2: o PIN único manda no cofre.) Só dica de UI; a permissão é conferida pelo cabeçalho gravado. */
  get isAdminLock(): boolean {
    const h = this.header;
    return h.version !== 4 || h.locks.some((l) => l.number === this.lockNumber && l.wrappedSigning !== undefined);
  }

  /** Esta fechadura é a única do cofre v4? Dica de UI ("Trocar também a chave"); a regra é conferida no commit. */
  get isOnlyLock(): boolean {
    const h = this.header;
    return h.version === 4 && h.locks.length === 1;
  }

  /**
   * Sincronização ligada neste aparelho? Só se `meta['sync-config']` decifra com a chave de dados e passa na
   * validação. Na dúvida (ausente, ilegível, inválida) vale "não": a troca de PIN recifra e o cofre não fica
   * amarrado a uma configuração que ninguém consegue ler.
   */
  private async syncActive(): Promise<boolean> {
    return this.ridKey !== undefined && (await readSyncConfig(this.db, this.key)) !== null;
  }

  /**
   * M em bytes para o pareamento (A cifra no blob e zera em seguida). Confere o PIN (conta no bloqueio progressivo).
   * Só no cofre v2 com chave de ids; fora disso não há M do condomínio para entregar.
   */
  async masterForPairing(pin: string): Promise<Uint8Array<ArrayBuffer>> {
    if (!pin) throw new WrongPinError();
    if ((this.header.version !== 2 && this.header.version !== 4) || !this.ridKey) throw new UserError('Atualize o cofre antes de adicionar um aparelho.');
    // Com uma troca de chave pendente, o M atual vai deixar de valer: nada de entregá-lo a outro aparelho nem a um blob novo.
    if (await hasPendingRotation(this.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
    // Uma derivação só: o desembrulho de M é a própria conferência do PIN, com o bloqueio progressivo de sempre.
    const r = await attemptWith(
      this.db,
      pin,
      (p, h, lock) =>
        h.version === 2
          ? unwrapMasterBytes(h, p)
          : h.version === 4
            ? unwrapLockMasterBytes(h, lock, p)
            : Promise.reject(new UserError('Atualize o cofre antes de adicionar um aparelho.')),
      Date.now,
      this.coord,
      { lock: this.lockNumber },
    );
    if (r.ok) {
      // De novo, já na fila: uma troca preparada durante a derivação do PIN não pode ver este M sair para outro aparelho.
      if (await this.exclusive(() => hasPendingRotation(this.db))) {
        r.value.fill(0);
        throw new UserError(ROTATION_BLOCKS_TEXT);
      }
      return r.value;
    }
    throw pinFailure(r);
  }

  /**
   * "M local novo": gera um M novo e recifra tudo com ele (documento, 3.3 e 3.8/N14). Pede o PIN porque o
   * M novo é embrulhado por ele. Sem `dropUnreadable`, registros corrompidos abortam a operação
   * (UnreadableRecordsError) e nada é gravado. Telefones ilegíveis são sempre descartados e contados.
   */
  async renewLocalMaster(pin: string, opts: { dropUnreadable?: boolean } = {}): Promise<{ droppedContacts: number; droppedStaff: number; dropped: UnreadableRecord[] }> {
    if (this.header.version === 4) {
      // M novo em todas as fechaduras (precisa de administração). Com sincronização o M é o do condomínio: não troca.
      await this.assertV4Local(SYNC_FIRST_TEXT);
      const done = await this.withRewrap(pin, undefined, (next, base) =>
        this.exclusiveFrom(base, async () => {
          await this.assertV4Local(SYNC_FIRST_TEXT);
          return this.rekey(next, opts.dropUnreadable ?? false);
        }),
      );
      return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff, dropped: done.dropped };
    }
    await this.verifyPin(pin);
    const next = await createVault(pin); // PBKDF2 antes da trava
    const done = await this.exclusive(() => this.rekey(next, opts.dropUnreadable ?? false));
    return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff, dropped: done.dropped };
  }

  /**
   * Entrar num condomínio que já existe levando os dados deste aparelho (ID-038; também para voltar depois de
   * restaurar backup, sair ou rotação de chave). FASE 1, só leitura: nada local é marcado nem enviado.
   * Ordem, parando no primeiro problema sem gravar nada:
   * 1. confere o PIN (8 ou mais dígitos), o cofre v2 e que nenhum registro está corrompido;
   * 2. dentro da MESMA seção exclusiva: backup v3 entregue a `saveBackup` (que não pode usar esta sessão) e, em seguida,
   *    recifragem de TUDO para o M do condomínio. A transação do cabeçalho novo grava também a `sync-config` (com
   *    `joinReview`: o motor só lê) e a limpeza da antiga;
   * 3. `beforeCommit` (síncrono, dentro da transação) é a última chance de cancelar ou vencer o prazo.
   * Recusa se houver sincronização ativa de OUTRO condomínio (saia antes). Ao trocar de condomínio, quarentenas e versões
   * anteriores do antigo saem (o backup já as levou). Os ajustes do condomínio voltam à versão sentinela, para os do
   * condomínio vencerem. `master` não é zerado aqui.
   */
  async joinCondoWithData(
    pin: string,
    master: Bytes,
    cfg: SyncConfig,
    opts: { saveBackup: (backup: Blob) => Promise<void>; beforeCommit?: () => void },
  ): Promise<void> {
    const problem = syncPinProblem(pin);
    if (problem) throw new UserError(`${problem} Troque a senha em Ajustes e tente de novo.`);
    const v4 = this.header.version === 4;
    if ((this.header.version !== 2 && !v4) || !this.canSync) throw new UserError('Atualize o cofre antes de entrar num condomínio.');
    if (this.unreadableCount > 0 || (await this.migrationBlock())) throw new UserError('Repare os registros corrompidos antes de entrar num condomínio.');
    // v4: a troca de chave pendente é conferida aqui (barato, antes do PBKDF2 e do backup) e DE NOVO dentro da fila, no commit:
    // uma troca preparada por outra aba no meio da derivação não pode ver o M do condomínio gravado por cima do dela.
    if (v4) await this.assertV4Idle();
    else await this.verifyPin(pin);
    const expected = this.header;
    // PBKDF2 (lento) antes da trava.
    const backupKey = await createBackupKey(pin);
    // v4: M do condomínio em todas as fechaduras (administração, PIN errado conta); v2: cofre novo com o PIN.
    const commit = async (next: NextVault, run: <R>(fn: () => Promise<R>) => Promise<R> = (fn) => this.exclusive(fn)) => {
      const sealedCfg = await sealSyncConfig(next.keys.data, cfg);
      await run(async () => {
        if (v4) await this.assertV4Idle();
        const current = await readSyncConfig(this.db, this.key);
        if (current && !current.suspension) {
          throw new UserError('Este aparelho já sincroniza com um condomínio. Saia da sincronização antes de entrar de novo.');
        }
        const otherCondo = current !== null && current.condoId !== cfg.condoId;
        const backup = await exportBackup(this.db, this.key, backupKey, { expected }); // recusa o que não restauraria
        await opts.saveBackup(backup);
        await this.rekey(
          next,
          false,
          (tx, add) => {
            clearSyncData(tx, add); // configuração e entradas do condomínio antigo, se houver
            clearSyncMarkers(tx, add);
            if (otherCondo) clearSyncAux(tx, add);
            add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
          },
          {
            mapSettings: (st) => {
              const { condoDeviceId: _d, ...rest } = st;
              void _d;
              // O backup obrigatório já foi entregue (`saveBackup` terminou antes desta recifragem).
              return { ...rest, condoUpdatedAt: JOIN_SETTINGS_AT, lastBackupAt: new Date().toISOString() };
            },
            dropAux: otherCondo,
            ...(opts.beforeCommit && { beforeCommit: opts.beforeCommit }),
          },
        );
      });
    };
    if (v4) await this.withRewrap(pin, master, (next, base) => commit(next, (fn) => this.exclusiveFrom(base, fn)));
    else await commit(await createVaultFromMaster(pin, master));
    this.syncOn = true;
  }

  /** Há uma troca de chave preparada e ainda não concluída (ID-040)? */
  hasPendingRotation(): Promise<boolean> {
    return hasPendingRotation(this.db);
  }

  /** Id e instante do primeiro envio do pendente, sem abri-lo (null se não há). */
  pendingRotationSeen(): Promise<PendingSeen | null> {
    return readPendingSeen(this.db);
  }

  /** 'unreadable' = o registro da troca pendente existe mas não tem o formato esperado. */
  pendingRotationState(): Promise<'none' | 'readable' | 'unreadable'> {
    return pendingRotationState(this.db);
  }

  /** Cabeçalho do cofre que esta sessão usa (para conferir, na gravação, que o PIN conferido ainda é o do cofre). */
  get vaultHeader(): StoredVaultHeader {
    return this.header;
  }

  /**
   * Descarta uma troca de chave pendente que NÃO abre neste aparelho (registro corrompido, ou conteúdo selado que não abre com o
   * PIN certo do cofre). Confere o PIN (bloqueio progressivo). Se o pendente abre, recusa: o caminho é Cancelar pela tela da troca,
   * que consulta o servidor antes.
   */
  async discardUnreadableRotation(pin: string, expected?: PendingSeen | null): Promise<void> {
    const check = await this.checkPin(pin);
    if (!check.ok) throw pinFailure(check);
    await this.exclusive(async () => {
      const state = await pendingRotationState(this.db);
      if (state === 'none') return;
      // O que foi consultado no servidor (antes de chegar aqui) tem de ser o que está gravado: outra aba pode ter enviado no meio.
      if (expected !== undefined && !samePendingSeen(expected, await readPendingSeen(this.db))) {
        throw new UserError('A troca de chave mudou em outra janela. Confira e tente de novo.');
      }
      if (state === 'readable') {
        const record = (await readPendingRotation(this.db))!;
        let opens = true;
        try {
          await openPendingRotation(pin, record, this.lockNumber);
        } catch (e) {
          // `next` v4 que não abre (PIN, assinatura, selado) é um pendente quebrado: sai pelo descarte.
          if (!(e instanceof WrongPinError) && !(e instanceof VaultTamperedError)) throw e;
          opens = false;
        }
        if (opens) throw new UserError('A troca pendente abre normalmente. Cancele pela tela da troca.');
      }
      await this.write(['meta'], (tx, add) => {
        add(tx.objectStore('meta').delete('pending-rotation'));
      });
    });
  }

  /**
   * Retomada da troca de chave (ID-040): abre o `pending-rotation` com o PIN. Uma derivação só, com o bloqueio progressivo de
   * sempre (PIN errado conta). M′ só volta como chaves não extraíveis. null se não há pendente.
   */
  async openPendingRotation(pin: string): Promise<{ record: PendingRotation; keys: Required<VaultKeys>; body: unknown } | null> {
    if (!pin) throw new WrongPinError();
    const record = await readPendingRotation(this.db);
    if (!record) return null;
    // Primeiro o cofre (PIN errado conta UMA falha no bloqueio); só com o PIN certo abre o pendente. Se ele não abre, está quebrado.
    const check = await this.checkPin(pin);
    if (!check.ok) throw pinFailure(check);
    try {
      return { record, ...(await openPendingRotation(pin, record, this.lockNumber)) };
    } catch (e) {
      // `next` v4 adulterado (assinatura, wrappedM, verificador): pendente quebrado, não PIN errado (não conta tentativa).
      if (e instanceof WrongPinError || (record.v === 2 && e instanceof VaultTamperedError)) throw new RotationUnreadableError();
      throw e;
    }
  }

  /**
   * Ativa a troca de chave do condomínio (ID-040), SÓ depois de o servidor confirmar: recifra tudo com M′ e grava o cabeçalho
   * novo na MESMA transação em que `build` manda gravar (store `sync` remapeado, configuração, fim do pendente). `build` roda dentro da
   * seção crítica, então o que ele lê não muda até o commit. Registros corrompidos abortam (UnreadableRecordsError) sem gravar nada:
   * o pendente fica e o Reparar conclui.
   */
  async adoptRotatedMaster(
    next: { header: VaultHeaderV2 | VaultHeaderV4; keys: Required<VaultKeys> },
    build: (ctx: { db: Db; oldKey: CryptoKey }) => Promise<NonNullable<RekeyArgs['extra']>>,
  ): Promise<void> {
    await this.exclusive(async () => {
      const cur = this.header;
      if (!this.ridKey || cur.version === 1 || cur.version !== next.header.version) throw new UserError('Atualize o cofre antes de trocar a chave.');
      if (cur.version === 4 && next.header.version === 4) {
        // R10 também na adoção; e o `next` preparado tem de ser a sucessão DIRETA do cabeçalho de hoje (epoch + 1).
        assertCanChangeMaster(cur);
        if (next.header.epoch !== cur.epoch + 1 || !sameLockAnchors(next.header, cur)) throw new UserError(CHANGED_TEXT);
      }
      const extra = await build({ db: this.db, oldKey: this.key });
      await this.rekey(next, false, extra, { auxPrefixes: ['quarantine', 'prev', 'audit'] });
      this.syncOn = true;
    });
  }

  /**
   * Reparar (N13): exige o PIN e descarta os registros ilegíveis. No cofre v1 isso também conclui a migração
   * (M novo); no v2 só apaga os ilegíveis (sem M novo, sem recifrar o resto). Encomenda cuja assinatura foi
   * apagada mantém o status e ganha o evento "assinatura perdida (reparo)"; ajustes ilegíveis voltam ao padrão.
   * A tela oferece antes a cópia bruta (`exportUnreadableCopy`) e avisa que eles não entram no backup.
   */
  async repair(pin: string): Promise<{ droppedContacts: number; droppedStaff: number; dropped: UnreadableRecord[] }> {
    if (this.header.version === 4) {
      // Nunca "no lugar": exige administração e troca M (rekey com M novo), descartando os ilegíveis. Com sincronização o M
      // é o do condomínio e a troca o deixaria fora dele.
      // Decisão de segurança: reparar com sincronização ligada ficaria "no lugar" (M do condomínio), e o v4 nunca repara assim.
      await this.assertV4Local(REPAIR_SYNC_TEXT);
      const done = await this.withRewrap(pin, undefined, (next, base) => this.repairWith(next, base));
      return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff, dropped: done.dropped };
    }
    await this.verifyPin(pin);
    const next = this.header.version === 1 ? await createVault(pin) : undefined;
    const done = await this.repairWith(next);
    return { droppedContacts: done.droppedContacts, droppedStaff: done.droppedStaff, dropped: done.dropped };
  }

  private repairWith(next: NextVault | undefined, base?: VaultHeaderV4): Promise<RekeyResult> {
    const run = (fn: () => Promise<RekeyResult>) => (base ? this.exclusiveFrom(base, fn) : this.exclusive(fn));
    return run(async () => {
      if (base) await this.assertV4Local(REPAIR_SYNC_TEXT);
      const before = this.syncOn ? new Map([...this.packages].map(([id, p]) => [id, canonicalJson(p)])) : null;
      const r = await this.rekey(next, true);
      // Reparar mexeu em encomendas (referência de assinatura perdida): sobem como qualquer mudança local.
      if (before) {
        const changed = [...this.packages.values()].filter((p) => before.get(p.id) !== canonicalJson(p));
        const touches = await this.touches(changed.map((p) => pkgTouch(p, false)));
        if (touches.length > 0) await this.write(['meta'], () => undefined, undefined, touches);
      }
      return r;
    });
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
    throw pinFailure(r);
  }

  /** Dentro da fila: recifra tudo com o cofre `next` e troca a chave desta sessão só depois do commit. */
  private async rekey(
    next: NextVault | undefined,
    dropUnreadable: boolean,
    extra?: RekeyArgs['extra'],
    more: Pick<RekeyArgs, 'mapSettings' | 'dropAux' | 'beforeCommit' | 'auxPrefixes'> = {},
  ): Promise<RekeyResult> {
    const result = await rekeyAll({
      db: this.db,
      oldKey: this.key,
      expected: this.header,
      next,
      dropUnreadable,
      onHeaderMismatch: () => this.invalidate(),
      ...(extra && { extra }),
      ...more,
    });
    if (next) {
      this.key = next.keys.data;
      this.ridKey = next.keys.rid;
      this.header = next.header;
    }
    this.packages = new Map(result.packages.map((p) => [p.record.id, p.record]));
    // chave nova (ou registros regravados): repovoa o cache com os registros gravados
    this.cache = new Map(result.packages.map((p) => [p.record.id, cached(p.stored, p.record)]));
    this.unreadable = { dangling: 0, packages: 0, signatures: 0, contacts: 0, staff: 0, settings: 0 };
    this.currentSettings = result.settings;
    if (this.staffId === undefined && (next || result.settings.lastOperator)) this.currentOperator = result.settings.lastOperator;
    if (next) this.coord.announce('pin-changed');
    this.emit();
    return result;
  }

  // ---------- internos ----------

  // ---------- sincronização ----------

  private readonly disposeHooks = new Set<() => void>();

  /** Registra algo a disparar (sem esperar) quando a sessão for encerrada, antes de abortar as requisições. Devolve o cancelar. */
  onDispose(fn: () => void): () => void {
    this.disposeHooks.add(fn);
    return () => void this.disposeHooks.delete(fn);
  }

  /** A sessão já foi encerrada (bloqueio, troca de cofre). O motor para de usar chaves e de gravar. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Cofre v2 com chave de ids: pré-requisito da sincronização. */
  get canSync(): boolean {
    return this.ridKey !== undefined && (this.header.version === 2 || this.header.version === 4);
  }

  /** Este aparelho tem sincronização ligada? (memória da sessão; o motor atualiza ao ativar, sair ou ser removido). */
  get syncEnabled(): boolean {
    return this.syncOn;
  }

  /** Chaves de uso (não extraíveis) para o motor cifrar e decifrar envelopes. Lança se a sessão acabou. */
  syncKeys(): { data: CryptoKey; rid: CryptoKey; keyId: Bytes } {
    const keyId = this.header.version === 2 || this.header.version === 4 ? this.header.keyId : undefined;
    if (this.disposed || !this.ridKey || !keyId) throw new UserError('Sessão encerrada.');
    return { data: this.key, rid: this.ridKey, keyId };
  }

  /**
   * Roda `fn` dentro da seção crítica da sessão (fila + trava entre abas + conferência do cofre), com acesso
   * às peças que o motor precisa. Toda gravação do motor passa por aqui, nunca fora da fila.
   */
  runSync<T>(fn: (host: SyncHost) => Promise<T>): Promise<T> {
    return this.exclusive(() => fn(this.syncHost()));
  }

  /** Relê do banco o que o motor (ou outra aba) gravou e avisa a tela. */
  refresh(): Promise<void> {
    return this.exclusive(async () => {
      this.syncOn = this.ridKey !== undefined && (await readSyncConfig(this.db, this.key)) !== null;
      await this.syncPackages();
      this.currentSettings = await this.readSettings();
      this.emit();
    });
  }

  private syncHost(): SyncHost {
    const ridKey = this.ridKey;
    if (!ridKey) throw new UserError('Atualize o cofre antes de sincronizar.');
    return {
      db: this.db,
      dataKey: this.key,
      ridKey,
      // Bloqueou no meio de uma etapa do motor: nada é lido nem gravado depois disso.
      write: (stores, fill) => (this.disposed ? Promise.reject(new SyncAbortedError()) : this.write(stores, fill)),
      isDisposed: () => this.disposed,
      packages: () => (this.disposed ? Promise.reject(new SyncAbortedError()) : this.syncPackages()),
      contacts: async () => (await this.readContactsLenient()).records,
      settings: () => this.readSettings(),
      settingsUnreadable: () => this.unreadable.settings > 0,
      audits: () => this.readAudits(),
      setSyncEnabled: (on) => {
        this.syncOn = on;
      },
      afterApply: async () => {
        if (this.disposed) throw new SyncAbortedError();
        await this.syncPackages();
        this.currentSettings = await this.readSettings();
        this.emit();
      },
    };
  }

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
    // Antes do abortAll: quem precisa avisar o servidor (ex.: cancelar um pareamento aberto) dispara agora, sem esperar.
    for (const fn of [...this.disposeHooks]) {
      try {
        fn();
      } catch {
        // gancho quebrado não impede o bloqueio
      }
    }
    this.disposeHooks.clear();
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
    let header: StoredVaultHeader | undefined;
    try {
      header = await readStoredHeader(this.db);
    } catch {
      throw this.invalidate(); // cabeçalho ilegível ou de versão nova: esta sessão já não vale
    }
    if (header && sameStoredHeader(header, this.header) && (await keyOpensHeader(this.key, header))) return;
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
    touches: readonly SyncTouch[] = [],
  ): Promise<void> {
    const withMeta: StoreName[] = stores.includes('meta') ? stores : ['meta', ...stores];
    const all: StoreName[] = touches.length > 0 && !withMeta.includes('sync') ? [...withMeta, 'sync'] : withMeta;
    return atomicWrite(this.db, all, touches.length > 0 ? (tx, add) => { fill(tx, add); markDirty(tx, add, touches); } : fill, {
      accept: (h) => !!h && sameStoredHeader(h, this.header),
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
    if (!same && !this.disposed) {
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

  private async readStaffLenient(): Promise<{ records: StaffRecord[]; unreadable: StoredRecord[] }> {
    const r = await decryptStaffLenient(this.key, await this.db.getAll('staff'));
    if (!this.disposed) this.unreadable.staff = r.unreadable.length;
    return r;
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
    const touches = await this.contactDeletionTouches(records);
    await this.write(
      ['contacts'],
      (tx, add) => {
        for (const r of records) add(tx.objectStore('contacts').delete(r.id));
      },
      undefined,
      touches,
    );
  }

  /** Com sincronização, apagar telefones é uma exclusão lógica (versão com `deleted`), não um tombstone. */
  private contactDeletionTouches(records: readonly ContactRecord[]): Promise<SyncTouch[]> {
    if (records.length === 0) return Promise.resolve([]);
    const deletedAt = new Date().toISOString();
    const keys = new Set(records.map((c) => unitKey(c.block, c.unit)));
    return this.touches([...keys].map((id) => ({ kind: 'contact' as const, id, replace: true, info: { deletedAt } })));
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
    const before = await this.readSettings();
    let next: Settings = { ...before, ...patch };
    // Lista de aptos gravada canônica: ordenada, sem repetição e omitida se vazia.
    if (next.unitList !== undefined) {
      const sorted = [...new Set(next.unitList)].sort();
      const { unitList: _drop, ...rest } = next;
      void _drop;
      next = sorted.length > 0 ? { ...rest, unitList: sorted } : rest;
    }
    let touches: SyncTouch[] = [];
    if (condoFieldsChanged(before, next) && (this.syncOn || (this.ridKey !== undefined && (await readSyncConfig(this.db, this.key)) !== null))) {
      this.syncOn = true;
      // Nova versão dos ajustes do condomínio, feita aqui (aparelho próprio, agora): sobe para os outros.
      next = { ...next, ...normalizeCondoFields(next), condoUpdatedAt: new Date().toISOString() };
      delete next.condoDeviceId;
      if (next.unitList === undefined) delete next.unitList;
      touches = await this.touches([{ kind: 'condo-settings', id: 'condo-settings' }]);
    }
    const sealed = await seal(this.key, SETTINGS_CONTEXT, SETTINGS_CONTEXT, next);
    await this.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').put(sealed, 'settings'));
    }, undefined, touches);
    this.currentSettings = next;
    this.emit();
  }

  private async replace(record: PackageRecord): Promise<void> {
    const sealed = await sealPackage(this.key, record);
    const touches = await this.touches([pkgTouch(record, true)]);
    await this.write(['packages'], (tx, add) => {
      add(tx.objectStore('packages').put(sealed));
    }, undefined, touches);
    this.packages.set(record.id, record);
    this.cache.set(record.id, cached(sealed, record));
    this.emit();
  }

  /** Prepara (fora da transação) o que marcar como `dirty`. Sem sincronização ligada, nada. */
  private async touches(specs: readonly TouchSpec[]): Promise<SyncTouch[]> {
    const ridKey = this.ridKey;
    // Sempre que há chave de ids: `syncOn` pode estar velho (outra aba ligou a sincronização) e quem decide, dentro
    // da transação, é `markDirty`, que confere se existe `sync-config`.
    if (!ridKey || specs.length === 0) return [];
    const out: SyncTouch[] = [];
    for (const t of specs) {
      const rid = await ridHexOf(ridKey, t.kind, t.id);
      out.push({
        rid,
        info: await sealInfo(this.key, rid, { k: t.kind, id: t.id, ...t.info }),
        replaceInfo: t.replace ?? false,
        ...(t.tomb && { tomb: true as const }),
      });
    }
    return out;
  }

  private requireOperator(): string {
    if (!this.currentOperator) throw new UserError('Informe quem está no turno.');
    return this.currentOperator;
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

/**
 * Primeira configuração: cria o cofre v4 com a fechadura nº 0 (administração provisória, ver `locks.ts`) e grava, numa
 * transação só, o cabeçalho e o canário `vault-epoch`. Recusa se outra janela já configurou. Devolve as chaves já amarradas
 * à fechadura 0 (`Session.open` exige). O M só existe em bytes dentro de `createSharedLockVault`, que o zera.
 */
export async function initializeVault(db: Db, pin: string, coord: TabCoordinator = browserCoordinator()): Promise<VaultKeys> {
  // Epoch acima da maior já vista neste aparelho (marcador monotônico): cofre novo nunca fica atrás dele.
  const { header, keys } = await createSharedLockVault(pin, { baseEpoch: newVaultBaseEpoch() });
  const epoch = await sealVaultEpoch(keys.data, header);
  await coord.withWriteLock(async () => {
    // Sem cabeçalho, mas possivelmente com dados de um cofre antigo: limpa TODOS os stores na mesma transação.
    await atomicWrite(
      db,
      ALL_STORES,
      (tx, add) => {
        clearAllStores(tx, add);
        add(tx.objectStore('meta').put(header, 'vault'));
        add(tx.objectStore('meta').put(epoch, VAULT_EPOCH_KEY));
      },
      { accept: (cur) => !cur, reject: () => new UserError('O app já foi configurado em outra janela.') },
    );
  });
  markVaultV4(header.epoch);
  coord.announce('created');
  return bindSharedLock(keys);
}

/** Quem abriu: a fechadura amarrada às chaves e, para uma fechadura de pessoa (1 a 99), o cadastro dela na equipe. */
function resolveOpener(
  header: StoredVaultHeader,
  keys: VaultKeys,
  staff: readonly StaffRecord[],
): { lock: number; person?: StaffRecord } {
  const bound = openedLockOf(keys);
  if (header.version !== 4) {
    if (bound !== undefined && bound >= 1) throw new UserError('Não foi possível identificar quem abriu. Entre de novo.');
    return { lock: 0 };
  }
  if (bound === undefined || !header.locks.some((l) => l.number === bound)) {
    throw new UserError('Não foi possível identificar quem abriu. Entre de novo.');
  }
  if (bound === 0) return { lock: 0 };
  const people = staff.filter((p) => p.active && p.number === bound);
  if (people.length !== 1) throw new UserError('Este número não está na equipe. Chame o síndico.');
  return { lock: bound, person: people[0]! };
}

/**
 * Conferências do cofre v4 na abertura (VaultKeyMismatchError):
 * - R15: o canário `vault-epoch` existe, decifra e bate com o cabeçalho;
 * - R8 estrito: QUALQUER registro que não autentica (AES-GCM) com a chave aberta é divergência de chave (cabeçalho reposto,
 *   PIN antigo por hábito, M imposto), não "corrompido". Cobre os registros do `scan`, `sync-config`, `pending-activation`,
 *   `audit:*`, `quarantine:*`, `prev:*` e os blobs `info` do store `sync`. Esquema inválido depois de decifrar não conta.
 * Banco vazio passa. Quem chama garante que o cabeçalho não mudou durante a leitura.
 */
async function assertV4Consistent(db: Db, key: CryptoKey, header: VaultHeaderV4, found: Awaited<ReturnType<typeof scan>>): Promise<void> {
  await assertVaultEpoch(key, header, (await db.get('meta', VAULT_EPOCH_KEY)) as StoredRecord | undefined);
  if (found.unauthenticated > 0) throw new VaultKeyMismatchError();
  const authenticates = async (record: StoredRecord, context: string) => {
    try {
      await decryptBytes(key, record, context);
    } catch {
      throw new VaultKeyMismatchError();
    }
  };
  for (const id of ['sync-config', 'pending-activation'] as const) {
    const rec = (await db.get('meta', id)) as StoredRecord | undefined;
    if (rec) await authenticates(rec, id);
  }
  for (const a of await readMetaGroup(db, 'audit')) await authenticates(a, auditContext(a.id));
  // Quarentena e versão anterior: o contexto é a própria chave do registro no `meta`.
  // Chaves e valores lidos na MESMA transação: os pares não podem se desencontrar se outra aba gravar no meio.
  const ranges = (['quarantine', 'prev'] as const).map((p) => IDBKeyRange.bound(`${p}:`, `${p};`));
  const tx = db.transaction(['meta', 'sync'], 'readonly');
  const [aux, syncKeys, syncVals] = await Promise.all([
    Promise.all(ranges.map(async (range) => ({
      keys: (await tx.objectStore('meta').getAllKeys(range)) as string[],
      vals: (await tx.objectStore('meta').getAll(range)) as StoredRecord[],
    }))),
    tx.objectStore('sync').getAllKeys() as Promise<string[]>,
    tx.objectStore('sync').getAll(),
    tx.done,
  ]).then(([a, k, v]) => [a, k, v] as const);
  for (const g of aux) for (const [i, k] of g.keys.entries()) await authenticates(g.vals[i]!, k);
  for (const [i, k] of syncKeys.entries()) {
    const info = syncVals[i]?.info;
    if (info) await authenticates({ id: k, ...info }, infoContext(k));
  }
}
