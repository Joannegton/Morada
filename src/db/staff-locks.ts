/**
 * Senha de cada pessoa da equipe no cofre v4 (ID-058d): criar, redefinir e remover a fechadura de uma pessoa, remover a pessoa
 * e aposentar a senha da portaria (fechadura 0). Só administração; toda operação:
 * - recusa antes do PBKDF2 (e sem contar tentativa) quem não é administrador, e confere de novo no cabeçalho gravado;
 * - confere a senha do administrador por `withAdmin` (a falha CONTA no bloqueio global);
 * - grava cabeçalho, canário, índice de entrada (e o que mais mudar) numa transação só (`buildLoginIndex`/`writeLoginIndex`);
 * - deixa a lista da equipe e as fechaduras casadas (`rosterProblems` vazio) antes do commit.
 * A `Session` entrega um `LockHost` estreito: aqui nada acessa o estado privado dela.
 */
import { UserError } from '../errors';
import { WrongPinError, MASTER_BYTES, randomBytes } from '../crypto/vault';
import { addAdminLock, addLock, changeAdminPin, changeLockPin, closeAdmin, openAdminLock, removeLock, rotateAdminKey, type AdminAccess, rewrapAllLocks, type VaultHeaderV4 } from '../crypto/locks';
import { samePassword, validateNewPassword } from '../domain/password';
import { syncPinProblem } from '../domain/sync-pin';
import { lockInfoOf, lockKindForRole, rosterProblems } from '../domain/lock-roster';
import type { StaffRecord } from '../domain/staff';
import type { StoreName, VaultGuard, WriteTx } from './atomic';
import type { TabCoordinator } from './coordination';
import { lockoutDelayMs, readApprovalLockout, writeApprovalLockout, type Db, type StoredRecord } from './database';
import { buildLoginIndex, indexPeople, lockForUser, NO_LOCK, readLoginIndex, staffFingerprint, writeLoginIndex } from './login-index';
import { attemptPin, pinFailure } from './pin';
import { readStoredHeader, sameStoredHeader, type StoredVaultHeader } from './vault-header';
import { ADMIN_ONLY_TEXT, assertCanChangeMaster, CHANGED_TEXT, withAdmin } from './vault-admin';

export const SYNC_FIRST_TEXT = 'Saia da sincronização antes. Chame o síndico.';
const SYNC_KEY_TEXT = 'Com sincronização não dá para trocar a chave aqui. Repita em cada aparelho. Depois troque a chave do condomínio.';
const SHARED_LIVES_TEXT = 'A senha da portaria ainda vale. Aposente-a antes de trocar a chave.';
const ADMIN_EXIT_TEXT = 'Senha de administrador só sai pela "Saída de administrador".';
const SHARED_ADMIN_TEXT = 'Crie primeiro o acesso do síndico. A senha da portaria ainda é de administração.';

export type Progress = (text: string) => void;

/** O que as operações precisam da sessão. Os métodos `inQueue*` só valem dentro de `queue`/`queueFrom`. */
export interface LockHost {
  readonly db: Db;
  readonly coord: TabCoordinator;
  /** Fechadura desta sessão e a pessoa dela (só em memória). Imutáveis: a sessão nasce amarrada a elas (`readonly` na Session). */
  readonly lockNumber: number;
  readonly staffId: string | undefined;
  session(): StoredVaultHeader;
  queue<T>(fn: () => Promise<T>): Promise<T>;
  queueFrom<T>(base: StoredVaultHeader, fn: () => Promise<T>): Promise<T>;
  syncActive(): Promise<boolean>;
  inQueueReadStaff(): Promise<{ records: StaffRecord[]; unreadable: StoredRecord[] }>;
  /** Impressão digital da equipe gravada (ids e IVs), para detectar mudança entre o plano e o commit. */
  readFingerprint(): Promise<string>;
  /** Sem troca de chave pendente; com `local`, também sem sincronização (a operação troca M). */
  inQueueAssertState(local: boolean): Promise<void>;
  inQueueWriteHeader(next: VaultHeaderV4, more?: { stores: StoreName[]; fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void; snapshot?: VaultGuard['snapshot'] }): Promise<void>;
  inQueueRekey(next: Awaited<ReturnType<typeof rewrapAllLocks>>, extra: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void): Promise<void>;
  /** Depois do commit de cabeçalho: avisa as outras abas (`pin-changed`) e a tela. */
  inQueueCommitted(): void;
}

/** Cabeçalho gravado agora, v4, e a prova de que esta sessão é de administração (antes de qualquer PBKDF2). */
async function adminHeader(host: LockHost): Promise<VaultHeaderV4> {
  const h = await readStoredHeader(host.db);
  if (!h) throw new UserError(CHANGED_TEXT);
  if (h.version !== 4) throw new UserError('Atualize o cofre antes de usar senhas por pessoa.');
  if (!h.locks.some((l) => l.number === host.lockNumber && l.wrappedSigning !== undefined)) throw new UserError(ADMIN_ONLY_TEXT);
  return h;
}

/** Retrato da equipe e do sync de quando a operação foi planejada (conferido de novo no commit). */
interface Snap {
  records: StaffRecord[];
  fingerprint: string;
  syncing: boolean;
}

interface Planned extends Snap {
  person: StaffRecord;
}

/** Dentro da fila, sem derivar nada: lê a equipe e acha a pessoa ativa. Equipe com registro ilegível não passa (esconderia dono de número). */
function plan(host: LockHost, staffId: string): Promise<Planned> {
  return host.queue(async () => {
    const { records, unreadable } = await host.inQueueReadStaff();
    if (unreadable.length > 0) throw new UserError('Há registros da equipe corrompidos. Repare em Ajustes antes.');
    const person = records.find((p) => p.id === staffId && p.active);
    if (!person) throw new UserError('Pessoa não encontrada.');
    const fingerprint = await host.readFingerprint();
    return { person, records, fingerprint, syncing: await host.syncActive() };
  });
}

/** Dentro da fila, no commit: nada mudou desde a conferência (sync, troca de chave pendente, equipe). */
async function recheck(host: LockHost, p: Snap, local: boolean): Promise<void> {
  if ((await host.syncActive()) !== p.syncing) throw new UserError(CHANGED_TEXT);
  await host.inQueueAssertState(local);
  if ((await host.readFingerprint()) !== p.fingerprint) throw new UserError(CHANGED_TEXT);
}

/**
 * Troca de chave numa operação só (R9): M novo embrulhado nas fechaduras `keep` (de `header`, assinado por `admin`), `rosterProblems`
 * vazio, índice sem quem saiu e `rekey` na mesma transação (mais `extra`). Quem sai e a senha antiga não abrem os dados novos.
 */
async function rotateAndCommit(
  host: LockHost,
  a: { base: VaultHeaderV4; header: VaultHeaderV4; admin: AdminAccess; keep: number[]; staff: StaffRecord[]; snap: Snap; extra?: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void; progress?: Progress },
): Promise<void> {
  assertCanChangeMaster(a.header); // R10
  a.progress?.('Trocando a chave…');
  const m = randomBytes(MASTER_BYTES);
  let next: Awaited<ReturnType<typeof rewrapAllLocks>>;
  try {
    next = await rewrapAllLocks(a.header, a.admin, m, { keep: a.keep });
  } finally {
    m.fill(0);
  }
  const problems = rosterProblems(a.staff, lockInfoOf(next.header));
  if (problems.length > 0) throw new UserError(problems[0]!);
  const index = await buildLoginIndex(indexPeople(a.staff, next.header), (await readLoginIndex(host.db))?.key);
  a.progress?.('Recifrando os dados…');
  await host.queueFrom(a.base, async () => {
    await recheck(host, a.snap, true);
    await host.inQueueRekey(next, (tx, add) => {
      a.extra?.(tx, add);
      writeLoginIndex(tx, add, index);
    });
  });
}

/** Cabeçalho + canário + índice (e `more`) numa transação só, conferindo que a equipe não mudou. */
async function commitHeader(host: LockHost, base: VaultHeaderV4, h1: VaultHeaderV4, p: Snap, staff: StaffRecord[], more?: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void): Promise<void> {
  const problems = rosterProblems(staff, lockInfoOf(h1));
  if (problems.length > 0) throw new UserError(problems[0]!);
  const index = await buildLoginIndex(indexPeople(staff, h1), (await readLoginIndex(host.db))?.key);
  await host.queueFrom(base, async () => {
    await recheck(host, p, false);
    await host.inQueueWriteHeader(h1, {
      stores: ['staff'],
      fill: (tx, add) => {
        more?.(tx, add);
        writeLoginIndex(tx, add, index);
      },
      snapshot: { stores: ['staff'], accept: (d) => staffFingerprint(d.staff ?? []) === p.fingerprint, reject: () => new UserError(CHANGED_TEXT) },
    });
    host.inQueueCommitted();
  });
}

function passwordProblem(person: StaffRecord, password: string, syncing: boolean): string | null {
  const admin = lockKindForRole(person.role) === 'admin';
  const base = validateNewPassword(password, { admin, username: person.username });
  if (base) return base;
  return syncing && !admin ? syncPinProblem(password) : null;
}

/**
 * Cria a senha (fechadura) de uma pessoa ativa com usuário. Porteiro: fechadura comum (8+ com sync); síndico/subsíndico: de
 * administração (12+). Mesmo M, nada é recifrado. Só administração.
 */
export async function createPersonPin(host: LockHost, adminPassword: string, staffId: string, newPassword: string, progress?: Progress): Promise<void> {
  const header = await adminHeader(host);
  if (header.locks.some((l) => l.number === 0 && l.wrappedSigning !== undefined)) throw new UserError(SHARED_ADMIN_TEXT);
  const p = await plan(host, staffId);
  if (!p.person.username) throw new UserError('Cadastre o usuário da pessoa antes de criar a senha.');
  if (header.locks.some((l) => l.number === p.person.number)) throw new UserError('Essa pessoa já tem senha.');
  const bad = passwordProblem(p.person, newPassword, p.syncing);
  if (bad) throw new UserError(bad);
  if (!adminPassword) throw new WrongPinError();
  await host.queue(() => host.inQueueAssertState(false));
  progress?.('Conferindo a sua senha…');
  await withAdmin(
    host.db,
    host.lockNumber,
    adminPassword,
    async (admin, h) => {
      if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
      progress?.('Criando a senha…');
      const h1 =
        lockKindForRole(p.person.role) === 'admin'
          ? await addAdminLock(h, host.lockNumber, adminPassword, p.person.number, newPassword)
          : await addLock(h, admin, p.person.number, newPassword);
      progress?.('Gravando…');
      await commitHeader(host, h, h1, p, p.records);
    },
    host.coord,
  );
}

/** Redefine a senha de quem tem fechadura COMUM (par novo, mesmo M). Administrador troca a própria (e sai pela saída de administrador). */
export async function resetPersonPin(host: LockHost, adminPassword: string, staffId: string, newPassword: string, progress?: Progress): Promise<void> {
  const header = await adminHeader(host);
  const p = await plan(host, staffId);
  const target = header.locks.find((l) => l.number === p.person.number);
  if (!target) throw new UserError('Essa pessoa ainda não tem senha.');
  if (target.wrappedSigning) throw new UserError(ADMIN_EXIT_TEXT);
  const bad = passwordProblem(p.person, newPassword, p.syncing);
  if (bad) throw new UserError(bad);
  if (!adminPassword) throw new WrongPinError();
  await host.queue(() => host.inQueueAssertState(false));
  progress?.('Conferindo a sua senha…');
  await withAdmin(
    host.db,
    host.lockNumber,
    adminPassword,
    async (admin, h) => {
      if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
      progress?.('Criando a senha nova…');
      const h1 = await changeLockPin(h, admin, p.person.number, newPassword);
      progress?.('Gravando…');
      await commitHeader(host, h, h1, p, p.records);
    },
    host.coord,
  );
}

export interface RemoveOptions {
  /** Troca a chave do cofre (R9) junto: quem sai e tem cópia dos dados deixa de abrir os dados novos. Padrão: sim, sem sync e sem a 0. */
  changeKey?: boolean;
  onProgress?: Progress;
}

/** Recusas antes de qualquer PBKDF2. Devolve se pode trocar a chave por padrão. */
function removalChecks(host: LockHost, header: VaultHeaderV4, person: StaffRecord, syncing: boolean, opt: RemoveOptions): boolean {
  const target = header.locks.find((l) => l.number === person.number);
  if (!target) throw new UserError('Essa pessoa não tem senha.');
  const admins = header.locks.filter((l) => l.wrappedSigning !== undefined).length;
  const own = person.number === host.lockNumber || person.id === host.staffId;
  if (target.wrappedSigning) {
    if (admins === 1) throw new UserError('Não dá para remover o último administrador.');
    throw new UserError(own ? 'Você não pode remover a própria senha.' : ADMIN_EXIT_TEXT);
  }
  if (own) throw new UserError('Você não pode remover a própria senha.');
  if (header.locks.length === 1) throw new UserError('Não dá para remover a última senha.');
  const sharedLives = header.locks.some((l) => l.number === 0);
  const changeKey = opt.changeKey ?? (!syncing && !sharedLives);
  if (changeKey && syncing) throw new UserError(SYNC_KEY_TEXT);
  if (changeKey && sharedLives) throw new UserError(SHARED_LIVES_TEXT);
  return changeKey;
}

/**
 * Remove a senha (fechadura comum) de uma pessoa; `deleteRecord` apaga também o registro da equipe, na MESMA transação. Com
 * `changeKey` (R9, numa operação só): M novo embrulhado em todas as fechaduras menos a dela, dados recifrados, índice sem ela.
 * Sem a troca, quem tinha a senha e uma cópia do aparelho ainda lê o que ele tinha; a tela avisa (R2).
 */
async function removeLockOf(host: LockHost, adminPassword: string, staffId: string, opt: RemoveOptions, deleteRecord: boolean): Promise<void> {
  const progress = opt.onProgress;
  const header = await adminHeader(host);
  const p = await plan(host, staffId);
  const changeKey = removalChecks(host, header, p.person, p.syncing, opt);
  if (!adminPassword) throw new WrongPinError();
  await host.queue(() => host.inQueueAssertState(false));
  if (changeKey) await host.queue(() => host.inQueueAssertState(true));
  const staff = deleteRecord ? p.records.filter((r) => r.id !== p.person.id) : p.records;
  const number = p.person.number;
  progress?.('Conferindo a sua senha…');
  await withAdmin(
    host.db,
    host.lockNumber,
    adminPassword,
    async (admin, h) => {
      if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
      const drop = (tx: WriteTx, add: (op: Promise<unknown>) => void) => {
        if (deleteRecord) add(tx.objectStore('staff').delete(p.person.id));
      };
      if (!changeKey) {
        progress?.('Gravando…');
        await commitHeader(host, h, await removeLock(h, admin, number), p, staff, drop);
        return;
      }
      await rotateAndCommit(host, { base: h, header: h, admin, keep: h.locks.map((l) => l.number).filter((n) => n !== number), staff, snap: p, extra: drop, progress });
    },
    host.coord,
  );
}

export function removePersonPin(host: LockHost, adminPassword: string, staffId: string, opt: RemoveOptions = {}): Promise<void> {
  return removeLockOf(host, adminPassword, staffId, opt, false);
}

/** Remove a pessoa que tem senha: a senha e o registro da equipe saem juntos. */
export function removePersonWithPin(host: LockHost, adminPassword: string, staffId: string, opt: RemoveOptions = {}): Promise<void> {
  return removeLockOf(host, adminPassword, staffId, opt, true);
}

/** Pessoas ativas da equipe sem senha própria (quem ainda entra só pela senha da portaria). */
export async function peopleWithoutPin(host: LockHost): Promise<StaffRecord[]> {
  const h = await readStoredHeader(host.db);
  if (!h || h.version !== 4) return [];
  const numbers = new Set(h.locks.map((l) => l.number));
  const { records } = await host.queue(() => host.inQueueReadStaff());
  return records.filter((s) => s.active && !numbers.has(s.number));
}

/** Uma leitura só: pode aposentar a 0? e quem ainda está sem senha própria (vazio se não pode). */
export async function retireStatus(host: LockHost): Promise<{ can: boolean; without: StaffRecord[] }> {
  const can = await canRetireShared(host);
  return { can, without: can ? await peopleWithoutPin(host) : [] };
}

/** Há a 0 (sem administração) convivendo com fechaduras de pessoas? Então ela pode ser aposentada. */
export async function canRetireShared(host: LockHost): Promise<boolean> {
  const h = await readStoredHeader(host.db);
  if (!h || h.version !== 4) return false;
  return h.locks.some((l) => l.number === 0 && l.wrappedSigning === undefined) && h.locks.some((l) => l.number >= 1);
}

/**
 * Aposenta a senha da portaria (fechadura 0): `removeLock(0)`; sem sync (e por padrão) também troca M e recifra, para a senha antiga e
 * os backups antigos não abrirem dados novos. Devolve quem da equipe ainda não tem senha (essas pessoas deixam de entrar).
 */
export async function retireSharedPin(host: LockHost, adminPassword: string, opt: RemoveOptions = {}): Promise<StaffRecord[]> {
  const progress = opt.onProgress;
  const header = await adminHeader(host);
  const shared = header.locks.find((l) => l.number === 0);
  if (!shared) throw new UserError('A senha da portaria já foi aposentada.');
  if (shared.wrappedSigning || header.locks.length === 1) throw new UserError(SHARED_ADMIN_TEXT);
  const syncing = await host.syncActive();
  const changeKey = opt.changeKey ?? !syncing;
  if (changeKey && syncing) throw new UserError(SYNC_KEY_TEXT);
  if (!adminPassword) throw new WrongPinError();
  const staff = await host.queue(async () => {
    const { records, unreadable } = await host.inQueueReadStaff();
    if (unreadable.length > 0) throw new UserError('Há registros da equipe corrompidos. Repare em Ajustes antes.');
    await host.inQueueAssertState(changeKey);
    return { records, fingerprint: await host.readFingerprint() };
  });
  const p: Snap = { records: staff.records, fingerprint: staff.fingerprint, syncing };
  progress?.('Conferindo a sua senha…');
  await withAdmin(
    host.db,
    host.lockNumber,
    adminPassword,
    async (admin, h) => {
      if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
      const h1 = await removeLock(h, admin, 0);
      if (!changeKey) {
        progress?.('Gravando…');
        await commitHeader(host, h, h1, p, p.records);
        return;
      }
      // h1 foi assinado por este mesmo administrador (mesma âncora e mesmo M): o acesso aberto vale para ele.
      await rotateAndCommit(host, { base: h, header: h1, admin, keep: h1.locks.map((l) => l.number), staff: p.records, snap: p, progress });
    },
    host.coord,
  );
  return peopleWithoutPin(host);
}

export interface OwnPasswordOptions {
  /** Porteiro: usuário e senha de um administrador presente. Administrador: não usa. */
  approver?: { username: string; password: string };
  /** Administrador com a única fechadura do cofre e sem sync: troca também a chave (M novo). */
  changeKey?: boolean;
  onProgress?: Progress;
}

/**
 * Contador próprio das confirmações de administrador (`meta['approval-lockout']`), com o mesmo atraso progressivo do bloqueio global.
 * Reserva a tentativa ANTES de derivar, igual para o usuário real e para o caminho falso (-1): nada diz se o nome é de administrador.
 * Só zera quando uma fechadura de administração abre; acertar a senha de uma fechadura comum (o próprio porteiro) não o toca. Sem isso, o
 * porteiro chutaria a senha do síndico, cancelaria, acertaria a própria senha (zera o bloqueio global) e repetiria sem limite.
 */
async function reserveApproval(host: LockHost): Promise<void> {
  await host.coord.withWriteLock(async () => {
    const state = await readApprovalLockout(host.db);
    if (state.lockedUntil > Date.now()) throw new UserError('Muitas tentativas. Aguarde.');
    const failures = state.failures + 1;
    await writeApprovalLockout(host.db, { failures, lockedUntil: Date.now() + lockoutDelayMs(failures) });
  });
}

const OWN_WRONG_TEXT = 'A senha atual não confere.';
export const APPROVER_WRONG_TEXT = 'Usuário ou senha do síndico incorretos. Tente de novo.';

/**
 * "Trocar minha senha" (ID-058e) de quem entrou com fechadura PESSOAL (a 0 compartilhada usa `Session.changePin`).
 * - Porteiro (fechadura comum): a senha atual dele (conta no bloqueio) E a confirmação de um administrador presente, com usuário e
 *   senha (conta no bloqueio global E no contador próprio de confirmação, `reserveApproval`). A assinatura do cabeçalho exige administrador (`changeLockPin`: par novo, mesmo M, índice igual). A
 *   senha nova nunca é comparada com a do administrador, nem o contrário (sem oráculo). Usuário do administrador desconhecido, da
 *   portaria ou que não é de administração cai no caminho falso (-1): mesmo custo, mesma mensagem, conta.
 * - Administrador: a própria senha atual (conta) e a nova, sem terceiro. Única fechadura do cofre: `rotateAdminKey` (âncora e par de
 *   assinatura novos; a chave antiga deixa de valer) e, com `changeKey` sem sync, M novo e recifragem. Com outras fechaduras:
 *   `changeAdminPin` (a âncora continua: não corta senha vazada, isso é a saída de administrador).
 * Nova senha igual à atual é recusada; a regra de cada papel vale (12+ administração, 8+ comum, 8+ com sync).
 */
export async function changeOwnPassword(host: LockHost, currentPassword: string, newPassword: string, opt: OwnPasswordOptions = {}): Promise<void> {
  const progress = opt.onProgress;
  if (host.lockNumber === 0 || host.staffId === undefined) throw new UserError('Esta sessão troca a senha da portaria em outro lugar.');
  const header = await readStoredHeader(host.db);
  if (!header) throw new UserError(CHANGED_TEXT);
  if (header.version !== 4) throw new UserError('Atualize o cofre antes de trocar a senha.');
  const own = header.locks.find((l) => l.number === host.lockNumber);
  if (!own) throw new UserError(CHANGED_TEXT);
  const isAdmin = own.wrappedSigning !== undefined;
  const p = await plan(host, host.staffId);
  if (p.person.number !== host.lockNumber) throw new UserError(CHANGED_TEXT);
  const bad = passwordProblem(p.person, newPassword, p.syncing);
  if (bad) throw new UserError(bad);
  if (samePassword(newPassword, currentPassword)) throw new UserError('A senha nova precisa ser diferente da atual.');
  if (!currentPassword) throw new WrongPinError();
  const sole = header.locks.length === 1;
  if (opt.changeKey && (!isAdmin || !sole)) throw new UserError('Só dá para trocar a chave quando você é a única senha do aparelho.');
  if (opt.changeKey && p.syncing) throw new UserError(SYNC_KEY_TEXT);
  const approver = opt.approver;
  if (!isAdmin && !approver?.password) throw new UserError('Peça ao síndico para confirmar.');
  await host.queue(() => host.inQueueAssertState(false));
  if (opt.changeKey) await host.queue(() => host.inQueueAssertState(true));

  if (!isAdmin && approver) {
    // Só administração vale como confirmação; qualquer outro caso vira o caminho falso (não revela quem é quem).
    let number = await lockForUser(host.db, approver.username);
    if (!header.locks.some((l) => l.number === number && l.wrappedSigning !== undefined)) number = NO_LOCK;
    await reserveApproval(host);
    progress?.('Conferindo o síndico…');
    try {
      await withAdmin(
        host.db,
        number,
        approver.password,
        async (admin, h) => {
          if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
          // Uma fechadura de administração abriu: só aqui o contador de confirmação zera. Depois do síndico vem a senha do porteiro
          // (o acerto dela zera o bloqueio global, mas NÃO o contador de confirmação).
          await host.coord.withWriteLock(() => writeApprovalLockout(host.db, { failures: 0, lockedUntil: 0 }));
          progress?.('Conferindo a sua senha…');
          const mine = await attemptPin(host.db, currentPassword, Date.now, host.coord, { lock: host.lockNumber });
          if (!mine.ok) throw mine.reason === 'wrong' ? new UserError(OWN_WRONG_TEXT) : pinFailure(mine);
          progress?.('Criando a senha nova…');
          const h1 = await changeLockPin(h, admin, host.lockNumber, newPassword);
          progress?.('Gravando…');
          await commitHeader(host, h, h1, p, p.records);
        },
        host.coord,
      );
    } catch (e) {
      if (e instanceof WrongPinError) throw new UserError(APPROVER_WRONG_TEXT);
      throw e;
    }
    return;
  }

  progress?.('Conferindo a sua senha…');
  await withAdmin(
    host.db,
    host.lockNumber,
    currentPassword,
    async (admin, h) => {
      if (!sameStoredHeader(h, host.session())) throw new UserError(CHANGED_TEXT);
      progress?.('Criando a senha nova…');
      if (!sole) {
        const h1 = await changeAdminPin(h, host.lockNumber, currentPassword, newPassword);
        progress?.('Gravando…');
        await commitHeader(host, h, h1, p, p.records);
        return;
      }
      const h1 = await rotateAdminKey(h, admin, [{ number: host.lockNumber, currentPin: currentPassword, newPin: newPassword }]);
      if (!opt.changeKey) {
        progress?.('Gravando…');
        await commitHeader(host, h, h1, p, p.records);
        return;
      }
      const admin1 = await openAdminLock(h1, host.lockNumber, newPassword);
      try {
        await rotateAndCommit(host, { base: h, header: h1, admin: admin1, keep: [host.lockNumber], staff: p.records, snap: p, progress });
      } finally {
        closeAdmin(admin1);
      }
    },
    host.coord,
  );
}
