import { passwordLength } from './password';

/**
 * Aviso da restauração de backup num aparelho sincronizado (ID-031, N17): `unsent` = mudanças locais ainda não
 * enviadas (registros `dirty` do store `sync`). Sem nenhuma, não há aviso.
 */
export function unsentChangesWarning(unsent: number): string | null {
  if (!Number.isInteger(unsent) || unsent <= 0) return null;
  const lost = unsent === 1 ? '1 mudança ainda não enviada será perdida.' : `${unsent} mudanças ainda não enviadas serão perdidas.`;
  return `A sincronização será desligada neste aparelho. ${lost}`;
}

/** PIN abaixo disto, num arquivo de backup, cai por força bruta offline em pouco tempo (README: ordem de grandeza). */
export const BACKUP_PIN_RECOMMENDED_LENGTH = 8;

/** Aviso (não bloqueia) ao baixar o backup com PIN curto; `null` com o campo vazio ou PIN de 8+ dígitos. */
export function shortPinBackupWarning(pin: string): string | null {
  if (pin.length === 0 || passwordLength(pin) >= BACKUP_PIN_RECOMMENDED_LENGTH) return null;
  return 'Senha curta: quem pegar o arquivo pode descobri-la em minutos. Use 8 caracteres ou mais.';
}

/** Backups v1/v2 não têm lista autenticada: não dá para saber se foram cortados. */
export const OLD_BACKUP_WARNING = 'Backup antigo: não dá para conferir se está completo. Depois de restaurar, gere um backup novo.';
