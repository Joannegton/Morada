import type { MonthlyReport } from '../../shared/domain/monthly-report.ts';
import { ApiError, request, requestCsv, type ApiResult } from './client';
import type { PackageView } from './packages';

export interface CondoSettings {
  name: string;
  retentionDays: number;
  autoLockMinutes: number;
  unitCount: number;
}

export interface UnitItem {
  block: string;
  unit: string;
}

export interface ContactEntry {
  phone: string;
  label?: string;
}

export interface Contact {
  block: string;
  unit: string;
  entries: ContactEntry[];
  updatedAt: string;
}

export interface Notice {
  text: string;
  links: { label: string; href: string }[];
}

const enc = encodeURIComponent;

function payloadOf<T>(r: ApiResult<T>): T {
  if (r.data === null) throw new ApiError(r.status, 'erro_servidor', 'Algo deu errado. Tente novamente.');
  return r.data;
}

export const getSettings = async (): Promise<CondoSettings> => payloadOf(await request<CondoSettings>('GET', '/condo/settings'));

export const saveSettings = async (s: { retentionDays: number; autoLockMinutes: number }): Promise<CondoSettings> =>
  payloadOf(await request<CondoSettings>('PUT', '/condo/settings', { body: s }));

/** Lista de aptos do condomínio (a equipe toda lê; vazia = sem exigência). */
export const listUnits = async (): Promise<UnitItem[]> => payloadOf(await request<{ units: UnitItem[] }>('GET', '/units')).units;

/** Troca a lista inteira. Lista vazia desliga a exigência. */
export const replaceUnits = async (keys: string[]): Promise<{ count: number; added: number; removed: number; contactsRemoved: number; residentsDeactivated: number }> =>
  payloadOf(await request<{ count: number; added: number; removed: number; contactsRemoved: number; residentsDeactivated: number; ignoredCount: number }>('PUT', '/units', { body: { keys } }));

export const listContacts = async (): Promise<Contact[]> => payloadOf(await request<{ contacts: Contact[] }>('GET', '/contacts')).contacts;

export const saveContact = async (block: string, unit: string, entries: ContactEntry[]): Promise<Contact> =>
  payloadOf(await request<{ contact: Contact }>('PUT', '/contacts', { body: { block, unit, entries } })).contact;

export async function deleteContact(block: string, unit: string): Promise<void> {
  await request<null>('DELETE', `/contacts?block=${enc(block)}&unit=${enc(unit)}`);
}

/** Texto e links do WhatsApp de UM apto (o servidor escolhe o texto; nada fica guardado no aparelho). */
export const notice = async (block: string, unit: string, kind: 'arrival' | 'pickup'): Promise<Notice> =>
  payloadOf(await request<Notice>('POST', `/contacts/notice?block=${enc(block)}&unit=${enc(unit)}&kind=${kind}`));

/** Planilha CSV gerada no servidor (sem telefone, neutralizada). */
export const exportCsv = (days: number): Promise<Blob> => requestCsv(`/export/packages?days=${days}`);

export const monthlyReport = async (year: number, month: number): Promise<MonthlyReport> =>
  payloadOf(await request<MonthlyReport>('GET', `/reports/monthly?year=${year}&month=${month}`));

/** Administração corrige o nome de quem retirou (fica no histórico como reparo). */
export const correctPickup = async (id: string, pickedUpBy: string): Promise<PackageView> =>
  payloadOf(await request<{ package: PackageView }>('POST', `/packages/${enc(id)}/picked-up-by`, { body: { pickedUpBy } })).package;
