/**
 * Cliente da API (mesma origem, JSON, cookie de sessão HttpOnly que o navegador envia sozinho).
 * Todo erro de rede ou de HTTP sai daqui como `ApiError`, com texto em português para a tela; 401 e 403 `troque_a_senha`
 * avisam o App por um ponto só (`setSessionHandlers`). Nenhum dado fica guardado: nem token, nem corpo, nem cache.
 */

export const API_BASE = '/api/v1';
export const TIMEOUT_MS = 15_000;
export const NO_CONNECTION = 'Sem conexão. Nada foi salvo.';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Segundos de espera (cabeçalho Retry-After) em 429 e 503. */
  readonly retryAfter: number | null;
  constructor(status: number, code: string, message: string, retryAfter: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

interface SessionHandlers {
  /** 401 `nao_autenticado`: sessão acabou (inatividade, 12 h, derrubada). */
  unauthorized?: () => void;
  /** 403 `troque_a_senha`: a conta ainda tem senha provisória. */
  mustChangePassword?: () => void;
}
let handlers: SessionHandlers = {};

/** O App registra o que fazer quando a sessão acaba. Devolve quem cancela. */
export function setSessionHandlers(h: SessionHandlers): () => void {
  handlers = h;
  return () => {
    if (handlers === h) handlers = {};
  };
}

export function waitText(seconds: number): string {
  const s = Math.max(1, Math.ceil(seconds));
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

/** Texto curto para o porteiro. Mensagens de domínio (422, 409) vêm do servidor quando há; senão, daqui. */
const MESSAGES: Record<string, string> = {
  credenciais_invalidas: 'Usuário ou senha incorretos.',
  nao_autenticado: 'Sua sessão acabou. Entre de novo.',
  troque_a_senha: 'Crie sua senha para continuar.',
  condominio_suspenso: 'Condomínio indisponível. Fale com o suporte.',
  senha_atual_incorreta: 'Senha atual incorreta.',
  senha_invalida: 'Senha não aceita. Escolha outra.',
  sem_permissao: 'Sem permissão.',
  so_quem_recebeu: 'Só quem recebeu pode desfazer.',
  nao_encontrada: 'Não encontrada.',
  duplicado_pendente: 'Já há uma encomenda aguardando com essa etiqueta.',
  ja_baixada: 'Essa encomenda já foi baixada.',
  fora_do_prazo: 'Passou o prazo para desfazer.',
  operacao_divergente: 'Essa operação já foi feita com outros dados. Atualize a tela.',
  too_large: 'Dados grandes demais.',
  bad_request: 'Dados inválidos.',
  etiqueta_invalida: 'Etiqueta inválida.',
  informe_apto: 'Informe o apartamento.',
  fora_da_lista: 'Esse apartamento não está na lista do condomínio.',
  limite_de_pendentes: 'Limite de encomendas aguardando atingido.',
  informe_o_motivo: 'Informe o motivo.',
  informe_quem_retirou: 'Informe quem retirou.',
  aptos_diferentes: 'As encomendas são de apartamentos diferentes.',
  assinatura_invalida: 'Assinatura inválida.',
  telefone_invalido: 'Telefone inválido. Use DDD + número.',
  lista_invalida: 'Lista de apartamentos inválida.',
  sem_encomenda: 'Nenhuma encomenda para avisar neste apartamento.',
  nao_entregue: 'Só dá para corrigir uma encomenda entregue.',
  periodo_grande: 'Período com registros demais. Escolha um período menor.',
  convite_invalido: 'Convite inválido ou vencido. Peça outro à administração.',
  usuario_indisponivel: 'Esse usuário não está disponível. Escolha outro.',
  convites_demais: 'Esse apartamento já tem convites pendentes. Revogue um antes.',
  apto_cheio: 'Esse apartamento já tem moradores demais. Fale com a administração.',
  convite_encerrado: 'Esse convite já foi usado, revogado ou venceu.',
  origem_invalida: 'Recarregue o app e tente de novo.',
};

export function messageFor(status: number, code: string, serverMessage: string | null, retryAfter: number | null): string {
  if (status === 429) return retryAfter ? `Muitas tentativas. Aguarde ${waitText(retryAfter)}.` : 'Muitas tentativas. Aguarde um pouco.';
  if (status === 503) return retryAfter ? `Servidor ocupado. Tente de novo em ${waitText(retryAfter)}.` : 'Servidor ocupado. Tente de novo.';
  if (status >= 500) return 'Algo deu errado no servidor. Tente de novo.';
  if (status === 422 && serverMessage) return serverMessage;
  return MESSAGES[code] ?? serverMessage ?? 'Algo deu errado. Tente novamente.';
}

export interface RequestOptions {
  body?: unknown;
  /** `ETag` da resposta anterior: o servidor responde 304 se nada mudou. */
  etag?: string | null;
  /** Deixa o pedido terminar mesmo com a página fechando (logout no pagehide). */
  keepalive?: boolean;
}

export interface ApiResult<T> {
  status: number;
  /** `null` em 304 e 204. */
  data: T | null;
  etag: string | null;
}

function retryAfterOf(res: Response): number | null {
  const raw = res.headers.get('Retry-After');
  const n = raw && /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

async function call(method: Method, path: string, opts: RequestOptions): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: RequestInit = { method, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  if (opts.etag) headers['If-None-Match'] = opts.etag;
  if (opts.keepalive) init.keepalive = true;

  const controller = new AbortController();
  init.signal = controller.signal;
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(`${API_BASE}${path}`, init);
  } catch (e) {
    const timedOut = e instanceof DOMException && e.name === 'AbortError';
    throw new ApiError(0, timedOut ? 'timeout' : 'sem_conexao', timedOut ? 'O servidor demorou. Tente de novo.' : NO_CONNECTION);
  } finally {
    clearTimeout(timer);
  }
}

/** Resposta de erro (não 2xx) vira `ApiError`; 401 e 403 `troque_a_senha` avisam o App. */
async function fail(res: Response, staleSession = false): Promise<never> {
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  const body = (payload ?? {}) as { error?: unknown; message?: unknown };
  const code = typeof body.error === 'string' ? body.error : 'erro_servidor';
  const serverMessage = typeof body.message === 'string' ? body.message : null;
  const retryAfter = retryAfterOf(res);
  const err = new ApiError(res.status, code, messageFor(res.status, code, serverMessage, retryAfter), retryAfter);
  // 401 de pedido que saiu com o cookie ANTES de uma troca de token (login ou troca de senha) não é queda da sessão nova.
  if (res.status === 401 && code === 'nao_autenticado' && !staleSession) handlers.unauthorized?.();
  // Idem para 403 troque_a_senha: um pedido que saiu antes da troca de senha não pode voltar a tela para "Crie sua senha".
  if (res.status === 403 && code === 'troque_a_senha' && !staleSession) handlers.mustChangePassword?.();
  throw err;
}

/**
 * Login e troca de senha trocam o token e apagam o antigo. Um pedido em voo (a atividade do toque em "Salvar senha", por exemplo)
 * pode chegar ao servidor depois da troca, com o cookie velho, e levar 401; isso não pode mandar a tela para a entrada.
 */
let rotationsDone = 0;
let rotationsInFlight = 0;
const ROTATING = new Set(['/auth/login', '/auth/password', '/invites/redeem']);

export async function request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<ApiResult<T>> {
  const rotating = method === 'POST' && ROTATING.has(path);
  const startedAt = rotationsDone;
  const rotationOpen = rotationsInFlight; // trocas já em voo quando este pedido saiu (a própria troca não conta)
  if (rotating) rotationsInFlight++;
  let res: Response;
  try {
    res = await call(method, path, opts);
  } finally {
    if (rotating) {
      rotationsInFlight--;
      rotationsDone++;
    }
  }
  const stale = rotating ? false : rotationsDone !== startedAt || rotationsInFlight > 0 || rotationOpen > 0;
  const etag = res.headers.get('ETag');
  if (res.status === 304 || res.status === 204) return { status: res.status, data: null, etag };
  if (!res.ok) return fail(res, stale);
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  return { status: res.status, data: payload as T, etag };
}

/** GET de um arquivo (a assinatura em PNG). Só aceita `image/png`; o corpo nunca é guardado. */
export async function requestBlob(path: string): Promise<Blob> {
  const res = await call('GET', path, {});
  if (!res.ok) return fail(res);
  if (res.headers.get('Content-Type') !== 'image/png') throw new ApiError(res.status, 'erro_servidor', 'Algo deu errado. Tente novamente.');
  return res.blob();
}

/** GET de um arquivo CSV (a planilha). Só aceita `text/csv`; o corpo vai direto para o download e nunca é guardado. */
export async function requestCsv(path: string): Promise<Blob> {
  const res = await call('GET', path, {});
  if (!res.ok) return fail(res);
  if (!(res.headers.get('Content-Type') ?? '').startsWith('text/csv')) throw new ApiError(res.status, 'erro_servidor', 'Algo deu errado. Tente novamente.');
  return res.blob();
}

/** Texto para mostrar de qualquer erro capturado numa tela. */
export function errorText(e: unknown): string {
  return e instanceof ApiError ? e.message : 'Algo deu errado. Tente novamente.';
}
