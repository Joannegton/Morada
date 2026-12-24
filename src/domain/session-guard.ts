/** Regras de tempo do cliente com sessão no servidor (S3, S21). Puro: o relógio vem de fora. */

/** Tolerância em segundo plano (o porteiro alterna para o WhatsApp). Passou disso, pede a senha de novo. */
export const BACKGROUND_GRACE_MS = 60_000;
/** No máximo 1 `POST /auth/activity` a cada 30 s. */
export const ACTIVITY_INTERVAL_MS = 30_000;
/** Pendentes: atualiza a cada 30 s com a tela visível. */
export const POLL_INTERVAL_MS = 30_000;

/**
 * A sessão da equipe cai ao ficar mais de 60 s oculta e no fechamento da página (S21). A do morador não (D1): dura 90 dias, com
 * 30 de inatividade, e continua ao fechar o app. Só o morador fica de fora.
 */
export function usesBackgroundGuard(role: string): boolean {
  return role !== 'morador';
}

/** Ficou oculto por MAIS que a tolerância (ou o relógio voltou no tempo)? */
export function shouldEndAfterBackground(hiddenAt: number | null, now: number): boolean {
  if (hiddenAt === null) return false;
  const d = now - hiddenAt;
  return d < 0 || d > BACKGROUND_GRACE_MS;
}

/** Já pode avisar o servidor de nova interação? `last` é o envio anterior (ou null). */
export function shouldSendActivity(last: number | null, now: number): boolean {
  return last === null || now < last || now - last >= ACTIVITY_INTERVAL_MS;
}

export interface UnitRow {
  key: string;
  block: string;
  unit: string;
  count: number;
  oldestDays: number;
}

/** Agrupa as pendentes por bloco e apto (ordem natural) com a quantidade e os dias da mais antiga. */
export function groupByUnit(items: readonly { block: string; unit: string; receivedAt: string }[], now: number): UnitRow[] {
  const map = new Map<string, UnitRow>();
  for (const p of items) {
    const key = `${p.block}|${p.unit}`;
    const days = Math.max(0, Math.floor((now - new Date(p.receivedAt).getTime()) / 86_400_000));
    const row = map.get(key);
    if (row) {
      row.count++;
      row.oldestDays = Math.max(row.oldestDays, days);
    } else map.set(key, { key, block: p.block, unit: p.unit, count: 1, oldestDays: days });
  }
  const collator = new Intl.Collator('pt-BR', { numeric: true });
  return [...map.values()].sort((a, b) => collator.compare(a.block, b.block) || collator.compare(a.unit, b.unit));
}

export const SESSION_ENDED_TEXT = 'Sua sessão acabou. Entre de novo.';

/**
 * Um 401 chegou (de uma leitura já em curso, por exemplo). Devolve o aviso da entrada, ou `null` para MANTER a fase:
 * quem já está na entrada (com o aviso de "mais de 1 minuto", por exemplo), ainda carregando ou sem rede não perde a tela.
 */
export function unauthorizedNotice(phase: 'loading' | 'offline' | 'stuck' | 'entry' | 'redeem' | 'new-password' | 'ready'): string | null {
  return phase === 'ready' || phase === 'new-password' ? SESSION_ENDED_TEXT : null;
}
