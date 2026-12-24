import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CSP } from '../vite.config.ts';

const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
const headerCsp = /Content-Security-Policy: (.+)/.exec(headers)?.[1] ?? '';
const directives = (s: string) => s.split(';').map((d) => d.trim()).filter(Boolean);

describe('CSP do build x public/_headers', () => {
  it('a meta tag tem as mesmas diretivas do cabeçalho, menos frame-ancestors (a meta não aceita)', () => {
    expect(headerCsp).not.toBe('');
    expect(directives(CSP)).toEqual(directives(headerCsp).filter((d) => !d.startsWith('frame-ancestors')));
  });
  it('só a própria origem na rede e nos scripts', () => {
    expect(directives(CSP)).toContain("connect-src 'self'");
    expect(directives(CSP)).toContain("script-src 'self'");
    expect(CSP).not.toMatch(/https?:|unsafe-/);
  });
});
