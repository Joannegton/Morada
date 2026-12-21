/**
 * Origem da API de sincronização (VITE_SYNC_ORIGIN): validação, CSP e cabeçalhos. Puro, sem acesso a arquivos:
 * o vite.config.ts usa no build e os testes conferem sem rodar o Vite. Regras em docs/arquitetura-sync.md, 6.5.
 */

export const SYNC_ORIGIN_MAX_CHARS = 200;

const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
];

/** Nome (em punycode) ou IPv6 entre colchetes. */
const HOST_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9-]+(\.[a-z0-9-]+)*)$/;

const CONNECT_SELF = "connect-src 'self'";

export class SyncOriginError extends Error {
  constructor(reason: string) {
    super(`VITE_SYNC_ORIGIN inválida: ${reason}`);
    this.name = 'SyncOriginError';
  }
}

/** Expande um IPv6 canônico do URL (já em hex, comprimido) para 8 grupos; null se não for IPv6 válido. */
function expandIpv6(h: string): number[] | null {
  const parts = h.split('::');
  if (parts.length > 2) return null;
  const toGroups = (t: string): number[] | null => {
    if (t === '') return [];
    const g = t.split(':').map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
    return g.some(Number.isNaN) ? null : g;
  };
  const head = toGroups(parts[0] ?? '');
  const tail = parts.length === 2 ? toGroups(parts[1] ?? '') : [];
  if (!head || !tail) return null;
  if (parts.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function isLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) {
    const g = expandIpv6(h);
    if (!g) return true; // não reconhecido: trata como local (recusa)
    const first6Zero = g.slice(0, 6).every((x) => x === 0);
    return (
      first6Zero || // ::/96 (inclui :: e ::1)
      (g[0]! & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (g[0]! & 0xffc0) === 0xfec0 || // fec0::/10 site-local
      (g[0]! & 0xfe00) === 0xfc00 || // fc00::/7 ULA
      (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) || // ::ffff:0:0/96 mapeado
      (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) // 64:ff9b::/96 NAT64
    );
  }
  return !h.includes('.'); // nome de uma só parte (intranet)
}

/**
 * Valida e normaliza a origem. Sem valor (undefined ou vazio) devolve null (sincronização desligada no build).
 * Valor inválido lança SyncOriginError.
 */
export function parseSyncOrigin(raw: string | undefined, opts: { allowLocal?: boolean } = {}): string | null {
  if (raw === undefined || raw === '') return null;
  if (raw.length > SYNC_ORIGIN_MAX_CHARS) throw new SyncOriginError(`mais de ${SYNC_ORIGIN_MAX_CHARS} caracteres`);
  if (!/^[\x21-\x7e]+$/.test(raw)) throw new SyncOriginError('espaço ou caractere fora de ASCII imprimível');
  if (/[;,'"`*\\%]/.test(raw)) throw new SyncOriginError('caractere não permitido');
  if (!/^https:\/\//i.test(raw)) throw new SyncOriginError('use https://');
  if (/[?#@]/.test(raw)) throw new SyncOriginError('sem query, fragmento ou credenciais');
  const rest = raw.slice('https://'.length);
  if (rest.includes('/') && rest.indexOf('/') !== rest.length - 1) throw new SyncOriginError('sem caminho');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SyncOriginError('não é uma URL');
  }
  if (url.protocol !== 'https:') throw new SyncOriginError('use https://');
  if (url.username || url.password) throw new SyncOriginError('sem credenciais');
  if (url.pathname !== '/' || url.search || url.hash) throw new SyncOriginError('sem caminho, query ou fragmento');
  if (!url.hostname) throw new SyncOriginError('sem host');
  if (url.hostname.endsWith('.')) throw new SyncOriginError('host com ponto final');
  if (!HOST_RE.test(url.hostname)) throw new SyncOriginError('host inválido');
  if (url.port !== '') {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SyncOriginError('porta inválida');
  }
  if (!opts.allowLocal && isLocalHost(url.hostname)) {
    throw new SyncOriginError('localhost e endereços privados só com VITE_SYNC_ALLOW_LOCAL=1, fora do modo production');
  }
  const origin = url.origin.toLowerCase();
  if (origin.length > SYNC_ORIGIN_MAX_CHARS) throw new SyncOriginError(`mais de ${SYNC_ORIGIN_MAX_CHARS} caracteres`);
  return origin;
}

/** CSP da página (meta tag). Sem origem, idêntica à de antes do sync. */
export function buildCsp(origin: string | null): string {
  return CSP_DIRECTIVES.map((d) => (d === CONNECT_SELF && origin ? `${CONNECT_SELF} ${origin}` : d)).join('; ');
}

/** Aplica a origem ao texto de public/_headers. Sem origem, devolve o texto intacto (byte a byte). */
export function applyOriginToHeaders(headers: string, origin: string | null): string {
  if (!origin) return headers;
  const needle = `${CONNECT_SELF};`;
  if (headers.split(needle).length !== 2) throw new Error("public/_headers deve ter exatamente um connect-src 'self'");
  return headers.replace(needle, `${CONNECT_SELF} ${origin};`);
}

/** `VITE_SYNC_ALLOW_LOCAL=1` só vale fora do modo production: um build de produção nunca aceita origem local. */
export function allowLocalOrigin(mode: string, flag: string | undefined): boolean {
  return mode !== 'production' && flag === '1';
}
