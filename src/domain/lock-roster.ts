import { UserError } from '../errors';
import { assertStaffList, isStaffNumber, nextFreeNumber, normalizeStaffInput, normalizeUsername, parseUsername, staffConflict, MAX_STAFF_NUMBER, MIN_STAFF_NUMBER, type StaffInput, type StaffRecord, type StaffRole } from './staff';

/**
 * Regras que ligam a equipe às fechaduras do cofre v4 (ID-058). Puro: recebe só números e papéis, nunca PIN nem cabeçalho.
 * `LockInfo` é o que a camada db tira do cabeçalho: número e se a fechadura é de administração.
 */
export interface LockInfo {
  number: number;
  admin: boolean;
}

/** O que `rosterProblems` precisa do cabeçalho: número e se a fechadura é de administração. */
export function lockInfoOf(header: { locks: ReadonlyArray<{ number: number; wrappedSigning?: unknown }> }): LockInfo[] {
  return header.locks.map((l) => ({ number: l.number, admin: l.wrappedSigning !== undefined }));
}

export type LockKind = 'admin' | 'common';

/** Síndico e subsíndico têm fechadura de administração (PIN de 10+); porteiro, comum. */
export function lockKindForRole(role: StaffRole): LockKind {
  switch (role) {
    case 'sindico':
    case 'subsindico':
      return 'admin';
    case 'porteiro':
      return 'common';
  }
}

/** Nome comparável: NFKC, sem caracteres invisíveis (Cf), sem caixa, espaços colapsados. */
export function normalizeStaffName(name: string): string {
  return name.normalize('NFKC').normalize('NFD').replace(/\p{Mn}/gu, '').replace(/\p{Cf}/gu, '').toLocaleLowerCase('pt-BR').replace(/\s+/g, ' ').trim();
}

/** Quem já tem PIN não muda nome, número nem papel (a fechadura e o registro precisam continuar casados). */
export function staffEditProblem(current: StaffRecord, next: StaffInput, hasLock: boolean): string | null {
  if (!hasLock) return null;
  if (next.number !== current.number) return 'Quem tem PIN não muda de número. Remova o PIN antes.';
  if (next.role !== current.role) return 'Quem tem PIN não muda de papel. Remova o PIN antes.';
  if (normalizeStaffName(next.name) !== normalizeStaffName(current.name)) return 'Quem tem PIN não muda de nome. Remova o PIN antes.';
  if (next.username !== current.username) return 'Quem tem PIN não muda de usuário. Remova o PIN antes.';
  return null;
}

/** Número novo para a equipe: recusa o que ainda tem fechadura sem pessoa ativa (órfã), que passaria a abrir o cofre por outra pessoa. */
export function newStaffNumberProblem(number: number, lockNumbers: readonly number[]): string | null {
  if (!isStaffNumber(number)) return `O número vai de ${MIN_STAFF_NUMBER} a ${MAX_STAFF_NUMBER}.`;
  if (lockNumbers.includes(number)) return `O número ${number} ainda tem um PIN sem dono. Chame o síndico.`;
  return null;
}

/**
 * Confere a equipe contra as fechaduras. A 0 (PIN da portaria) fica de fora. Devolve os problemas (vazio = ok):
 * toda fechadura 1..99 tem exatamente uma pessoa ativa com aquele número, e a fechadura é de administração
 * se e só se a pessoa é síndico ou subsíndico. Pessoa sem fechadura é normal (ainda sem PIN).
 */
export function rosterProblems(staff: readonly StaffRecord[], locks: readonly LockInfo[]): string[] {
  const problems: string[] = [];
  const active = staff.filter((s) => s.active);
  for (const lock of locks) {
    if (lock.number === 0) continue;
    const owners = active.filter((s) => s.number === lock.number);
    if (owners.length === 0) {
      problems.push(`O PIN ${lock.number} não tem pessoa ativa.`);
      continue;
    }
    if (owners.length > 1) {
      problems.push(`O número ${lock.number} está em mais de uma pessoa.`);
      continue;
    }
    if (!owners[0]!.username) problems.push(`A pessoa do PIN ${lock.number} não tem usuário.`);
    const wantAdmin = lockKindForRole(owners[0]!.role) === 'admin';
    if (wantAdmin !== lock.admin) problems.push(`O PIN ${lock.number} não combina com o papel da pessoa.`);
  }
  return problems;
}

/** Já existe a pessoa ativa, com PIN próprio, que tem este nome? Devolve-a (sessão na fechadura 0 não pode se passar por ela). */
function ownerWithLock(name: string, staff: readonly StaffRecord[], lockNumbers: readonly number[]): StaffRecord | null {
  const wanted = normalizeStaffName(name);
  if (!wanted) return null;
  const asUser = normalizeUsername(name);
  return staff.find((s) => s.active && lockNumbers.includes(s.number) && (normalizeStaffName(s.name) === wanted || (s.username !== undefined && s.username === asUser))) ?? null;
}

/** Na sessão da fechadura 0: nome de pessoa que tem PIN próprio não vale como operador. */
export function sharedOperatorBlocked(name: string, staff: readonly StaffRecord[], lockNumbers: readonly number[]): boolean {
  return ownerWithLock(name, staff, lockNumbers) !== null;
}

export function sharedOperatorMessage(name: string): string {
  return `${name} tem PIN próprio. Entre com usuário e senha.`;
}

/** Quem vai ter a fechadura de administração nova: pessoa existente da equipe, ou nome novo (sempre com papel síndico). */
export interface AdminPersonChoice {
  /** Pessoa existente. Sem `staffId` nem `name`, procura entre as de administração pelo `username`. */
  staffId?: string;
  /** Pessoa nova (papel síndico, número livre). */
  name?: string;
  /** Usuário digitado (qualquer forma; é normalizado aqui). Obrigatório para quem ainda não tem usuário. */
  username?: string;
}

/**
 * Planeja a pessoa dona da fechadura de administração (promoção do síndico e restauração em aparelho vazio, ID-058c). Puro.
 * `roles`: papéis aceitos para quem já existe. Devolve o registro e a equipe como ficará (com ele), já conferida:
 * `staffConflict` (número, nome e usuário únicos), `assertStaffList` e `rosterProblems` para a fechadura nova (administração).
 * Quem já tem usuário não o troca: usuário digitado diferente é recusado, nunca ignorado. Só lança `UserError`.
 */
export function planAdminPerson(
  staff: readonly StaffRecord[],
  choice: AdminPersonChoice,
  opts: { roles: readonly StaffRole[]; now: string; newId: () => string },
): { record: StaffRecord; staff: StaffRecord[] } {
  const typed = choice.username !== undefined && choice.username.trim() !== '' ? parseUsername(choice.username.trim()) : undefined;
  let record: StaffRecord;
  if (choice.name !== undefined) {
    const number = nextFreeNumber(staff);
    if (number === null) throw new UserError('Equipe cheia.');
    if (typed === undefined) throw new UserError('Informe o usuário do síndico.');
    const clean = normalizeStaffInput({ name: choice.name, role: 'sindico', number, username: typed });
    const conflict = staffConflict(staff, clean);
    if (conflict) throw new UserError(conflict);
    record = { id: opts.newId(), ...clean, active: true, updatedAt: opts.now };
  } else {
    const found =
      choice.staffId !== undefined
        ? staff.find((p) => p.id === choice.staffId)
        : staff.find((p) => p.active && typed !== undefined && p.username === typed && opts.roles.includes(p.role));
    if (!found || !found.active) throw new UserError('Escolha o síndico da equipe, ou informe um nome novo.');
    if (!opts.roles.includes(found.role)) throw new UserError('A pessoa precisa ser síndico ou subsíndico.');
    if (found.username !== undefined && typed !== undefined && typed !== found.username) {
      throw new UserError('Esse não é o usuário cadastrado desta pessoa.');
    }
    const username = found.username ?? typed;
    if (username === undefined) throw new UserError('Informe o usuário do síndico.');
    const conflict = staffConflict(staff, { name: found.name, role: found.role, number: found.number, username }, found.id);
    if (conflict) throw new UserError(conflict);
    record = found.username === username ? found : { ...found, username, updatedAt: opts.now };
  }
  const next = [...staff.filter((p) => p.id !== record.id), record];
  const problems = rosterProblems(next, [{ number: record.number, admin: true }]);
  if (problems.length > 0) throw new UserError(problems[0]!);
  try {
    assertStaffList(next);
  } catch {
    throw new UserError('A equipe tem dados repetidos. Use um backup mais recente.');
  }
  return { record, staff: next };
}
