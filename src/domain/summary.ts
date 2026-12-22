import type { PackageRecord } from './types';

export interface PeriodSummary {
  received: number;
  delivered: number;
  returned: number;
  cancelled: number;
  /** Estado atual (sem filtro de período): aguardando retirada. */
  waitingNow: number;
  /** Estado atual (sem filtro de período): aguardando há 7 dias ou mais. */
  staleNow: number;
  /** Média entre chegada e retirada, só das entregues; null se não houver. */
  avgPickupMs: number | null;
}

export const STALE_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * Resumo. Fluxo do período (recebidas, entregues, devolvidas, canceladas, média):
 * mesma regra da planilha, entra quem foi recebido a partir de `since`
 * (inclusive, sem limite superior). "Na portaria agora" olha todas as encomendas
 * aguardando, sem filtro de período.
 */
export function summarize(packages: PackageRecord[], since: number, now: number): PeriodSummary {
  const s: PeriodSummary = { received: 0, delivered: 0, returned: 0, cancelled: 0, waitingNow: 0, staleNow: 0, avgPickupMs: null };
  let sum = 0;
  let n = 0;
  for (const p of packages) {
    const at = new Date(p.receivedAt).getTime();
    if (p.status === 'aguardando') {
      s.waitingNow++;
      if (now - at >= STALE_DAYS * DAY_MS) s.staleNow++;
    }
    if (at < since) continue;
    s.received++;
    if (p.status === 'entregue') {
      s.delivered++;
      const end = p.deliveredAt ? new Date(p.deliveredAt).getTime() : NaN;
      if (Number.isFinite(end) && end >= at) {
        sum += end - at;
        n++;
      }
    } else if (p.status === 'devolvido') s.returned++;
    else if (p.status === 'cancelado') s.cancelled++;
  }
  if (n > 0) s.avgPickupMs = sum / n;
  return s;
}

/** Arredonda para o minuto mais próximo (59,5 s vira "1 min"). "2 h 15 min", "1 dia 3 h", "40 min", "menos de 1 min". */
export function formatDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'menos de 1 min';
  const days = Math.floor(min / 1440);
  const hours = Math.floor((min % 1440) / 60);
  const mins = min % 60;
  if (days > 0) return `${days} ${days === 1 ? 'dia' : 'dias'}${hours ? ` ${hours} h` : ''}`;
  if (hours > 0) return mins ? `${hours} h ${mins} min` : `${hours} h`;
  return `${mins} min`;
}
