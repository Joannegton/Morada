import { unitKey } from '../../shared/domain/packages.ts';
import { STALLED_DAYS } from '../../shared/domain/pending-view.ts';

export { STALLED_DAYS };

const DAY_MS = 86_400_000;

/** Dias inteiros desde o recebimento (nunca negativo). */
export function waitingDays(receivedAt: string, now: number): number {
  return Math.max(0, Math.floor((now - new Date(receivedAt).getTime()) / DAY_MS));
}

interface Waiting {
  id: string;
  block: string;
  unit: string;
  receivedAt: string;
}

/** Paradas há `STALLED_DAYS` dias ou mais. */
export function stalled<T extends Waiting>(items: readonly T[], now: number): T[] {
  return items.filter((p) => waitingDays(p.receivedAt, now) >= STALLED_DAYS);
}

/** Pendentes de um apto (bloco e apto normalizados pelo domínio), da mais antiga para a mais nova. */
export function pendingOfUnit<T extends Waiting>(items: readonly T[], block: string, unit: string): T[] {
  const key = unitKey(block, unit);
  return items.filter((p) => unitKey(p.block, p.unit) === key).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
}

/** Agrupa por bloco e apto, em ordem natural. */
export function groupWaiting<T extends Waiting>(items: readonly T[]): { key: string; block: string; unit: string; items: T[] }[] {
  const map = new Map<string, { key: string; block: string; unit: string; items: T[] }>();
  for (const p of items) {
    const key = `${p.block}|${p.unit}`;
    const g = map.get(key);
    if (g) g.items.push(p);
    else map.set(key, { key, block: p.block, unit: p.unit, items: [p] });
  }
  const c = new Intl.Collator('pt-BR', { numeric: true });
  return [...map.values()].sort((a, b) => c.compare(a.block, b.block) || c.compare(a.unit, b.unit));
}
