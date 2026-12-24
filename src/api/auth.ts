import type { Role } from '../../shared/domain/permissions.ts';
import { request } from './client';

export interface Me {
  user: { id: string; username: string; name: string; role: Role; block: string | null; unit: string | null };
  condo: { id: string; name: string | null };
  mustChangePassword: boolean;
  autoLockMinutes: number;
}

export const ROLE_LABEL: Record<Role, string> = {
  sindico: 'Síndico',
  subsindico: 'Subsíndico',
  porteiro: 'Porteiro',
  morador: 'Morador',
};

async function body<T>(p: Promise<{ data: T | null }>): Promise<T> {
  const r = await p;
  return r.data as T;
}

export const login = (username: string, password: string): Promise<Me> => body(request<Me>('POST', '/auth/login', { body: { username, password } }));
export const me = (): Promise<Me> => body(request<Me>('GET', '/auth/me'));
export const changePassword = (current: string, next: string): Promise<Me> => body(request<Me>('POST', '/auth/password', { body: { current, next } }));

/**
 * Encerra a sessão no servidor (que também manda Clear-Site-Data). Nunca lança; devolve se o servidor confirmou.
 * `keepalive` deixa o pedido terminar com a página fechando.
 */
export async function logout(keepalive = false): Promise<boolean> {
  try {
    await request('POST', '/auth/logout', keepalive ? { keepalive: true } : {});
    return true;
  } catch {
    return false;
  }
}

/** Avisa o servidor que houve interação (renova a inatividade). Falha silenciosa: o 401 seguinte leva à entrada. */
export async function activity(): Promise<void> {
  try {
    await request('POST', '/auth/activity');
  } catch {
    // ignorado
  }
}

/** Tela oculta (S21): o servidor marca o início; passados 60 s sem interação, derruba a sessão. Keepalive, falha silenciosa. */
export async function hidden(): Promise<void> {
  try {
    await request('POST', '/auth/hidden', { keepalive: true });
  } catch {
    // o timer local e o prazo do servidor cobrem
  }
}
