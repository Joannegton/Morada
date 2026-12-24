import { request } from './client';
import type { Me } from './auth';

export interface Resident {
  id: string;
  username: string;
  name: string;
  block: string;
  unit: string;
  createdAt: string;
}

export interface Invite {
  id: string;
  block: string;
  unit: string;
  createdAt: string;
  expiresAt: string;
  createdBy: string | null;
}

/** O código só vem nesta resposta. Quem chama mostra uma vez e descarta. */
export interface NewInvite {
  id: string;
  code: string;
  expiresAt: string;
  block: string;
  unit: string;
}

async function data<T>(p: Promise<{ data: T | null }>): Promise<T> {
  return (await p).data as T;
}

export const listResidents = (): Promise<{ residents: Resident[]; invites: Invite[] }> => data(request('GET', '/residents'));

export const createInvite = (block: string, unit: string): Promise<NewInvite> => data(request<NewInvite>('POST', '/residents/invites', { body: { block, unit } }));

export async function revokeInvite(id: string): Promise<void> {
  await request('POST', `/residents/invites/${id}/revoke`);
}

export async function deactivateResident(id: string): Promise<void> {
  await request('POST', `/residents/${id}/deactivate`);
}

export const moveOut = (block: string, unit: string): Promise<{ residents: number; invites: number }> => data(request('POST', '/units/move-out', { body: { block, unit } }));

/** Resgata o convite: cria a conta do morador e já abre a sessão (cookie). */
export const redeemInvite = (input: { code: string; username: string; name: string; password: string }): Promise<Me> =>
  data(request<Me>('POST', '/invites/redeem', { body: input }));
