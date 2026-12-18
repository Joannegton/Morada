/** Espera obrigatória para apagar tudo pela tela bloqueada. */
export const WIPE_CONFIRM_DELAY_MS = 60_000;

/** Segundos que faltam até `until` (arredonda para cima, nunca negativo). */
export function remainingSeconds(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}
