import type { PackageRecord } from './types.ts';
import { STALE_DAYS } from './summary.ts';

export const DAY_MS = 86_400_000;
/** Contagem por bloco abaixo disto vira "menos de 3": evita identificar um morador por um bloco com poucas encomendas (LGPD). */
export const MIN_BLOCK_COUNT = 3;

export interface MonthlyReport {
  ano: number;
  /** 1 a 12. */
  mes: number;
  received: number;
  delivered: number;
  returned: number;
  cancelled: number;
  /** Média entre chegada e retirada, só das entregues no mês; null se não houver. */
  avgPickupMs: number | null;
  medianPickupMs: number | null;
  /** Recebidas no mês que esperaram 7 dias ou mais, contando a espera até min(baixa, fim do mês, agora). */
  stale: number;
  /** Encomendas que estavam aguardando no último instante do mês (ou em `agora`, no mês corrente). */
  waitingAtEnd: number;
  /** Recebidas no mês por bloco; `received` é null quando a contagem é menor que 3. Vazio se nenhuma tem bloco. Nunca por apto. */
  byBlock: { block: string; received: number | null }[];
}

const ACTION_BY_STATUS = { entregue: 'entregue', devolvido: 'devolvido', cancelado: 'cancelado' } as const;

/** Instante da baixa: último evento da trilha da ação do status; sem ele, `deliveredAt` (gravado em toda baixa). NaN se não houver. */
function closedAt(p: PackageRecord): number {
  if (p.status === 'aguardando') return NaN;
  const action = ACTION_BY_STATUS[p.status];
  for (let i = p.events.length - 1; i >= 0; i--) {
    const e = p.events[i];
    if (e && e.action === action) return new Date(e.at).getTime();
  }
  return p.deliveredAt ? new Date(p.deliveredAt).getTime() : NaN;
}

/**
 * Relatório do mês do calendário no fuso local (dia 1º 00:00 até o último dia 23:59:59.999). Só contagens agregadas:
 * nenhum nome, código, apto ou telefone.
 * - recebidas: `receivedAt` no mês;
 * - entregues, devolvidas, canceladas: data do evento de baixa no mês (mesmo que tenham chegado antes);
 * - tempo até a retirada (média e mediana): só das entregues no mês, da chegada à baixa;
 * - paradas 7+ (limite `STALE_DAYS`, o mesmo do resumo): entre as recebidas no mês, as que esperaram 7 dias ou mais até
 *   min(baixa, fim do mês, agora). Assim o relatório de um mês passado não muda com o dia em que é gerado;
 * - aguardando no fim do mês: recebidas até o último instante do mês (ou `agora`) e ainda não baixadas nele.
 * `mes` vai de 1 a 12.
 */
export function monthlyReport(packages: PackageRecord[], ano: number, mes: number, agora: number, utcOffsetMinutes?: number): MonthlyReport {
  // Com `utcOffsetMinutes` (ex.: -180 no Brasil) o mês é o do calendário nesse fuso fixo, não o do processo (servidor em UTC).
  const at0 = (m: number): number => (utcOffsetMinutes === undefined ? new Date(ano, m, 1).getTime() : Date.UTC(ano, m, 1) - utcOffsetMinutes * 60_000);
  const start = at0(mes - 1);
  const monthEnd = at0(mes); // exclusivo
  const limit = Math.min(monthEnd, agora);
  const inMonth = (t: number) => t >= start && t < monthEnd;
  const r: MonthlyReport = {
    ano, mes, received: 0, delivered: 0, returned: 0, cancelled: 0,
    avgPickupMs: null, medianPickupMs: null, stale: 0, waitingAtEnd: 0, byBlock: [],
  };
  const times: number[] = [];
  const blocks = new Map<string, number>();
  for (const p of packages) {
    const at = new Date(p.receivedAt).getTime();
    const closed = closedAt(p);
    if (inMonth(at)) {
      r.received++;
      if (p.block) blocks.set(p.block, (blocks.get(p.block) ?? 0) + 1);
      if (Math.min(Number.isFinite(closed) ? closed : Infinity, limit) - at >= STALE_DAYS * DAY_MS) r.stale++;
    }
    if (at < limit && !(closed < limit)) r.waitingAtEnd++;
    if (Number.isFinite(closed) && inMonth(closed)) {
      if (p.status === 'entregue') {
        r.delivered++;
        if (closed >= at) times.push(closed - at);
      } else if (p.status === 'devolvido') r.returned++;
      else if (p.status === 'cancelado') r.cancelled++;
    }
  }
  const n = times.length;
  if (n > 0) {
    times.sort((a, b) => a - b);
    r.avgPickupMs = times.reduce((a, b) => a + b, 0) / n;
    const m = n >> 1;
    r.medianPickupMs = n % 2 ? (times[m] ?? 0) : ((times[m - 1] ?? 0) + (times[m] ?? 0)) / 2;
  }
  r.byBlock = [...blocks]
    .map(([block, c]) => ({ block, received: c < MIN_BLOCK_COUNT ? null : c }))
    .sort((a, b) => a.block.localeCompare(b.block, 'pt-BR', { numeric: true }));
  return r;
}

export function isEmptyReport(r: MonthlyReport): boolean {
  return r.received + r.delivered + r.returned + r.cancelled === 0;
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

export function monthName(ano: number, mes: number): string {
  return `${MESES[mes - 1] ?? ''} de ${ano}`;
}

/** Últimos `n` meses (do mais recente), a partir do mês de `agora`. */
export function lastMonths(agora: number, n = 12): { ano: number; mes: number }[] {
  const d = new Date(agora);
  const out: { ano: number; mes: number }[] = [];
  for (let i = 0; i < n; i++) {
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push({ ano: x.getFullYear(), mes: x.getMonth() + 1 });
  }
  return out;
}

/** Texto curto para WhatsApp ou e-mail. `fmt` formata durações. */
export function reportText(r: MonthlyReport, fmt: (ms: number) => string): string {
  const lines = [
    `Relatório de encomendas - ${monthName(r.ano, r.mes)}`,
    `Recebidas: ${r.received}`,
    `Entregues: ${r.delivered}`,
    `Devolvidas: ${r.returned}`,
    `Canceladas: ${r.cancelled}`,
    `Tempo médio até a retirada: ${r.avgPickupMs === null ? '-' : fmt(r.avgPickupMs)}`,
    `Tempo mediano até a retirada: ${r.medianPickupMs === null ? '-' : fmt(r.medianPickupMs)}`,
    `Paradas ${STALE_DAYS}+ dias (das recebidas no mês): ${r.stale}`,
    `Aguardando no fim do mês: ${r.waitingAtEnd}`,
  ];
  if (r.byBlock.length > 0) {
    lines.push('Recebidas por bloco:');
    for (const b of r.byBlock) lines.push(`Bloco ${b.block}: ${b.received === null ? `menos de ${MIN_BLOCK_COUNT}` : b.received}`);
  }
  lines.push('Baixas contadas no mês em que aconteceram.');
  return lines.join('\n');
}
