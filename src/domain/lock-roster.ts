import { isStaffNumber, normalizeUsername, MAX_STAFF_NUMBER, MIN_STAFF_NUMBER, type StaffInput, type StaffRecord, type StaffRole } from './staff';

/**
 * Regras que ligam a equipe às fechaduras do cofre v4 (ID-058). Puro: recebe só números e papéis, nunca PIN nem cabeçalho.
 * `LockInfo` é o que a camada db tira do cabeçalho: número e se a fechadura é de administração.
 */
export interface LockInfo {
  number: number;
  admin: boolean;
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
