import { UserError } from '../errors.ts';
import type { Carrier, PackageEvent, PackageRecord } from './types.ts';

export const LIMITS = { unit: 10, block: 10, name: 80, reason: 200, batchReason: 80, operator: 60 } as const;

/** Texto livre: remove caracteres de controle, junta espaços e corta no limite. */
export function cleanText(value: string, max: number): string {
  return value
    .replace(/[\p{Cf}\u0080-\u009f]/gu, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** "0302 " -> "302"; "a" -> "A". Mantém só letras e números. */
export function normalizeUnit(value: string): string {
  const v = value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, LIMITS.unit);
  return /^\d+$/.test(v) ? String(Number(v)) : v;
}

export function normalizeBlock(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, LIMITS.block);
}

export function unitLabel(p: Pick<PackageRecord, 'block' | 'unit'>): string {
  return p.block ? `Bl. ${p.block} · Apto ${p.unit}` : `Apto ${p.unit}`;
}

export function unitKey(block: string, unit: string): string {
  return `${normalizeBlock(block)}|${normalizeUnit(unit)}`;
}

export interface NewPackageInput {
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
}

export function createPackage(input: NewPackageInput, operator: string, now: Date, id: string): PackageRecord {
  const unit = normalizeUnit(input.unit);
  if (!unit) throw new UserError('Informe o apartamento.');
  const at = now.toISOString();
  return {
    id,
    code: input.code,
    carrier: input.carrier,
    block: normalizeBlock(input.block),
    unit,
    recipientName: cleanText(input.recipientName, LIMITS.name),
    status: 'aguardando',
    receivedAt: at,
    receivedBy: operator,
    events: [{ at, by: operator, action: 'recebido' }],
  };
}

function withEvent(p: PackageRecord, event: PackageEvent): PackageEvent[] {
  return [...p.events, event];
}

function assertPending(p: PackageRecord): void {
  if (p.status !== 'aguardando') throw new UserError(`A encomenda ${p.code} já foi baixada.`);
}

export function markDelivered(
  p: PackageRecord,
  pickedUpBy: string,
  signatureId: string,
  operator: string,
  now: Date,
): PackageRecord {
  assertPending(p);
  const at = now.toISOString();
  const name = cleanText(pickedUpBy, LIMITS.name);
  return {
    ...p,
    status: 'entregue',
    deliveredAt: at,
    deliveredBy: operator,
    pickedUpBy: name,
    signatureId,
    events: withEvent(p, { at, by: operator, action: 'entregue', detail: `Retirado por ${name}` }),
  };
}

export function markClosed(
  p: PackageRecord,
  status: 'devolvido' | 'cancelado',
  reason: string,
  operator: string,
  now: Date,
): PackageRecord {
  assertPending(p);
  const at = now.toISOString();
  const why = cleanText(reason, LIMITS.reason);
  if (!why) throw new UserError('Informe o motivo.');
  return {
    ...p,
    status,
    deliveredAt: at,
    deliveredBy: operator,
    closedReason: why,
    events: withEvent(p, { at, by: operator, action: status, detail: why }),
  };
}

export function changeUnit(p: PackageRecord, block: string, unit: string, operator: string, now: Date): PackageRecord {
  assertPending(p);
  const next = { block: normalizeBlock(block), unit: normalizeUnit(unit) };
  if (!next.unit) throw new UserError('Informe o apartamento.');
  return {
    ...p,
    ...next,
    events: withEvent(p, {
      at: now.toISOString(),
      by: operator,
      action: 'apto_alterado',
      detail: `${unitLabel(p)} → ${unitLabel(next)}`,
    }),
  };
}

export function daysWaiting(p: PackageRecord, now: Date): number {
  return Math.floor((now.getTime() - new Date(p.receivedAt).getTime()) / 86_400_000);
}

/** Registros baixados há mais de `retentionDays` saem do aparelho (minimização de dados, LGPD). */
export function isExpired(p: PackageRecord, retentionDays: number, now: Date): boolean {
  if (p.status === 'aguardando' || !p.deliveredAt) return false;
  return now.getTime() - new Date(p.deliveredAt).getTime() > retentionDays * 86_400_000;
}

export interface UnitGroup {
  key: string;
  block: string;
  unit: string;
  packages: PackageRecord[];
}

export function groupPendingByUnit(packages: PackageRecord[]): UnitGroup[] {
  const groups = new Map<string, UnitGroup>();
  for (const p of packages) {
    if (p.status !== 'aguardando') continue;
    const key = unitKey(p.block, p.unit);
    const group = groups.get(key) ?? { key, block: p.block, unit: p.unit, packages: [] };
    group.packages.push(p);
    groups.set(key, group);
  }
  const collator = new Intl.Collator('pt-BR', { numeric: true });
  return [...groups.values()].sort(
    (a, b) => collator.compare(a.block, b.block) || collator.compare(a.unit, b.unit),
  );
}

/**
 * Aviso para o grupo do condomínio. Só leva apartamento e quantidade:
 * sem nome de morador nem código de rastreio.
 */
export function formatPendingNotice(groups: UnitGroup[], now: Date): string {
  if (groups.length === 0) return 'Nenhuma encomenda aguardando retirada na portaria.';
  const date = now.toLocaleDateString('pt-BR');
  const lines = groups.map((g) => {
    const n = g.packages.length;
    return `• ${unitLabel(g)}: ${n} ${n === 1 ? 'encomenda' : 'encomendas'}`;
  });
  return [`Encomendas aguardando retirada na portaria (${date}):`, ...lines].join('\n');
}

/** Mesmo bloco e apto depois de normalizar (ex.: "0102" e "a" igualam "102" e "A"). */
export function sameUnit(a: { block: string; unit: string }, b: { block: string; unit: string }): boolean {
  return unitKey(a.block, a.unit) === unitKey(b.block, b.unit);
}
