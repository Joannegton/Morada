import { SyncAbortedError, SyncApiError, SyncAuthError, SyncRateLimitedError, SyncTransientError, UserError } from '../errors';

export const OFFLINE_TEXT = 'Sem conexão com o servidor. Tente de novo.';

export interface FailureTexts {
  /** 404 da rota (QR usado, pareamento vencido...). */
  notFound?: string;
  rateLimited?: string;
  auth?: string;
}

/**
 * Único ponto que transforma erro do transporte em mensagem para o porteiro, nos fluxos de pareamento.
 * `SyncAbortedError` (bloqueio) passa como está: a tela já está saindo.
 */
export function transportFailure(e: unknown, t: FailureTexts = {}): never {
  if (e instanceof SyncAbortedError) throw e;
  if (e instanceof SyncRateLimitedError) throw new UserError(t.rateLimited ?? 'Muitas tentativas. Aguarde um pouco e tente de novo.');
  if (e instanceof SyncTransientError) throw new UserError(OFFLINE_TEXT);
  if (e instanceof SyncAuthError) throw new UserError(t.auth ?? 'O servidor não reconheceu este aparelho.');
  if (e instanceof SyncApiError) throw new UserError(e.status === 404 && t.notFound ? t.notFound : 'O servidor recusou o pedido.');
  throw e;
}
