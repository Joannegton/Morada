import { UserError } from '../errors.ts';
import { cleanText, LIMITS } from './packages.ts';
import { UUID_RE } from './uuid.ts';

export type StaffRole = 'sindico' | 'subsindico' | 'porteiro';

export const STAFF_ROLES: readonly StaffRole[] = ['sindico', 'subsindico', 'porteiro'];

export const ROLE_LABEL: Record<StaffRole, string> = {
  sindico: 'Síndico',
  subsindico: 'Subsíndico',
  porteiro: 'Porteiro',
};

export const MIN_STAFF_NUMBER = 1;
export const MAX_STAFF_NUMBER = 99;
export const MAX_STAFF = 99;

/**
 * Pessoa da equipe. Só nome e papel (mais o número na portaria, que não é dado pessoal).
 * Pensado para o sync futuro: id estável, `active:false` no lugar de apagar (tombstone) e
 * `updatedAt`/`deviceId` para decidir a versão mais nova.
 */
export interface StaffRecord {
  id: string;
  name: string;
  role: StaffRole;
  /** Número na portaria (1 a 99), único entre as pessoas ativas. */
  number: number;
  active: boolean;
  updatedAt: string;
  /** Aparelho que fez esta versão, quando veio da sincronização; ausente = este aparelho. */
  deviceId?: string;
  /** Usuário de entrada, já normalizado (`parseUsername`). Opcional; obrigatório para quem tem PIN próprio. */
  username?: string;
}

export interface StaffInput {
  name: string;
  role: StaffRole;
  number: number;
  /** Já normalizado por `normalizeStaffInput`. */
  username?: string;
}

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 24;
const USERNAME_RE = /^[a-z][a-z0-9._-]{2,23}$/;
const RESERVED_USERNAMES: readonly string[] = ['portaria', 'admin', 'sindico', 'subsindico'];

export const USERNAME_FORMAT_TEXT = `Usuário: ${USERNAME_MIN} a ${USERNAME_MAX} letras, números, ponto, hífen ou _, começando por letra.`;

/** Forma comparável do usuário: NFKC, sem acento, minúsculas (sem locale). Não valida. Ponto único para criação, login e índice. */
export function normalizeUsername(raw: string): string {
  return raw.normalize('NFKC').normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();
}

/** Normaliza e valida o usuário. Só lança UserError. */
export function parseUsername(raw: string): string {
  const u = normalizeUsername(raw);
  if (!USERNAME_RE.test(u)) throw new UserError(USERNAME_FORMAT_TEXT);
  if (u.replace(/\D/g, '').length >= 8) throw new UserError('Não use CPF nem telefone como usuário.');
  if (RESERVED_USERNAMES.includes(u)) throw new UserError('Esse usuário é reservado. Escolha outro.');
  return u;
}

/** Mensagem de formato do usuário digitado (ou null se serve ou está vazio). Para a tela mostrar antes de salvar. */
export function usernameProblem(raw: string): string | null {
  if (!raw.trim()) return null;
  try {
    parseUsername(raw.trim());
    return null;
  } catch (e) {
    if (e instanceof UserError) return e.message;
    throw e;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const isStaffRole = (v: unknown): v is StaffRole => typeof v === 'string' && (STAFF_ROLES as readonly string[]).includes(v);

export const isStaffNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= MIN_STAFF_NUMBER && v <= MAX_STAFF_NUMBER;

/** Valida e normaliza o que vem da tela. Só lança UserError. */
export function normalizeStaffInput(input: unknown): StaffInput {
  if (!isRecord(input)) throw new UserError('Dados da pessoa inválidos.');
  const name = typeof input.name === 'string' ? cleanText(input.name, LIMITS.operator) : '';
  if (!name) throw new UserError('Informe o nome.');
  if (!isStaffRole(input.role)) throw new UserError('Escolha o papel.');
  if (!isStaffNumber(input.number)) throw new UserError(`O número vai de ${MIN_STAFF_NUMBER} a ${MAX_STAFF_NUMBER}.`);
  const rawUser = typeof input.username === 'string' ? input.username : undefined;
  if (input.username !== undefined && rawUser === undefined) throw new UserError('Dados da pessoa inválidos.');
  const username = rawUser === undefined || rawUser === '' ? undefined : parseUsername(rawUser);
  return { name, role: input.role, number: input.number, ...(username !== undefined && { username }) };
}

/** Número em uso por outra pessoa ativa? Devolve a mensagem ou null. */
export function staffConflict(list: readonly StaffRecord[], input: StaffInput, selfId?: string): string | null {
  const active = list.filter((s) => s.active && s.id !== selfId);
  if (active.some((s) => s.number === input.number)) return `O número ${input.number} já é de outra pessoa.`;
  if (active.some((s) => s.name.toLocaleLowerCase('pt-BR') === input.name.toLocaleLowerCase('pt-BR'))) {
    return 'Já existe uma pessoa com esse nome.';
  }
  if (input.username !== undefined && active.some((s) => s.username === input.username)) return 'Já existe uma pessoa com esse usuário.';
  if (!selfId && active.length >= MAX_STAFF) return 'Equipe cheia.';
  return null;
}

/** Só as ativas, por número. */
export function activeStaff(list: readonly StaffRecord[]): StaffRecord[] {
  return list.filter((s) => s.active).sort((a, b) => a.number - b.number);
}

/** Próximo número livre, ou null. */
export function nextFreeNumber(list: readonly StaffRecord[]): number | null {
  const used = new Set(list.filter((s) => s.active).map((s) => s.number));
  for (let n = MIN_STAFF_NUMBER; n <= MAX_STAFF_NUMBER; n++) if (!used.has(n)) return n;
  return null;
}

const bad = (field: string): UserError => new UserError(`Equipe inválida: ${field}.`);

/** Leitura estrita do que sai do cofre ou do backup. */
export function parseStaffRecord(raw: unknown): StaffRecord {
  if (!isRecord(raw)) throw bad('registro');
  const allowed = ['id', 'name', 'role', 'number', 'active', 'updatedAt', 'deviceId', 'username'];
  if (Object.keys(raw).some((k) => !allowed.includes(k))) throw bad('campos');
  const { id, name, role, number, active, updatedAt, deviceId, username } = raw;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw bad('id');
  if (typeof name !== 'string' || name.length === 0 || cleanText(name, LIMITS.operator) !== name) throw bad('nome');
  if (!isStaffRole(role)) throw bad('papel');
  if (!isStaffNumber(number)) throw bad('número');
  if (typeof active !== 'boolean') throw bad('situação');
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) throw bad('data');
  if (deviceId !== undefined && (typeof deviceId !== 'string' || !UUID_RE.test(deviceId))) throw bad('aparelho');
  if (username !== undefined) {
    // Gravado já normalizado: o que não passa na mesma função (ou muda ao normalizar) é registro inválido.
    if (typeof username !== 'string') throw bad('usuário');
    let ok = false;
    try {
      ok = parseUsername(username) === username;
    } catch {
      ok = false;
    }
    if (!ok) throw bad('usuário');
  }
  return { id, name, role, number, active, updatedAt, ...(deviceId !== undefined && { deviceId }), ...(username !== undefined && { username }) };
}

/** Lista vinda de backup: ids únicos e número único entre as ativas. */
export function assertStaffList(list: readonly StaffRecord[]): void {
  if (new Set(list.map((s) => s.id)).size !== list.length) throw bad('ids repetidos');
  const nums = list.filter((s) => s.active).map((s) => s.number);
  if (new Set(nums).size !== nums.length) throw bad('número repetido');
  const users = list.filter((s) => s.active && s.username !== undefined).map((s) => s.username);
  if (new Set(users).size !== users.length) throw bad('usuário repetido');
}
