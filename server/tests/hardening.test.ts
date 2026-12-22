import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Journal, JournalError } from '../src/journal.ts';
import { makeEnv, type Env } from './helpers/env.ts';

let env: Env;
before(async () => {
  env = await makeEnv();
});
after(() => env.close());

test('diário envenenado: falha de escrita chama onPoison, /healthz 503 e as gravações seguintes são recusadas', async () => {
  const e = await makeEnv();
  try {
    const a = await e.enroll();
    const x = await e.addDevice(a.condoId);
    const y = await e.addDevice(a.condoId);
    assert.equal((await e.call('GET', '/healthz')).status, 200);

    e.faults.failWrite = true;
    assert.equal((await e.call('DELETE', `/v1/devices/${x.deviceId}`, { token: a.token })).status, 500);
    e.faults.failWrite = false; // o disco "voltou", mas o diário continua recusando até reiniciar
    assert.equal(e.faults.poisoned, 1);
    assert.equal(e.journal.healthy, false);
    assert.equal((await e.call('GET', '/healthz')).status, 503);

    assert.equal((await e.call('DELETE', `/v1/devices/${y.deviceId}`, { token: a.token })).status, 500);
    // Nada foi revogado (a transação foi desfeita antes do COMMIT).
    const n = await e.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND revoked_on IS NOT NULL', [a.condoId]);
    assert.equal(n.rows.length, 0);
    assert.equal(e.faults.poisoned, 1, 'onPoison só dispara uma vez');
  } finally {
    await e.close();
  }
});

test('abrir o diário: loga bytes cortados e tx sem commit; linha selada válida sem \\n recusa subir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'portaria-j2-'));
  const path = join(dir, 'security.log');
  const logs: string[] = [];
  const ev = { t: 'token-revoked' as const, condo: '00000000-0000-4000-8000-000000000000', hash: 'a'.repeat(64), reason: 'revoked', on: '2027-03-12' };
  try {
    const j1 = await Journal.open(path);
    await j1.intent('t1', [ev]);
    await j1.close();
    appendFileSync(path, '{"seq":2,"pha');
    const j2 = await Journal.open(path, { log: (l) => logs.push(l) });
    await j2.close();
    assert.deepEqual(logs, ['diário: 13 bytes de linha incompleta cortados', 'diário: 1 tx sem commit']);
    assert.ok(readFileSync(path, 'utf8').endsWith('\n'));

    // Linha completa e válida, só sem o \n final: não corta, recusa.
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.slice(0, -1));
    await assert.rejects(Journal.open(path), (err: unknown) => err instanceof JournalError && /selada/.test(err.message));
    assert.equal(readFileSync(path, 'utf8'), text.slice(0, -1), 'arquivo intacto');
    assert.ok(!logs.join('').includes(ev.hash));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('jseq também nas respostas de erro autenticadas', async () => {
  const a = await env.enroll();
  const ds = [await env.addDevice(a.condoId), await env.addDevice(a.condoId), await env.addDevice(a.condoId)];
  await env.call('DELETE', `/v1/devices/${ds[0]!.deviceId}`, { token: a.token });
  await env.call('DELETE', `/v1/devices/${ds[1]!.deviceId}`, { token: a.token });
  const seq = env.journal.lastSeq;
  const errors = [
    [404, await env.call('DELETE', '/v1/devices/xyz', { token: a.token })],
    [409, await env.call('DELETE', `/v1/devices/${a.deviceId}`, { token: a.token })],
    [429, await env.call('DELETE', `/v1/devices/${ds[2]!.deviceId}`, { token: a.token })],
    [400, await env.call('PUT', '/v1/devices/me', { token: a.token, body: { label: '!!' } })],
    [403, await env.call('GET', '/v1/devices', { token: ds[0]!.token })],
  ] as const;
  for (const [status, r] of errors) {
    assert.equal(r.status, status);
    assert.equal(r.json?.jseq, seq, `jseq no ${status}`);
    assert.equal(r.headers.get('x-jseq'), String(seq));
  }
  // 401 não é autenticada: sem jseq.
  assert.equal((await env.call('GET', '/v1/devices')).json?.jseq, undefined);
});

test('ator revogado não consegue mais alterar estado (PUT me, DELETE me, DELETE :id)', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const c = await env.addDevice(a.condoId);
  // Revogado direto no banco depois de autenticar não é possível simular sem corrida; aqui confere o caminho 403.
  await env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  for (const [m, p, body] of [['PUT', '/v1/devices/me', { label: 'AAAAAAAAAAAAAAAA' }], ['DELETE', '/v1/devices/me'], ['DELETE', `/v1/devices/${c.deviceId}`]] as const) {
    const r = await env.call(m, p, { token: b.token, ...(body ? { body } : {}) });
    assert.equal(r.status, 403);
    assert.equal(r.json?.error, 'revoked');
  }
});

test('OPTIONS tem limite por IP próprio e mais folgado', async () => {
  const e = await makeEnv({ corsOrigin: 'https://p.exemplo.com.br', ipPerMinute: 2, optionsPerMinute: 4 });
  try {
    const pre = () => fetch(`${e.base}/v1/devices`, { method: 'OPTIONS', headers: { Origin: 'https://p.exemplo.com.br' } });
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await pre()).status);
    assert.deepEqual(codes, [204, 204, 204, 204, 429, 429]);
    // O limite geral (2/min) não foi gasto pelos preflights.
    assert.equal((await e.call('GET', '/healthz')).status, 200);
  } finally {
    await e.close();
  }
});

test('TRUST_PROXY_FROM: cabeçalho forjado por socket fora da lista não troca o IP', async () => {
  // Lista vazia de verdade: só 10.0.0.0/8, e os testes chamam de 127.0.0.1 (fora).
  const e = await makeEnv({ trustProxy: 'caddy', trustProxyFrom: ['10.0.0.0/8'], ipPerMinute: 3 });
  try {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await e.call('GET', '/healthz', { headers: { 'X-Forwarded-For': `203.0.113.${i}` } })).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  } finally {
    await e.close();
  }
});
