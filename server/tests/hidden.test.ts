import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sha256 } from '../src/util.ts';
import { makeApi, type ApiEnv } from './helpers/api-env.ts';

// Prazo de segundo plano aplicado no servidor (S3, S21): POST /auth/hidden marca; depois de 60 s a sessão cai.
const API = '/api/v1';
let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

const hashOf = (cookie: string) => sha256(cookie.split('=')[1]!);
const row = async (cookie: string) =>
  (await env.sql<{ hidden_at: Date | null; last_seen_at: Date }>('SELECT hidden_at, last_seen_at FROM sessions WHERE token_hash = $1', [hashOf(cookie)]))[0];
const age = (cookie: string, seconds: number) =>
  env.sql(`UPDATE sessions SET hidden_at = now() - interval '${seconds} seconds' WHERE token_hash = $1`, [hashOf(cookie)]);

test('hidden grava a marca sem renovar a inatividade; a primeira marca vale', async () => {
  const condo = await env.seedCondo();
  const { cookie } = await env.login((await env.seedUser(condo)).username);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '90 seconds' WHERE token_hash = $1", [hashOf(cookie)]);
  const seen = (await row(cookie))!.last_seen_at.getTime();
  assert.equal((await env.call('POST', `${API}/auth/hidden`, { cookie })).status, 204);
  const first = (await row(cookie))!;
  assert.ok(first.hidden_at);
  assert.equal(first.last_seen_at.getTime(), seen, 'não renova');
  await env.call('POST', `${API}/auth/hidden`, { cookie });
  assert.equal((await row(cookie))!.hidden_at!.getTime(), first.hidden_at!.getTime(), 'segunda chamada não adianta o relógio');
});

test('oculto + 61 s: qualquer requisição dá 401 e a sessão é apagada', async () => {
  const condo = await env.seedCondo();
  const { cookie } = await env.login((await env.seedUser(condo)).username);
  await env.call('POST', `${API}/auth/hidden`, { cookie });
  await age(cookie, 61);
  const r = await env.call('GET', `${API}/auth/me`, { cookie });
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { error: 'nao_autenticado' });
  assert.equal(await row(cookie), undefined, 'a sessão foi apagada');
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 401);
});

test('oculto + 59 s: continua; atividade em menos de 60 s limpa a marca', async () => {
  const condo = await env.seedCondo();
  const { cookie } = await env.login((await env.seedUser(condo)).username);
  await env.call('POST', `${API}/auth/hidden`, { cookie });
  await age(cookie, 59);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 200);
  assert.ok((await row(cookie))!.hidden_at, 'GET não limpa a marca');
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie })).status, 204);
  assert.equal((await row(cookie))!.hidden_at, null, 'atividade limpa');
  // Sem a marca, o tempo passado não derruba mais.
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 200);
});

test('uma gravação também limpa a marca; depois dos 60 s a gravação já recebe 401', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo);
  const a = await env.login(u.username);
  await env.call('POST', `${API}/auth/hidden`, { cookie: a.cookie });
  assert.equal((await env.call('POST', `${API}/_t/write`, { cookie: a.cookie })).status, 204);
  assert.equal((await row(a.cookie))!.hidden_at, null);
  const b = await env.login(u.username);
  await env.call('POST', `${API}/auth/hidden`, { cookie: b.cookie });
  await age(b.cookie, 90);
  assert.equal((await env.call('POST', `${API}/_t/write`, { cookie: b.cookie })).status, 401);
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie: b.cookie })).status, 401);
});

test('hidden sem sessão é 401 e a marca de uma sessão não afeta a de outra (nem de outro condomínio)', async () => {
  assert.equal((await env.call('POST', `${API}/auth/hidden`, {})).status, 401);
  const a = await env.login((await env.seedUser(await env.seedCondo())).username);
  const b = await env.login((await env.seedUser(await env.seedCondo())).username);
  await env.call('POST', `${API}/auth/hidden`, { cookie: a.cookie });
  await age(a.cookie, 120);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: a.cookie })).status, 401);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: b.cookie })).status, 200);
  assert.equal((await row(b.cookie))!.hidden_at, null);
});

test('com senha provisória (must_change) hidden também funciona', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo, { mustChange: true, tempExpiresAt: new Date(Date.now() + 3_600_000) });
  const { cookie } = await env.login(u.username, u.password);
  assert.equal((await env.call('POST', `${API}/auth/hidden`, { cookie })).status, 204);
});
