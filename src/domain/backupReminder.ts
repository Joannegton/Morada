export const BACKUP_INTERVAL_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;

/**
 * Precisa lembrar do backup? Mais de 7 dias desde o último; ou nunca fez e há encomenda.
 * Data ilegível ou no futuro (relógio voltou) não prova backup recente: melhor lembrar.
 */
export function needsBackupReminder(lastBackupAt: string | undefined, hasPackages: boolean, now: Date): boolean {
  if (lastBackupAt === undefined) return hasPackages;
  const t = Date.parse(lastBackupAt);
  if (!Number.isFinite(t) || t > now.getTime()) return true;
  return now.getTime() - t > BACKUP_INTERVAL_DAYS * DAY_MS;
}
