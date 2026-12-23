import { passwordLength } from './password';

/**
 * Com sincronização o servidor guarda blobs cifrados por uma chave que nasce do PIN: um PIN curto cairia por força
 * bruta se o banco do servidor vazasse. Vale para ligar a sincronização e para trocar o PIN depois de ligada.
 */
export const SYNC_MIN_PIN_LENGTH = 8;

export const SYNC_PIN_MESSAGE = 'Para sincronizar, use uma senha de 8 ou mais caracteres.';

/** Mensagem se a senha é curta demais para sincronizar; null se serve. */
export const syncPinProblem = (pin: string): string | null => (passwordLength(pin) < SYNC_MIN_PIN_LENGTH ? SYNC_PIN_MESSAGE : null);
