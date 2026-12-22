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

/** Registro com o texto já normalizado e a data já convertida, para a busca não refazer isso a cada tecla. */
export interface IndexedPackage {
  pkg: PackageRecord;
  /** receivedAt em ms; data inválida vale -Infinity (a mais antiga). */
  time: number;
  code: string;
  name: string;
  picked: string;
}

/** Registros indexados, já ordenados do mais recente para o mais antigo. */
export type HistoryIndex = readonly IndexedPackage[];

function receivedTime(p: PackageRecord): number {
  const t = Date.parse(p.receivedAt);
  return Number.isNaN(t) ? -Infinity : t;
}

/** Ordena uma vez (receivedAt desc; empate por id) e normaliza o texto uma vez. Custo O(n log n), pago só quando os dados mudam. */
export function buildHistoryIndex(packages: readonly PackageRecord[]): HistoryIndex {
  const items: IndexedPackage[] = packages.map((pkg) => ({
    pkg,
    time: receivedTime(pkg),
    code: foldText(pkg.code),
    name: foldText(pkg.recipientName),
    picked: foldText(pkg.pickedUpBy ?? ''),
  }));
  return items.sort((a, b) => {
    if (a.time === b.time) return a.pkg.id.localeCompare(b.pkg.id);
    return a.time < b.time ? 1 : -1;
  });
}

/** Quantos itens do índice (ordenado desc) têm time >= since. Busca binária. */
export function countSince(index: HistoryIndex, since: number): number {
  let lo = 0;
  let hi = index.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((index[mid]?.time ?? -Infinity) >= since) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Mesmo resultado do filtro ingênuo (oráculo em tests/helpers), usando só o índice. Não reordena: o índice já está na ordem final. */
export function filterIndexed(index: HistoryIndex, filter: HistoryFilter, now: Date = new Date()): PackageRecord[] {
  const since = periodStart(filter.period ?? 'tudo', now);
  const q = foldText(filter.query);
  const qUnit = normalizeUnit(q);
  const qBlockUnit = parseBlockUnit(q);
  const candidates = since === null ? index : index.slice(0, countSince(index, since));
  const out: PackageRecord[] = [];
  for (const it of candidates) {
    const p = it.pkg;
    if (filter.status && p.status !== filter.status) continue;
    if (filter.block && p.block !== filter.block) continue;
    if (
      q &&
      !(qBlockUnit && p.block === qBlockUnit.block && p.unit === qBlockUnit.unit) &&
      !(it.code.includes(q) || (qUnit !== '' && p.unit === qUnit) || it.name.includes(q) || it.picked.includes(q))
    ) {
      continue;
    }
    out.push(p);
  }
  return out;
}

/** Teto de itens no DOM: acima disso, o porteiro refina a busca. */
export const MAX_RENDERED = 500;

/** Quantos itens mostrar: o pedido, limitado pelo teto e pelo total. */
export function visibleCount(limit: number, total: number, max: number = MAX_RENDERED): number {
  return Math.max(0, Math.min(limit, max, total));
}
