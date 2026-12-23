import { UserError } from '../errors.ts';
import { normalizePhoneBR } from './phone.ts';
import { cleanText, normalizeBlock, normalizeUnit, unitKey } from './packages.ts';

export const MAX_CONTACT_ENTRIES = 2;
export const MAX_LABEL = 20;

export interface ContactEntry {
  /** Saída de normalizePhoneBR (só dígitos, DDD + número). */
  phone: string;
  label?: string;
}

export interface ContactRecord {
  id: string;
  block: string;
  unit: string;
  entries: ContactEntry[];
  updatedAt: string;
  /** Aparelho que fez esta versão, quando ela veio da sincronização; ausente = este aparelho. */
  deviceId?: string;
}

import { UUID_RE } from './uuid.ts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Remove também controles e invisíveis (bidi, largura zero, BOM, C1) para o rótulo não enganar a leitura. */
const cleanLabel = (value: string): string => cleanText(value.replace(/\p{Cf}/gu, ''), MAX_LABEL).replace(/\p{Cc}/gu, '').trim();

/** Valida e normaliza a lista vinda da tela. Só lança UserError, nunca TypeError. */
export function normalizeContactEntries(input: unknown): ContactEntry[] {
  if (!Array.isArray(input)) throw new UserError('Telefones inválidos.');
  if (input.length > MAX_CONTACT_ENTRIES) throw new UserError(`No máximo ${MAX_CONTACT_ENTRIES} telefones por apartamento.`);
  const out: ContactEntry[] = [];
  for (const raw of input as unknown[]) {
    if (!isRecord(raw) || typeof raw.phone !== 'string') throw new UserError('Telefone inválido. Use DDD + número.');
    const phone = normalizePhoneBR(raw.phone);
    if (!phone) throw new UserError('Telefone inválido. Use DDD + número.');
    if (out.some((e) => e.phone === phone)) throw new UserError('Telefone repetido neste apartamento.');
    if (raw.label !== undefined && raw.label !== null && typeof raw.label !== 'string') {
      throw new UserError('Rótulo inválido.');
    }
    const label = typeof raw.label === 'string' ? cleanLabel(raw.label) : '';
    out.push(label ? { phone, label } : { phone });
  }
  return out;
}

const badRecord = (field: string): UserError => new UserError(`Contato inválido: ${field}.`);

/** Leitura estrita do que sai do cofre ou do backup: já tem de estar na forma normalizada. */
export function parseContactRecord(raw: unknown): ContactRecord {
  if (!isRecord(raw)) throw badRecord('registro');
  const allowed = ['id', 'block', 'unit', 'entries', 'updatedAt', 'deviceId'];
  if (Object.keys(raw).some((k) => !allowed.includes(k))) throw badRecord('campos');
  const { id, block, unit, entries, updatedAt, deviceId } = raw;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw badRecord('id');
  if (typeof block !== 'string' || normalizeBlock(block) !== block) throw badRecord('bloco');
  if (typeof unit !== 'string' || unit.length === 0 || normalizeUnit(unit) !== unit) throw badRecord('apartamento');
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_CONTACT_ENTRIES) throw badRecord('telefones');
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) throw badRecord('data');
  const parsed: ContactEntry[] = [];
  for (const e of entries as unknown[]) {
    if (!isRecord(e) || Object.keys(e).some((k) => k !== 'phone' && k !== 'label')) throw badRecord('telefone');
    if (typeof e.phone !== 'string' || normalizePhoneBR(e.phone) !== e.phone) throw badRecord('telefone');
    if (parsed.some((p) => p.phone === e.phone)) throw badRecord('telefone repetido');
    if (e.label === undefined) {
      parsed.push({ phone: e.phone });
      continue;
    }
    if (typeof e.label !== 'string' || e.label.length === 0 || cleanLabel(e.label) !== e.label) throw badRecord('rótulo');
    parsed.push({ phone: e.phone, label: e.label });
  }
  if (deviceId !== undefined && (typeof deviceId !== 'string' || !UUID_RE.test(deviceId))) throw badRecord('aparelho');
  return { id, block, unit, entries: parsed, updatedAt, ...(deviceId !== undefined && { deviceId }) };
}

/** Um registro por apartamento: em caso de duplicados (abas concorrentes), fica o de updatedAt mais recente. */
export function pickLatestPerUnit(records: ContactRecord[]): ContactRecord[] {
  const best = new Map<string, ContactRecord>();
  for (const r of records) {
    const key = unitKey(r.block, r.unit);
    const cur = best.get(key);
    if (!cur) {
      best.set(key, r);
      continue;
    }
    const a = Date.parse(r.updatedAt);
    const b = Date.parse(cur.updatedAt);
    if (a > b || (a === b && r.id > cur.id)) best.set(key, r);
  }
  return [...best.values()];
}
