import type { Role } from '../../shared/domain/permissions.ts';
import { request } from './client';

/** Pessoa da equipe como o servidor devolve. `manageable` diz se quem pergunta pode agir sobre ela (o servidor decide de novo). */
export interface TeamUser {
  id: string;
  username: string;
  name: string;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
  tempPasswordExpiresAt: string | null;
  createdAt: string;
  manageable: boolean;
  self: boolean;
}

/** A senha provisória só vem nesta resposta. Quem chama mostra uma vez e descarta. */
export interface Provisional {
  tempPassword: string;
  expiresAt: string;
  validHours: number;
}

export interface AuditItem {
  seq: number;
  at: string;
  actorKind: 'usuario' | 'suporte' | 'sistema';
  actor: string | null;
  action: string;
  target: string | null;
  meta: Record<string, unknown>;
}

export interface AuditPage {
  items: AuditItem[];
  nextBefore: number | null;
  chain: { head: { seq: number; head: string } | null; badSeq: number | null } | null;
}

async function data<T>(p: Promise<{ data: T | null }>): Promise<T> {
  return (await p).data as T;
}

export const listTeam = async (): Promise<TeamUser[]> => (await data(request<{ users: TeamUser[] }>('GET', '/users'))).users;

export const createUser = (input: { username: string; name: string; role: Role }): Promise<{ user: TeamUser } & Provisional> =>
  data(request<{ user: TeamUser } & Provisional>('POST', '/users', { body: input }));

export const editUser = async (id: string, change: { name?: string; role?: Role }): Promise<TeamUser> =>
  (await data(request<{ user: TeamUser }>('PATCH', `/users/${id}`, { body: change }))).user;

export const resetPassword = (id: string): Promise<Provisional> => data(request<Provisional>('POST', `/users/${id}/reset-password`));

export const setActive = async (id: string, active: boolean): Promise<TeamUser> =>
  (await data(request<{ user: TeamUser }>('POST', `/users/${id}/${active ? 'activate' : 'deactivate'}`))).user;

export const auditPage = (before: number | null): Promise<AuditPage> =>
  data(request<AuditPage>('GET', `/audit?limit=30${before === null ? '' : `&before=${before}`}`));
