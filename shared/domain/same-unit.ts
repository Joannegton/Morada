/** Janela em que "Mesmo apto" é oferecido depois de um recebimento. */
export const SAME_UNIT_WINDOW_MS = 2 * 60_000;

/** Verdadeiro se o último recebimento foi há menos de 2 min. Relógio voltando → falso. */
export function isRecentReceipt(lastAt: number, now: number, windowMs = SAME_UNIT_WINDOW_MS): boolean {
  const elapsed = now - lastAt;
  return elapsed >= 0 && elapsed < windowMs;
}

/** Janela em que "Desfazer" é oferecido depois de um recebimento. */
export const UNDO_WINDOW_MS = 10_000;

/** Verdadeiro se ainda dá para desfazer o recebimento feito em `receivedAt`. */
export function canUndoReceipt(receivedAt: number, now: number): boolean {
  return isRecentReceipt(receivedAt, now, UNDO_WINDOW_MS);
}
