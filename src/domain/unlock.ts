/**
 * Tela de desbloqueio (ID-057e, ID-058u): quando pedir o usuário, validar a entrada e escolher a mensagem.
 * Puro: sem DOM nem IndexedDB. O número da fechadura é interno: a tela pede usuário e senha.
 */
import { normalizeUsername, parseUsername } from './staff';

/** Usuário reservado que abre a fechadura 0 (portaria compartilhada). Fora do índice de entrada. */
export const PORTARIA_USERNAME = 'portaria';

export interface UnlockForm {
  /** O campo "Usuário" só aparece se o cofre tem fechaduras pessoais (mais de uma, ou uma que não é a 0). */
  showUsername: boolean;
}

/** `lockNumbers`: números das fechaduras do cabeçalho; vazio/desconhecido (cofre v1/v2) = só senha. */
export function unlockForm(lockNumbers: readonly number[]): UnlockForm {
  if (lockNumbers.length === 0) return { showUsername: false };
  if (lockNumbers.length > 1) return { showUsername: true };
  return { showUsername: lockNumbers[0] !== 0 };
}

/**
 * Usuário digitado na entrada, na forma normalizada (a mesma da criação, `parseUsername`). Aceita o reservado `portaria`,
 * só no login. Null = não é um usuário possível: quem chama trata como usuário desconhecido (conta tentativa), nunca
 * mostra o motivo.
 */
export function parseLoginUsername(text: string): string | null {
  const u = normalizeUsername(text.trim());
  if (u === PORTARIA_USERNAME) return u;
  try {
    return parseUsername(u);
  } catch {
    return null;
  }
}

/** Falhas seguidas a partir das quais o app pede espera (o contador aparece no botão). */
export const PIN_WAIT_FAILURES = 5;

/** Nunca diz qual dos dois errou (usuário ou senha). O contador de espera fica só no botão. */
export function unlockErrorText(form: UnlockForm): string {
  return form.showUsername ? 'Usuário ou senha incorretos.' : 'Senha incorreta.';
}

/** Depois do desbloqueio: fechadura pessoal (staff conhecido) pula "Quem está no turno?". */
export function phaseAfterUnlock(staffId: string | undefined): 'operator' | 'ready' {
  return staffId === undefined ? 'operator' : 'ready';
}

/** "Trocar de turno": fechadura pessoal não escolhe outro nome, só bloqueia. */
export function changeOperatorAction(staffId: string | undefined): 'lock' | 'pick' {
  return staffId === undefined ? 'pick' : 'lock';
}
