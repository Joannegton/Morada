import { daysWaiting, LIMITS, unitLabel, type UnitGroup } from './packages.ts';
import type { PackageRecord } from './types.ts';

export type PendingOrder = 'apto' | 'antigas';

export const STALLED_DAYS = 7;
export const SEARCH_MAX = LIMITS.unit;

/** Busca por apto/bloco: só letras e números, maiúsculas, no tamanho máximo. */
export function cleanPendingQuery(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, SEARCH_MAX);
}

/**
 * Aptos da lista do condomínio que a busca nomeia por inteiro ("101" ou "A101"), no máximo 4.
 * Sem lista, nada: apto fora da lista não ganha atalho.
 */
export function listedUnitsForQuery(
  list: readonly string[] | null | undefined,
  query: string,
): { block: string; unit: string }[] {
  const q = cleanPendingQuery(query);
  if (!q || !list) return [];
  const out: { block: string; unit: string }[] = [];
  for (const key of list) {
    const [block = '', unit = ''] = key.split('|');
    if (!unit) continue;
    const u = unit.toUpperCase();
    if (u === q || `${block.toUpperCase()}${u}` === q) out.push({ block, unit });
    if (out.length === 4) break;
  }
  return out;
}

export function oldestDays(g: UnitGroup, now: Date): number {
  return Math.max(0, ...g.packages.map((p) => daysWaiting(p, now)));
}

function oldestTime(g: UnitGroup): number {
  return Math.min(...g.packages.map((p) => new Date(p.receivedAt).getTime()));
}

/** Encomendas do grupo paradas há STALLED_DAYS+ dias (as que podem ser devolvidas em lote). */
export function stalledPackages(g: UnitGroup, now: Date): PackageRecord[] {
  return g.packages.filter((p) => daysWaiting(p, now) >= STALLED_DAYS);
}

export interface PendingViewOptions {
  query: string;
  order: PendingOrder;
  onlyStalled: boolean;
}

/** Filtra e ordena os grupos (já ordenados por bloco/apto) sem alterar a entrada. */
export function viewPending(groups: UnitGroup[], opts: PendingViewOptions, now: Date): UnitGroup[] {
  const q = cleanPendingQuery(opts.query);
  let out = groups.filter((g) => {
    if (opts.onlyStalled && oldestDays(g, now) < STALLED_DAYS) return false;
    if (!q) return true;
    return g.unit.toUpperCase().includes(q) || g.block.toUpperCase().includes(q) || `${g.block}${g.unit}`.toUpperCase().includes(q);
  });
  if (opts.order === 'antigas') {
    out = out
      .map((g, i) => ({ g, i }))
      .sort((a, b) => oldestTime(a.g) - oldestTime(b.g) || a.i - b.i)
      .map((x) => x.g);
  }
  return out;
}

/**
 * Lista de paradas para o síndico: só apto, quantidade e dias da mais antiga.
 * Sem nome de morador nem código.
 */
export function formatStalledList(groups: UnitGroup[], now: Date): string {
  const stalled = groups.filter((g) => oldestDays(g, now) >= STALLED_DAYS);
  if (stalled.length === 0) return `Nenhuma encomenda parada há ${STALLED_DAYS} dias ou mais.`;
  const date = now.toLocaleDateString('pt-BR');
  const lines = stalled
    .slice()
    .sort((a, b) => oldestDays(b, now) - oldestDays(a, now))
    .map((g) => {
      const n = g.packages.length;
      return `• ${unitLabel(g)}: ${n} ${n === 1 ? 'encomenda' : 'encomendas'}, a mais antiga há ${oldestDays(g, now)} dias`;
    });
  return [`Encomendas paradas há ${STALLED_DAYS}+ dias na portaria (${date}):`, ...lines].join('\n');
}
