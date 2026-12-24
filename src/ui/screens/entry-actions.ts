import { changePassword, login, type Me } from '../../api/auth';
import { errorText } from '../../api/client';

export type Attempt = { ok: true; me: Me } | { ok: false; error: string };

async function attempt(run: () => Promise<Me>): Promise<Attempt> {
  try {
    return { ok: true, me: await run() };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

/** Entrada: devolve a pessoa ou o texto do erro (nunca lança). */
export const tryLogin = (username: string, password: string): Promise<Attempt> => attempt(() => login(username, password));

/** "Crie sua senha": devolve a pessoa (já sem a marca de senha provisória) ou o texto do erro. */
export const tryChangePassword = (current: string, next: string): Promise<Attempt> => attempt(() => changePassword(current, next));
