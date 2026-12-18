/** Janela em que "Mesmo apto" é oferecido depois de um recebimento. */
export const SAME_UNIT_WINDOW_MS = 2 * 60_000;

/** Verdadeiro se o último recebimento foi há menos de 2 min. Relógio voltando → falso. */
export function isRecentReceipt(lastAt: number, now: number, windowMs = SAME_UNIT_WINDOW_MS): boolean {
  const elapsed = now - lastAt;
  return elapsed >= 0 && elapsed < windowMs;
}
