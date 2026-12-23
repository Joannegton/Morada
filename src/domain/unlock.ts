/**
 * Tela de desbloqueio (ID-057e): quando pedir o número da fechadura, validar a entrada e escolher a mensagem.
 * Puro: sem DOM nem IndexedDB. O número vai de 0 a 99 (mesmo espaço do número da equipe).
 */

export const UNLOCK_NUMBER_MIN = 0;
export const UNLOCK_NUMBER_MAX = 99;
export const UNLOCK_NUMBER_DIGITS = 2;

export interface UnlockForm {
  /** O campo "Número" só aparece se o cofre tem mais de uma fechadura (ou a única não é a 0). */
  showNumber: boolean;
}

/** `lockNumbers`: números das fechaduras do cabeçalho; vazio/desconhecido (cofre v1/v2) = só PIN. */
export function unlockForm(lockNumbers: readonly number[]): UnlockForm {
  if (lockNumbers.length === 0) return { showNumber: false };
  if (lockNumbers.length > 1) return { showNumber: true };
  return { showNumber: lockNumbers[0] !== 0 };
}

/** Texto digitado (só dígitos, até 2) para o número da fechadura; null se vazio ou fora de 0 a 99. */
export function parseLockNumber(text: string): number | null {
  if (!/^\d{1,2}$/.test(text)) return null;
  const n = Number(text);
  return n >= UNLOCK_NUMBER_MIN && n <= UNLOCK_NUMBER_MAX ? n : null;
}

/** O que mandar para `attemptPin`: sem campo, a fechadura 0. Null = entrada inválida (botão travado). */
export function lockToTry(form: UnlockForm, numberText: string): number | null {
  return form.showNumber ? parseLockNumber(numberText) : 0;
}

/** Falhas seguidas a partir das quais o app pede espera (o contador aparece no botão). */
export const PIN_WAIT_FAILURES = 5;

/** Nunca diz qual dos dois errou (número ou PIN). O contador de espera fica só no botão. */
export function unlockErrorText(form: UnlockForm): string {
  return form.showNumber ? 'Número ou PIN incorreto.' : 'PIN incorreto.';
}

/** Depois do desbloqueio: fechadura pessoal (staff conhecido) pula "Quem está no turno?". */
export function phaseAfterUnlock(staffId: string | undefined): 'operator' | 'ready' {
  return staffId === undefined ? 'operator' : 'ready';
}

/** "Trocar de turno": fechadura pessoal não escolhe outro nome, só bloqueia. */
export function changeOperatorAction(staffId: string | undefined): 'lock' | 'pick' {
  return staffId === undefined ? 'pick' : 'lock';
}
