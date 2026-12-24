import type { PackageRecord } from './types.ts';
import { STALLED_DAYS } from './pending-view.ts';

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
/** Pendente há mais que isso é sinalizada para devolução (S20). */
export const RETURN_SUGGESTED_DAYS = 365;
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

export interface ShiftSummary {
  received: number;
  delivered: number;
  /** Estado atual: aguardando retirada. */
  waitingNow: number;
  /** Estado atual: aguardando há STALLED_DAYS dias ou mais. */
  stalledNow: number;
}

/**
 * Não existe id de porteiro: a trilha guarda só o nome digitado. Por isso a comparação ignora
 * espaços nas pontas e maiúsculas, e eventos do mesmo nome vindos de outro aparelho (sync) também contam.
 */
function sameOperator(a: string, b: string): boolean {
  const norm = (v: string) => v.trim().toLocaleLowerCase('pt-BR');
  return norm(a) === norm(b);
}

/**
 * Resumo do turno de um porteiro: conta os eventos da trilha feitos por ele (`by`)
 * a partir de `since` (inclusive). "Na portaria" e "paradas" olham todas as encomendas aguardando.
 */
export function summarizeShift(packages: PackageRecord[], operator: string, since: number, now: number): ShiftSummary {
  const s: ShiftSummary = { received: 0, delivered: 0, waitingNow: 0, stalledNow: 0 };
  for (const p of packages) {
    if (p.status === 'aguardando') {
      s.waitingNow++;
      if (now - new Date(p.receivedAt).getTime() >= STALLED_DAYS * DAY_MS) s.stalledNow++;
    }
    for (const e of p.events) {
      if (!sameOperator(e.by, operator)) continue;
      if (new Date(e.at).getTime() < since) continue;
      if (e.action === 'recebido') s.received++;
      else if (e.action === 'entregue') s.delivered++;
    }
  }
  return s;
}

const TIME: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const DAY: Intl.DateTimeFormatOptions = { day: '2-digit', month: '2-digit' };

/** Texto para a passagem de turno: só porteiro, horário e números (sem apto, morador nem código). */
export function formatShiftSummary(s: ShiftSummary, operator: string, since: number, now: number): string {
  const a = new Date(since);
  const b = new Date(now);
  const sameDay = a.toLocaleDateString('pt-BR') === b.toLocaleDateString('pt-BR');
  const t = (d: Date) => d.toLocaleTimeString('pt-BR', TIME);
  const d = (x: Date) => x.toLocaleDateString('pt-BR', DAY);
  const when = sameDay ? `${t(a)}–${t(b)} (${d(a)})` : `${d(a)} ${t(a)} – ${d(b)} ${t(b)}`;
  return (
    `Turno de ${operator}, ${when}: ` +
    `${s.received} ${s.received === 1 ? 'recebida' : 'recebidas'}, ` +
    `${s.delivered} ${s.delivered === 1 ? 'entregue' : 'entregues'}. ` +
    `Na portaria agora: ${s.waitingNow}. Paradas há ${STALLED_DAYS}+ dias: ${s.stalledNow} ${s.stalledNow === 1 ? 'encomenda' : 'encomendas'}.`
  );
}
