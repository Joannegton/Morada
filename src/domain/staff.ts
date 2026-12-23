import { UserError } from '../errors';
import { cleanText, LIMITS } from './packages';
import { UUID_RE } from './uuid';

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
}

export interface StaffInput {
  name: string;
  role: StaffRole;
  number: number;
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
  return { name, role: input.role, number: input.number };
}

/** Número em uso por outra pessoa ativa? Devolve a mensagem ou null. */
export function staffConflict(list: readonly StaffRecord[], input: StaffInput, selfId?: string): string | null {
  const active = list.filter((s) => s.active && s.id !== selfId);
  if (active.some((s) => s.number === input.number)) return `O número ${input.number} já é de outra pessoa.`;
  if (active.some((s) => s.name.toLocaleLowerCase('pt-BR') === input.name.toLocaleLowerCase('pt-BR'))) {
    return 'Já existe uma pessoa com esse nome.';
  }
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
  const allowed = ['id', 'name', 'role', 'number', 'active', 'updatedAt', 'deviceId'];
  if (Object.keys(raw).some((k) => !allowed.includes(k))) throw bad('campos');
  const { id, name, role, number, active, updatedAt, deviceId } = raw;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw bad('id');
  if (typeof name !== 'string' || name.length === 0 || cleanText(name, LIMITS.operator) !== name) throw bad('nome');
  if (!isStaffRole(role)) throw bad('papel');
  if (!isStaffNumber(number)) throw bad('número');
  if (typeof active !== 'boolean') throw bad('situação');
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) throw bad('data');
  if (deviceId !== undefined && (typeof deviceId !== 'string' || !UUID_RE.test(deviceId))) throw bad('aparelho');
  return { id, name, role, number, active, updatedAt, ...(deviceId !== undefined && { deviceId }) };
}

/** Lista vinda de backup: ids únicos e número único entre as ativas. */
export function assertStaffList(list: readonly StaffRecord[]): void {
  if (new Set(list.map((s) => s.id)).size !== list.length) throw bad('ids repetidos');
  const nums = list.filter((s) => s.active).map((s) => s.number);
  if (new Set(nums).size !== nums.length) throw bad('número repetido');
}
