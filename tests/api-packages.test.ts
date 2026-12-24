import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, history, receive, signature, toBase64 } from '../src/api/packages';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let calls: { url: string; init: RequestInit }[] = [];
function fakeFetch(impl: (url: string, init: RequestInit) => Response) {
  calls = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(impl(url, init));
  });
}
afterEach(() => vi.unstubAllGlobals());

describe('toBase64', () => {
  it('codifica como base64 padrão com preenchimento, inclusive acima do bloco de 32 KiB', () => {
    expect(toBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe('iVBORw==');
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(Uint8Array.from(atob(toBase64(big)), (c) => c.charCodeAt(0))).toEqual(big);
  });
});

describe('cliente de encomendas', () => {
  it('receive envia o clientOpId recebido (o retry reenvia o mesmo)', async () => {
    fakeFetch(() => json(201, { package: { id: 'p1' } }));
    const input = { clientOpId: 'op-1', code: 'ABC', carrier: 'outra' as const, block: 'A', unit: '1', recipientName: '' };
    await receive(input);
    await receive(input);
    const bodies = calls.map((c) => JSON.parse(c.init.body as string));
    expect(bodies[0].clientOpId).toBe('op-1');
    expect(bodies[1]).toEqual(bodies[0]);
    expect(calls[0]!.url).toBe('/api/v1/packages');
  });

  it('deliver manda a assinatura em base64 e os ids', async () => {
    fakeFetch(() => json(201, { packages: [] }));
    await deliver({ clientOpId: 'op-2', ids: ['a', 'b'], pickedUpBy: 'Ana', png: new Uint8Array([1, 2, 3]) });
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toEqual({ clientOpId: 'op-2', ids: ['a', 'b'], pickedUpBy: 'Ana', signaturePng: 'AQID' });
    expect(calls[0]!.url).toBe('/api/v1/deliveries');
  });

  it('history monta só os filtros preenchidos e devolve o cursor', async () => {
    fakeFetch(() => json(200, { items: [], nextCursor: 'c1' }));
    const r = await history({ q: 'abc', status: 'entregue', block: '', from: '2026-12-01T03:00:00.000Z', cursor: 'x_y' });
    expect(r.nextCursor).toBe('c1');
    const u = new URL(calls[0]!.url, 'http://x');
    expect(Object.fromEntries(u.searchParams)).toEqual({ q: 'abc', status: 'entregue', from: '2026-12-01T03:00:00.000Z', cursor: 'x_y' });
  });

  it('signature devolve o Blob do PNG e recusa outro tipo', async () => {
    fakeFetch(() => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    expect((await signature('p1')).size).toBe(4);
    fakeFetch(() => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await expect(signature('p1')).rejects.toMatchObject({ name: 'ApiError' });
  });

  it('signature 403 vira ApiError "Sem permissão."', async () => {
    fakeFetch(() => json(403, { error: 'sem_permissao' }));
    await expect(signature('p1')).rejects.toMatchObject({ status: 403, message: 'Sem permissão.' });
  });
});
