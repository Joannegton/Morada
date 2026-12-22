/** Tempo máximo em segundo plano sem bloquear. */
export const BACKGROUND_LOCK_MS = 30_000;

/**
 * Bloqueia se o app ficou oculto por MAIS de 30 s. Sem horário guardado, não bloqueia.
 * Relógio que voltou no tempo (diferença negativa) também bloqueia.
 */
export function shouldLockAfterBackground(hiddenAt: number | null, now: number): boolean {
  if (hiddenAt === null) return false;
  const d = now - hiddenAt;
  return d < 0 || d > BACKGROUND_LOCK_MS;
}

/** Bloqueia se passou MAIS que o limite (em minutos) sem atividade, ou se o relógio voltou no tempo. */
export function shouldLockForInactivity(lastActivity: number, now: number, limitMinutes: number): boolean {
  const d = now - lastActivity;
  return d < 0 || d > limitMinutes * 60_000;
}
