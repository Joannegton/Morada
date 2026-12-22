import type http from 'node:http';
import net from 'node:net';

export type TrustProxy = 'none' | 'caddy' | 'cloudflare';

interface Bucket {
  count: number;
  resetAt: number;
}

/** Mapa de janelas fixas com teto de chaves. Cheio: chave nova é recusada; chave viva nunca é removida. */
class BucketMap {
  private buckets = new Map<string, Bucket>();
  private maxKeys: number;
  constructor(maxKeys: number) {
    this.maxKeys = maxKeys;
  }

  hit(now: number, key: string, max: number, windowMs: number): number {
    const b = this.buckets.get(key);
    if (b && b.resetAt > now) {
      b.count += 1;
      return b.count > max ? Math.max(1, Math.ceil((b.resetAt - now) / 1000)) : 0;
    }
    if (!b && this.buckets.size >= this.maxKeys) {
      for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
      if (this.buckets.size >= this.maxKeys) {
        // Cheio de janelas vivas: recusa a nova (pior caso, um atacante com muitos IPs bloqueia chaves novas
        // por no máximo uma janela, mas não expulsa o saldo de quem já está contado).
        let soonest = Infinity;
        for (const v of this.buckets.values()) soonest = Math.min(soonest, v.resetAt);
        return Math.max(1, Math.ceil((soonest - now) / 1000));
      }
    }
    this.buckets.set(key, { count: 1, resetAt: now + windowMs });
    return 0;
  }
}

/**
 * Janela fixa em memória, por chave. Sem limite global: cada IP/aparelho só gasta o próprio saldo.
 * Mapas separados: `hit` (janelas curtas: IP e aparelho) e um mapa por finalidade nas janelas de 1 h
 * (`LongPurpose`). Encher o mapa de uma finalidade (um atacante com muitos IPs) não bloqueia as outras,
 * em especial a recuperação.
 */
export type LongPurpose = 'condos' | 'pairing' | 'recovery-open' | 'recovery-claim' | 'recovery-revoke' | 'reenroll';

export class RateLimiter {
  private short: BucketMap;
  private long = new Map<LongPurpose, BucketMap>();
  private maxLongKeys: number;
  private now: () => number;

  constructor(now: () => number = Date.now, maxKeys = 50_000, maxLongKeys = 20_000) {
    this.now = now;
    this.short = new BucketMap(maxKeys);
    this.maxLongKeys = maxLongKeys;
  }

  /** Conta uma requisição. Devolve 0 se passou, ou os segundos até a janela abrir. */
  hit(key: string, max: number, windowMs: number): number {
    return this.short.hit(this.now(), key, max, windowMs);
  }

  hitLong(purpose: LongPurpose, key: string, max: number, windowMs: number): number {
    let map = this.long.get(purpose);
    if (!map) this.long.set(purpose, (map = new BucketMap(this.maxLongKeys)));
    return map.hit(this.now(), key, max, windowMs);
  }
}

function expandV6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1]!.split('.').map(Number);
    s = s.slice(0, -v4[1]!.length) + ((p[0]! << 8) | p[1]!).toString(16) + ':' + ((p[2]! << 8) | p[3]!).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

const v4Key = (ip: string, aggregate: boolean): string => (aggregate ? `${ip.split('.').slice(0, 3).join('.')}.0/24` : ip);

/**
 * IPv4 inteiro; IPv6 agregado no prefixo /64 (um atacante com um /64 não ganha endereços novos).
 * `aggregate4`: nos limites de 1 h, IPv4 agregado em /24 (e o IPv6 em /48, por `v6Groups = 3`).
 */
export function ipKey(ip: string, v6Groups = 4, aggregate4 = false): string {
  if (net.isIPv4(ip)) return v4Key(ip, aggregate4);
  const g = net.isIPv6(ip) ? expandV6(ip) : null;
  if (!g) return 'invalid';
  // ::ffff:a.b.c.d é um IPv4 que chegou por socket dual-stack.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return v4Key(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`, aggregate4);
  }
  return `v6/${v6Groups * 16}:${g.slice(0, v6Groups).map((x) => x.toString(16)).join(':')}`;
}

/** Lista de CIDRs (IPv4 e IPv6) dos proxies confiáveis. Lança com entrada inválida. */
export function parseCidrs(list: readonly string[]): net.BlockList {
  const bl = new net.BlockList();
  for (const raw of list) {
    const m = /^([0-9a-fA-F:.]+)(?:\/(\d{1,3}))?$/.exec(raw.trim());
    const addr = m?.[1];
    const family = addr ? (net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null) : null;
    if (!m || !addr || !family) throw new Error(`CIDR inválido: ${raw}`);
    const max = family === 'ipv4' ? 32 : 128;
    const prefix = m[2] === undefined ? max : Number(m[2]);
    if (prefix > max) throw new Error(`CIDR inválido: ${raw}`);
    bl.addSubnet(addr, prefix, family);
  }
  return bl;
}

function inList(bl: net.BlockList, ip: string): boolean {
  const g = net.isIPv6(ip) ? expandV6(ip) : null;
  if (g && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return bl.check(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`, 'ipv4');
  }
  return net.isIPv4(ip) ? bl.check(ip, 'ipv4') : net.isIPv6(ip) ? bl.check(ip.split('%')[0]!, 'ipv6') : false;
}

/**
 * Chave de IP do cliente. Cabeçalhos de proxy só valem com TRUST_PROXY configurado E com o socket dentro de
 * TRUST_PROXY_FROM: `caddy` lê o último item do X-Forwarded-For, `cloudflare` lê CF-Connecting-IP.
 * Valor ausente, inválido ou socket fora da lista cai no IP do socket.
 * `long`: limites de 1 h, com IPv4 em /24 e IPv6 em /48 (curtos: IPv4 inteiro e IPv6 em /64).
 */
export function clientKey(req: http.IncomingMessage, trust: TrustProxy, from: net.BlockList | null = null, long = false): string {
  const socketIp = req.socket.remoteAddress ?? '';
  let candidate: string | undefined;
  if (trust !== 'none' && from && inList(from, socketIp)) {
    if (trust === 'cloudflare') {
      const v = req.headers['cf-connecting-ip'];
      candidate = typeof v === 'string' ? v.trim() : undefined;
    } else {
      const v = req.headers['x-forwarded-for'];
      const raw = Array.isArray(v) ? v.join(',') : v;
      candidate = raw?.split(',').at(-1)?.trim();
    }
  }
  const groups = long ? 3 : 4;
  if (candidate && net.isIP(candidate)) return ipKey(candidate, groups, long);
  return ipKey(socketIp, groups, long);
}
