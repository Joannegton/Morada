import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { allowLocalOrigin, applyOriginToHeaders, buildCsp, parseSyncOrigin, SyncOriginError, SYNC_ORIGIN_MAX_CHARS } from '../scripts/sync-origin';

/** CSP e _headers de antes do sync, literais: sem a variável o resultado tem de ser idêntico byte a byte. */
const CSP_BEFORE =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'";

const headersFile = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');

describe('VITE_SYNC_ORIGIN', () => {
  it('sem a variável (ou vazia): sem origem, CSP e _headers idênticos aos atuais', () => {
    for (const raw of [undefined, '']) {
      const origin = parseSyncOrigin(raw);
      expect(origin).toBeNull();
      expect(buildCsp(origin)).toBe(CSP_BEFORE);
      expect(applyOriginToHeaders(headersFile, origin)).toBe(headersFile);
    }
    expect(headersFile).toContain(`${CSP_BEFORE}; frame-ancestors 'none'`);
  });

  it('com a variável: connect-src \'self\' <origem> na CSP e no _headers, nada mais muda', () => {
    const origin = parseSyncOrigin('https://API.Exemplo.com.br')!;
    expect(origin).toBe('https://api.exemplo.com.br');
    expect(buildCsp(origin)).toBe(CSP_BEFORE.replace("connect-src 'self'", `connect-src 'self' ${origin}`));
    const h = applyOriginToHeaders(headersFile, origin);
    expect(h).toBe(headersFile.replace("connect-src 'self';", `connect-src 'self' ${origin};`));
    expect(h.split('\n').length).toBe(headersFile.split('\n').length);
  });

  it('normaliza: barra final, porta 443 e porta explícita', () => {
    expect(parseSyncOrigin('https://api.exemplo.com/')).toBe('https://api.exemplo.com');
    expect(parseSyncOrigin('https://api.exemplo.com:443')).toBe('https://api.exemplo.com');
    expect(parseSyncOrigin('https://api.exemplo.com:8443')).toBe('https://api.exemplo.com:8443');
  });

  const invalid: [string, string][] = [
    ['http', 'http://api.exemplo.com'],
    ['sem protocolo', 'api.exemplo.com'],
    ['ftp', 'ftp://api.exemplo.com'],
    ['caminho', 'https://api.exemplo.com/v1'],
    ['query', 'https://api.exemplo.com?a=1'],
    ['query com barra', 'https://api.exemplo.com/?a=1'],
    ['fragmento', 'https://api.exemplo.com#x'],
    ['credenciais', 'https://user:pass@api.exemplo.com'],
    ['usuário', 'https://user@api.exemplo.com'],
    ['curinga', 'https://*.exemplo.com'],
    ['espaço', 'https://api.exemplo.com '],
    ['ponto e vírgula', 'https://api.exemplo.com;'],
    ['vírgula', 'https://a.com,https://b.com'],
    ['aspas', "https://api.exemplo.com'"],
    ['barra invertida', 'https://api.exemplo.com\\x'],
    ['não ASCII', 'https://apí.exemplo.com'],
    ['porta zero', 'https://api.exemplo.com:0'],
    ['porta alta', 'https://api.exemplo.com:65536'],
    ['porta texto', 'https://api.exemplo.com:abc'],
    ['injeção de diretiva', "https://a.com; script-src 'unsafe-inline'"],
    ['localhost', 'https://localhost'],
    ['IP privado', 'https://192.168.0.10'],
    ['IP loopback', 'https://127.0.0.1:8443'],
    ['IPv6 local', 'https://[::1]'],
    ['ponto final', 'https://api.exemplo.com.'],
    ['ponto final com porta', 'https://api.exemplo.com.:8443'],
    ['host com sublinhado', 'https://api_x.exemplo.com'],
    ['IPv6 ::/96', 'https://[::1.2.3.4]'],
    ['IPv6 ::', 'https://[::]'],
    ['IPv6 fec0::/10', 'https://[fec0::1]'],
    ['IPv6 feff', 'https://[feff::1]'],
    ['IPv6 64:ff9b::/96', 'https://[64:ff9b::7f00:1]'],
    ['IPv6 fe80::/10', 'https://[fe80::1]'],
    ['IPv6 ULA', 'https://[fd12:3456::1]'],
    ['IPv6 mapeado', 'https://[::ffff:192.168.0.1]'],
  ];
  it.each(invalid)('rejeita (%s)', (_nome, raw) => {
    expect(() => parseSyncOrigin(raw)).toThrow(SyncOriginError);
  });

  it('limite de 200 caracteres: 200 passa, 201 falha', () => {
    // rótulos de 60 caracteres (limite de DNS é 63) até fechar o tamanho exato
    const make = (total: number) => {
      const labels: string[] = [];
      let left = total - 'https://'.length - '.com'.length;
      while (left > 0) {
        const n = Math.min(60, left > 61 ? 60 : left);
        labels.push('a'.repeat(n));
        left -= n + 1;
      }
      return `https://${labels.join('.')}.com`;
    };
    const at200 = make(200);
    expect(at200.length).toBe(SYNC_ORIGIN_MAX_CHARS);
    expect(parseSyncOrigin(at200)).toBe(at200);
    const at201 = make(201);
    expect(at201.length).toBe(201);
    expect(() => parseSyncOrigin(at201)).toThrow(/200 caracteres/);
    expect(() => parseSyncOrigin(`https://${'a'.repeat(300)}.com`)).toThrow(/200 caracteres/);
  });

  it('local só com allowLocal (dev e e2e)', () => {
    expect(parseSyncOrigin('https://localhost:8443', { allowLocal: true })).toBe('https://localhost:8443');
    expect(parseSyncOrigin('https://192.168.0.10', { allowLocal: true })).toBe('https://192.168.0.10');
  });

  it('IPv6 público passa; 64:ff9b:1::/48 (fora do /96) também', () => {
    expect(parseSyncOrigin('https://[2001:db8::1]')).toBe('https://[2001:db8::1]');
    expect(parseSyncOrigin('https://[64:ff9b:1::1]')).toBe('https://[64:ff9b:1::1]');
  });

  it('VITE_SYNC_ALLOW_LOCAL só vale fora de production', () => {
    expect(allowLocalOrigin('production', '1')).toBe(false);
    expect(allowLocalOrigin('development', '1')).toBe(true);
    expect(allowLocalOrigin('e2e', '1')).toBe(true);
    expect(allowLocalOrigin('e2e', undefined)).toBe(false);
    expect(allowLocalOrigin('development', 'true')).toBe(false);
    // com production, a origem local continua sendo recusada
    expect(() => parseSyncOrigin('https://localhost:8443', { allowLocal: allowLocalOrigin('production', '1') })).toThrow(SyncOriginError);
  });

  it('applyOriginToHeaders falha se o _headers perdeu o connect-src', () => {
    expect(() => applyOriginToHeaders('/*\n  X: y\n', 'https://a.com')).toThrow();
  });
});
