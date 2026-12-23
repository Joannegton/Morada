/** Erro com status HTTP próprio. O código vai na resposta; nada interno. */
export class HttpError extends Error {
  readonly status: number;
  /** Único dado do erro que vai para o log (S9). */
  readonly code: string;
  /** Campos extras do corpo de erro (ex.: `message`) e cabeçalhos (ex.: `Retry-After`). */
  readonly extra: Record<string, unknown>;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

/** 429 com Retry-After (segundos). */
export function tooMany(code: string, retryAfterSec: number): HttpError {
  return new HttpError(429, code, {}, { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSec))) });
}
