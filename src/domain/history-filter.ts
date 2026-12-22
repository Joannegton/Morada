import { normalizeBlock, normalizeUnit } from './packages';
import type { PackageRecord, PackageStatus } from './types';

export type HistoryPeriod = 'hoje' | '7d' | '30d' | 'tudo';

export const PERIOD_LABEL: Record<HistoryPeriod, string> = {
  hoje: 'Hoje',
  '7d': '7 dias',
  '30d': '30 dias',
  tudo: 'Tudo',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Início do período (ms) ou null para "Tudo". "Hoje" = meia-noite local; 7/30 dias = janela corrida até agora. */
export function periodStart(period: HistoryPeriod, now: Date): number | null {
  if (period === 'tudo') return null;
  if (period === 'hoje') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return now.getTime() - (period === '7d' ? 7 : 30) * DAY_MS;
}

export interface HistoryFilter {
  query: string;
  status: PackageStatus | '';
  /** Bloco exato (já normalizado). Vazio = todos. */
  block: string;
  /** Período sobre receivedAt. Ausente = "Tudo". */
  period?: HistoryPeriod;
}

/** Caixa alta, sem acentos e com espaços juntos, para comparar texto. */
export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** "B 302" ou "B-302" -> bloco B, apto 302. Outros textos retornam null. */
export function parseBlockUnit(query: string): { block: string; unit: string } | null {
  const m = foldText(query).match(/^([0-9A-Z]{1,10})(?: *- *| +)([0-9A-Z]{1,10})$/);
  if (!m) return null;
  return { block: normalizeBlock(m[1] ?? ''), unit: normalizeUnit(m[2] ?? '') };
}

/** Blocos que existem nos registros, em ordem. */
export function listBlocks(packages: Pick<PackageRecord, 'block'>[]): string[] {
  return [...new Set(packages.map((p) => p.block).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'pt-BR', { numeric: true }),
  );
}

/** Filtra e devolve da mais recente para a mais antiga (por receivedAt). `now` existe para teste. */
export function filterHistory(packages: PackageRecord[], filter: HistoryFilter, now: Date = new Date()): PackageRecord[] {
  const since = periodStart(filter.period ?? 'tudo', now);
  const q = foldText(filter.query);
  const qUnit = normalizeUnit(q);
  const qBlockUnit = parseBlockUnit(q);
  const kept = packages.filter((p) => {
    if (since !== null && !(Date.parse(p.receivedAt) >= since)) return false;
    if (filter.status && p.status !== filter.status) return false;
    if (filter.block && p.block !== filter.block) return false;
    if (!q) return true;
    if (qBlockUnit && p.block === qBlockUnit.block && p.unit === qBlockUnit.unit) return true;
    return (
      foldText(p.code).includes(q) ||
      (qUnit !== '' && p.unit === qUnit) ||
      foldText(p.recipientName).includes(q) ||
      foldText(p.pickedUpBy ?? '').includes(q)
    );
  });
  // Data inválida conta como a mais antiga; empate desempata por id, para a ordem ser estável e previsível.
  const time = (p: PackageRecord): number => {
    const t = Date.parse(p.receivedAt);
    return Number.isNaN(t) ? -Infinity : t;
  };
  return kept.sort((a, b) => {
    const ta = time(a);
    const tb = time(b);
    if (ta === tb) return a.id.localeCompare(b.id);
    return ta < tb ? 1 : -1;
  });
}
