import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp, readBody, send, type Logger, type RouteDef } from '../src/app.ts';
import type { Central } from '../src/db-central.ts';

const lines: string[] = [];
const logger: Logger = { info: (l) => lines.push(l), error: (l) => lines.push(l) };

let broken = false;
let queries = 0;
// Sem banco de verdade: o /healthz só faz SELECT 1 (Central.ping). Determinístico, sem PGlite.
const flaky = {
  ping: () => {
    queries++;
    return broken ? Promise.reject(new Error('postgres://u:senha@host caiu')) : Promise.resolve();
  },
} as unknown as Central;

const APP = 'https://portaria.teste';
const extraRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/_boom',
    action: 'publica',
    auth: 'none',
    handler: async () => {
      throw new Error('segredo postgres://u:senha@host');
    },
  },
  {
    method: 'GET',
    path: '/_dberr',
    action: 'publica',
    auth: 'none',
    handler: async () => {
      // Como o driver: o código é o SQLSTATE e a mensagem leva o valor que violou a restrição.
      throw Object.assign(new Error('duplicate key value violates unique constraint (username)=(maria.silva)'), { code: '23505' });
    },
  },
  {
    method: 'POST',
    path: '/_eco',
    action: 'publica',
    auth: 'none',
    acceptsBody: true,
    handler: async ({ req, res }) => {
      const body = await readBody(req, 100);
      send(res, 200, { bytes: body.length });
    },
  },
];

const server = createApp({ central: flaky, routes: extraRoutes, appOrigin: APP, logger, healthTimeoutMs: 500, healthCacheMs: 0 });
let base = '';
let port = 0;

before(async () => {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

/** Requisição crua, para controlar cabeçalhos que o fetch não deixa. */
function raw(request: string): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(request));
    let out = '';
    s.on('data', (d) => (out += d.toString()));
    s.on('close', () => resolve(out));
    s.on('error', () => resolve(out));
    setTimeout(() => s.destroy(), 1500);
  });
}

test('healthz: 200 {"ok":true} com o banco de pé', async () => {
  const r = await fetch(`${base}/healthz`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test('healthz: HEAD responde 200 sem corpo', async () => {
  const r = await fetch(`${base}/healthz`, { method: 'HEAD' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '');
});

test('healthz: 503 sem detalhes quando o banco cai', async () => {
  broken = true;
  try {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 503);
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { error: 'unavailable' });
    assert.ok(!text.includes('senha'));
  } finally {
    broken = false;
  }
});

test('healthz: 503 quando o banco trava além do timeout', async () => {
  const slow = createApp({ central: { ping: () => new Promise(() => {}) } as unknown as Central, routes: [], appOrigin: APP, logger, healthTimeoutMs: 50, healthCacheMs: 0 });
  await new Promise<void>((ok) => slow.listen(0, '127.0.0.1', ok));
  try {
    const r = await fetch(`http://127.0.0.1:${(slow.address() as AddressInfo).port}/healthz`);
    assert.equal(r.status, 503);
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});

test('healthz: resultado em cache por 1 s (sondagem não vira carga no banco)', async () => {
  const cached = createApp({ central: flaky, routes: [], appOrigin: APP, logger, healthCacheMs: 60_000 });
  await new Promise<void>((ok) => cached.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(cached.address() as AddressInfo).port}/healthz`;
  try {
    queries = 0;
    await Promise.all([fetch(url), fetch(url), fetch(url)]);
    await fetch(url);
    assert.equal(queries, 1);
  } finally {
    cached.closeAllConnections();
    cached.close();
  }
});

test('rota desconhecida: 404 JSON; método errado: 405 com Allow', async () => {
  for (const path of ['/', '/v1/qualquer', '/api/v1/qualquer', '/healthz/x']) {
    const r = await fetch(`${base}${path}`);
    assert.equal(r.status, 404, path);
    assert.match(r.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await r.json(), { error: 'not_found' });
  }
  const r = await fetch(`${base}/healthz`, { method: 'POST' });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get('allow'), 'GET, HEAD');
  assert.deepEqual(await r.json(), { error: 'method_not_allowed' });
});

test('cabeçalhos de segurança em toda resposta; Vary: Cookie e no-store em /api (S21)', async () => {
  for (const path of ['/healthz', '/nada', '/api/v1/nada']) {
    const r = await fetch(`${base}${path}`);
    assert.equal(r.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('vary'), path.startsWith('/api/') ? 'Cookie' : null, path);
  }
});

test('erro interno: 500 genérico, sem stack nem mensagem, e o log só leva o código (S9)', async () => {
  lines.length = 0;
  const r = await fetch(`${base}/_boom`);
  assert.equal(r.status, 500);
  const text = await r.text();
  assert.deepEqual(JSON.parse(text), { error: 'internal' });
  assert.ok(!text.includes('segredo') && !text.includes('at '));
  const db = await fetch(`${base}/_dberr`);
  assert.equal(db.status, 500);
  await new Promise((ok) => setTimeout(ok, 50));
  assert.deepEqual(lines.filter((l) => l.startsWith('erro')), ['erro interno: sem_codigo', 'erro interno: 23505']);
  const all = lines.join('\n');
  assert.ok(!all.includes('segredo') && !all.includes('senha') && !all.includes('maria.silva') && !all.includes('Error'));
});

test('corpo em rota que não espera: 400', async () => {
  const res = await raw('GET /healthz HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc');
  assert.match(res, /^HTTP\/1\.1 400/);
  const chunked = await raw('GET /healthz HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n');
  assert.match(chunked, /^HTTP\/1\.1 400/);
});

test('leitura de corpo: 200 dentro do teto, 411 sem tamanho, 413 acima do teto', async () => {
  const ok = await fetch(`${base}/_eco`, { method: 'POST', body: 'x'.repeat(100), headers: { Origin: APP, 'Content-Type': 'application/json' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { bytes: 100 });

  const semTamanho = await raw('POST /_eco HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n');
  assert.match(semTamanho, /^HTTP\/1\.1 411/);

  const declarado = await raw('POST /_eco HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nContent-Length: 101\r\nConnection: close\r\n\r\n');
  assert.match(declarado, /^HTTP\/1\.1 413/);

  // Chunked não declara tamanho: o teto vale no stream.
  const chunk = 'a'.repeat(60);
  const stream = await raw(
    `POST /_eco HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3c\r\n${chunk}\r\n3c\r\n${chunk}\r\n0\r\n\r\n`,
  );
  assert.match(stream, /^HTTP\/1\.1 413/);
  assert.match(stream, /"too_large"/);
});

test('limites do servidor HTTP', async () => {
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.requestTimeout, 30_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  assert.equal(server.maxConnections, 256);
  assert.equal(server.maxRequestsPerSocket, 100);
  const big = await raw(`GET /healthz HTTP/1.1\r\nHost: x\r\nOrigin: https://portaria.teste\r\nContent-Type: application/json\r\nX-Grande: ${'a'.repeat(9000)}\r\nConnection: close\r\n\r\n`);
  assert.match(big, /^HTTP\/1\.1 431/);
});

test('logs: método, rota-modelo, status e duração; sem IP nem caminho cru', async () => {
  lines.length = 0;
  await fetch(`${base}/healthz?token=abc123`);
  await fetch(`${base}/segredo/123456`, { headers: { Authorization: 'Bearer tok-secreto' } });
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? '', /^GET \/healthz 200 \d+ms$/);
  assert.match(lines[1] ?? '', /^GET - 404 \d+ms$/);
  const all = lines.join('\n');
  assert.ok(!all.includes('127.0.0.1') && !all.includes('abc123') && !all.includes('tok-secreto') && !all.includes('123456'));
});
