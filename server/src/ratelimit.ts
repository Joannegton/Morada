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

/** Janela fixa em memória, por chave. Sem limite global: cada IP (ou conta) só gasta o próprio saldo. */
export class RateLimiter {
  private buckets: BucketMap;
  private now: () => number;

  constructor(now: () => number = Date.now, maxKeys = 50_000) {
    this.now = now;
    this.buckets = new BucketMap(maxKeys);
  }

  /** Conta uma requisição. Devolve 0 se passou, ou os segundos até a janela abrir. */
  hit(key: string, max: number, windowMs: number): number {
    return this.buckets.hit(this.now(), key, max, windowMs);
  }
}

function expandV6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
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
 * Chave de um IP. Sem `aggregate`: IPv4 inteiro e IPv6 em /64 (limite por IP). Com `aggregate`: prefixo do bloqueio de
 * login (S5), IPv4 em /24 e IPv6 em /64. Entrada inválida vira 'invalid' (nunca vazio).
 */
export function ipKey(ip: string, aggregate = false): string {
  if (net.isIPv4(ip)) return v4Key(ip, aggregate);
  const g = net.isIPv6(ip) ? expandV6(ip) : null;
  if (!g) return 'invalid';
  // ::ffff:a.b.c.d é um IPv4 que chegou por socket dual-stack.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return v4Key(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`, aggregate);
  }
  return `v6/64:${g.slice(0, 4).map((x) => x.toString(16)).join(':')}`;
}

/** Lista de CIDRs (IPv4 e IPv6) dos proxies confiáveis. Lança com entrada inválida. */
export function parseCidrs(list: readonly string[]): net.BlockList {
  const bl = new net.BlockList();
  for (const raw of list) {
    const m = raw.trim().match(/^([0-9a-fA-F:.]+)(?:\/(\d{1,3}))?$/);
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
 * IP do cliente (texto). Cabeçalhos de proxy só valem com TRUST_PROXY configurado E com o socket dentro de
 * TRUST_PROXY_FROM: `caddy` lê o último item do X-Forwarded-For (o Caddy sobrescreve o cabeçalho, S4), `cloudflare` lê
 * CF-Connecting-IP. Valor ausente, inválido ou socket fora da lista cai no IP do socket.
 */
export function clientIp(req: http.IncomingMessage, trust: TrustProxy, from: net.BlockList | null = null): string {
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
  return candidate && net.isIP(candidate) ? candidate : socketIp;
}

/** O socket é de um proxy confiável (TRUST_PROXY e dentro de TRUST_PROXY_FROM). */
export function isTrustedPeer(req: http.IncomingMessage, trust: TrustProxy, from: net.BlockList | null): boolean {
  return trust !== 'none' && from !== null && inList(from, req.socket.remoteAddress ?? '');
}
