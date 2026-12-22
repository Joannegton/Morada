import assert from 'node:assert/strict';
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { HttpError } from '../src/app.ts';
import { addPendingDevice } from '../src/devices.ts';
import type { Db } from '../src/db.ts';
import { assertAddLimit } from '../src/limits.ts';
import { RateLimiter, clientKey, ipKey, parseCidrs } from '../src/ratelimit.ts';
import { makeEnv, newToken, MIGRATIONS_DIR, type Env } from './helpers/env.ts';
import { createPgDb } from '../src/db-pg.ts';
import { runMigrations } from '../src/migrate.ts';

function fakeReq(remote: string, headers: Record<string, string> = {}): http.IncomingMessage {
  return { socket: { remoteAddress: remote }, headers } as unknown as http.IncomingMessage;
}

test('ipKey: IPv4 inteiro, IPv6 agregado em /64, ::ffff:v4 vira IPv4', () => {
  assert.equal(ipKey('203.0.113.9'), '203.0.113.9');
  assert.equal(ipKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:db8:1:2::1'));
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:0db8:0001:0002:0:0:0:ffff'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('fe80::1%eth0'), ipKey('fe80::2'));
  assert.equal(ipKey('lixo'), 'invalid');
});

test('clientKey: cabeçalhos de proxy só valem com TRUST_PROXY e com o socket em TRUST_PROXY_FROM', () => {
  const from = parseCidrs(['10.0.0.0/8', 'fd00::/8']);
  const xff = { 'x-forwarded-for': '1.1.1.1, 198.51.100.5' };
  assert.equal(clientKey(fakeReq('10.0.0.2', xff), 'none', from), '10.0.0.2');
  assert.equal(clientKey(fakeReq('10.0.0.2', xff), 'caddy', from), '198.51.100.5');
  assert.equal(clientKey(fakeReq('::ffff:10.0.0.2', xff), 'caddy', from), '198.51.100.5');
  assert.equal(clientKey(fakeReq('fd00::5', xff), 'caddy', from), '198.51.100.5');
  // Socket fora da lista (ou sem lista): o cabeçalho forjado é ignorado.
  assert.equal(clientKey(fakeReq('203.0.113.50', xff), 'caddy', from), '203.0.113.50');
  assert.equal(clientKey(fakeReq('10.0.0.2', xff), 'caddy', null), '10.0.0.2');
  assert.equal(clientKey(fakeReq('203.0.113.50', { 'cf-connecting-ip': '1.2.3.4' }), 'cloudflare', from), '203.0.113.50');
  assert.equal(clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': 'não-é-ip' }), 'caddy', from), '10.0.0.2');
  assert.equal(clientKey(fakeReq('10.0.0.2'), 'caddy', from), '10.0.0.2');
  assert.equal(clientKey(fakeReq('10.0.0.2', { 'cf-connecting-ip': '203.0.113.1' }), 'caddy', from), '10.0.0.2');
  assert.equal(clientKey(fakeReq('10.0.0.2', { 'cf-connecting-ip': '203.0.113.1' }), 'cloudflare', from), '203.0.113.1');
  const a = clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': '2001:db8::1' }), 'caddy', from);
  assert.equal(a, clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': '2001:db8::99' }), 'caddy', from));
  // /48 para os limites de 1 h.
  const l1 = clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': '2001:db8:1:1::1' }), 'caddy', from, true);
  assert.equal(l1, clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': '2001:db8:1:ffff::9' }), 'caddy', from, true));
  assert.notEqual(l1, clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': '2001:db8:2:1::1' }), 'caddy', from, true));
  assert.throws(() => parseCidrs(['10.0.0.0/33']));
});

test('RateLimiter: cheio de janelas vivas recusa chave nova e nunca remove uma viva', () => {
  let now = 0;
  const rl = new RateLimiter(() => now, 2, 2);
  assert.equal(rl.hit('a', 1, 10_000), 0);
  assert.equal(rl.hit('b', 1, 10_000), 0);
  assert.ok(rl.hit('c', 1, 10_000) > 0, 'chave nova recusada');
  assert.ok(rl.hit('a', 1, 10_000) > 0, 'a continua contada (não foi removida)');
  assert.equal(rl.hitLong('pairing', 'x', 1, 3_600_000), 0);
  assert.equal(rl.hitLong('pairing', 'y', 1, 3_600_000), 0);
  assert.ok(rl.hitLong('pairing', 'z', 1, 3_600_000) > 0);
  assert.equal(rl.hit('c', 1, 10_000) > 0, true, 'mapa curto não é afetado pelo longo, mas segue cheio');
  now = 10_001;
  assert.equal(rl.hit('c', 1, 10_000), 0, 'janelas vencidas liberam espaço');
});

test('limites de 1 h: IPv4 agregado em /24, IPv6 em /48; os curtos seguem com IPv4 inteiro', () => {
  const from = parseCidrs(['10.0.0.0/8']);
  const via = (ip: string, long: boolean) => clientKey(fakeReq('10.0.0.2', { 'x-forwarded-for': ip }), 'caddy', from, long);
  assert.equal(via('203.0.113.9', true), via('203.0.113.200', true));
  assert.notEqual(via('203.0.113.9', true), via('203.0.114.9', true));
  assert.notEqual(via('203.0.113.9', false), via('203.0.113.200', false));
  assert.equal(via('::ffff:203.0.113.9', true), via('203.0.113.77', true));
  assert.equal(ipKey('203.0.113.9'), '203.0.113.9');
});

test('RateLimiter: um mapa de 1 h por finalidade; encher um não afeta a recuperação', () => {
  const rl = new RateLimiter(() => 0, 10, 2);
  for (const purpose of ['pairing', 'condos', 'reenroll'] as const) {
    assert.equal(rl.hitLong(purpose, 'a', 5, 3_600_000), 0);
    assert.equal(rl.hitLong(purpose, 'b', 5, 3_600_000), 0);
    assert.ok(rl.hitLong(purpose, 'c', 5, 3_600_000) > 0, `${purpose} cheio recusa chave nova`);
  }
  // A recuperação tem mapa próprio: chave nova continua entrando e o saldo é por chave.
  assert.equal(rl.hitLong('recovery-claim', 'c', 1, 3_600_000), 0);
  assert.ok(rl.hitLong('recovery-claim', 'c', 1, 3_600_000) > 0);
  assert.equal(rl.hitLong('recovery-claim', 'd', 1, 3_600_000), 0);
});

test('RateLimiter: janela fixa por chave, sem limite global, memória limitada', () => {
  let now = 1_000;
  const rl = new RateLimiter(() => now, 4);
  for (let i = 0; i < 3; i++) assert.equal(rl.hit('a', 3, 1000), 0);
  assert.equal(rl.hit('a', 3, 1000), 1);
  assert.equal(rl.hit('b', 3, 1000), 0, 'outra chave não é afetada');
  now += 1000;
  assert.equal(rl.hit('a', 3, 1000), 0, 'janela nova');
  for (let i = 0; i < 100; i++) rl.hit(`k${i}`, 3, 60_000); // não cresce sem limite
});

test('limite de 120 req/min por IP, por padrão, e o IP bloqueado não derruba os outros', async () => {
  const e = await makeEnv({ trustProxy: 'caddy', ipPerMinute: 5 });
  try {
    const from = (ip: string) => ({ 'X-Forwarded-For': ip });
    for (let i = 0; i < 5; i++) assert.equal((await e.call('GET', '/healthz', { headers: from('203.0.113.1') })).status, 200);
    const r = await e.call('GET', '/healthz', { headers: from('203.0.113.1') });
    assert.equal(r.status, 429);
    assert.equal(r.json?.error, 'rate_limited');
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal((await e.call('GET', '/healthz', { headers: from('203.0.113.2') })).status, 200);
    // IPv6: o /64 inteiro divide o mesmo saldo.
    for (let i = 0; i < 5; i++) await e.call('GET', '/healthz', { headers: from(`2001:db8:5:5::${i + 1}`) });
    assert.equal((await e.call('GET', '/healthz', { headers: from('2001:db8:5:5:ffff::9') })).status, 429);
    // Sem TRUST_PROXY o cabeçalho é ignorado: todos caem no IP do socket.
  } finally {
    await e.close();
  }
  const open = await makeEnv({ ipPerMinute: 3 });
  try {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await open.call('GET', '/healthz', { headers: { 'X-Forwarded-For': `203.0.113.${i}` } })).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  } finally {
    await open.close();
  }
});

async function seedCondo(env: Env): Promise<{ condoId: string; deviceId: string }> {
  const a = await env.enroll(); // o criador gera 1 device-added
  return a;
}

const addEvent = (env: Env, condoId: string, viaRecovery = false) =>
  env.db.query(`INSERT INTO security_events (condo_id, type, via_recovery) VALUES ($1, 'device-added', $2)`, [condoId, viaRecovery]);

test('limite de adições: added_today + pendentes >= 5 => 429 add_limit (6º aparelho do dia)', async () => {
  const env = await makeEnv();
  try {
    const { condoId } = await seedCondo(env); // 1 adicionado (o criador)
    // 4 pendentes ao todo: 1 + 4 = 5 => o 5º pendente... confere: 1 evento + 3 pendentes = 4, cabe mais 1.
    for (let i = 0; i < 4; i++) await addPendingDevice(env.db, { condoId, tokenHash: newToken().hash });
    // Agora são 1 evento + 4 pendentes = 5: o "6º aparelho do dia" é recusado.
    await assert.rejects(
      addPendingDevice(env.db, { condoId, tokenHash: newToken().hash }),
      (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === 'add_limit' && Number(err.headers['Retry-After']) >= 1,
    );
    // Nada foi gravado pela tentativa recusada.
    assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending', [condoId])).rows.length, 4);

    // Eventos via_recovery não contam; eventos de outros condomínios também não.
    const other = await seedCondo(env);
    await addEvent(env, other.condoId, true);
    await addEvent(env, other.condoId, true);
    await env.db.transaction((tx) => assertAddLimit(tx, other.condoId));

    // Confirm: só a parcela de eventos, que precisa ficar abaixo de 5.
    await env.db.transaction((tx) => assertAddLimit(tx, condoId, { includePending: false })); // 1 evento
    for (let i = 0; i < 4; i++) await addEvent(env, condoId);
    await assert.rejects(env.db.transaction((tx) => assertAddLimit(tx, condoId, { includePending: false })), (e: unknown) => e instanceof HttpError && e.code === 'add_limit');
    // Pendente revogado (pairing-rejected) sai da conta dos pendentes.
    await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'pairing-rejected' WHERE condo_id = $1 AND pending`, [other.condoId]);
    await env.db.transaction((tx) => assertAddLimit(tx, other.condoId));
  } finally {
    await env.close();
  }
});

// --- Concorrência -------------------------------------------------------------------------------------
// Roda com PGlite (conexão única, só confere a lógica) e, de verdade, num Postgres (TEST_DATABASE_URL).

async function concurrentRevocations(db?: Db): Promise<void> {
  const env = await makeEnv(db ? { db } : {});
  try {
    const a = await env.enroll();
    const victims = [];
    for (let i = 0; i < 6; i++) victims.push(await env.addDevice(a.condoId));
    const results = await Promise.all(victims.map((v) => env.call('DELETE', `/v1/devices/${v.deviceId}`, { token: a.token })));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [204, 204, 429, 429, 429, 429], 'no máximo 2 revogações passam');
    const n = await env.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM security_events WHERE condo_id = $1 AND type = 'device-revoked' AND NOT via_recovery`,
      [a.condoId],
    );
    assert.equal(n.rows[0]?.n, 2);
    const revoked = await env.db.query<{ n: number }>('SELECT count(*)::int AS n FROM devices WHERE condo_id = $1 AND revoked_on IS NOT NULL', [a.condoId]);
    assert.equal(revoked.rows[0]?.n, 2);
  } finally {
    await env.close();
  }
}

async function concurrentAdds(db?: Db): Promise<void> {
  const env = await makeEnv(db ? { db } : {});
  try {
    const { condoId } = await env.enroll(); // 1 adicionado
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => addPendingDevice(env.db, { condoId, tokenHash: newToken().hash })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4, '1 + 4 pendentes = 5');
    for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof HttpError && r.reason.code === 'add_limit');
    assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending', [condoId])).rows.length, 4);
  } finally {
    await env.close();
  }
}

async function concurrentEnroll(db?: Db): Promise<void> {
  const env = await makeEnv(db ? { db } : {});
  try {
    const { createEnrollCode } = await import('../src/codes.ts');
    const code = await createEnrollCode(env.db);
    const keyId = Buffer.alloc(16, 7).toString('base64');
    const results = await Promise.all(
      Array.from({ length: 6 }, () => env.call('POST', '/v1/condos', { body: { enrollCode: code, keyId, tokenHash: newToken().hashB64 } })),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 404, 404, 404, 404, 404]);
  } finally {
    await env.close();
  }
}

async function mutualRevocation(db?: Db): Promise<void> {
  const env = await makeEnv(db ? { db } : {});
  try {
    const l = await env.enroll();
    const a = await env.addDevice(l.condoId);
    for (let round = 0; round < 3; round++) {
      // Reativa os dois e dispara as duas revogações ao mesmo tempo.
      await env.db.query('UPDATE devices SET revoked_on = NULL, revoked_reason = NULL WHERE condo_id = $1', [l.condoId]);
      await env.db.query("DELETE FROM security_events WHERE condo_id = $1 AND type = 'device-revoked'", [l.condoId]);
      const [r1, r2] = await Promise.all([
        env.call('DELETE', `/v1/devices/${a.deviceId}`, { token: l.token }),
        env.call('DELETE', `/v1/devices/${l.deviceId}`, { token: a.token }),
      ]);
      assert.deepEqual([r1.status, r2.status].sort(), [204, 403], 'só uma passa');
      const loser = r1.status === 403 ? r1 : r2;
      assert.equal(loser.json?.error, 'revoked');
      assert.equal(loser.json?.reason, 'revoked');
      const active = await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND revoked_on IS NULL', [l.condoId]);
      assert.equal(active.rows.length, 1, 'sobra exatamente um aparelho ativo');
    }
  } finally {
    await env.close();
  }
}

test('revogações concorrentes não passam do limite (PGlite)', () => concurrentRevocations());
test('dois aparelhos que se revogam ao mesmo tempo, só um passa (PGlite)', () => mutualRevocation());
test('adições concorrentes não passam do limite (PGlite)', () => concurrentAdds());
test('cadastros concorrentes com o mesmo código: só um vence (PGlite)', () => concurrentEnroll());

// Postgres de verdade: schema próprio, para não brigar com pg.test.ts (que apaga as tabelas do schema public).
const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'TEST_DATABASE_URL não definida';

async function withRealPg(fn: (db: Db) => Promise<void>): Promise<void> {
  const schema = `t032_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = createPgDb(url!);
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const u = new URL(url!);
  u.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPgDb(u.toString(), { max: 10 });
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    await fn(db);
  } finally {
    await db.close();
    await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  }
}

test('Postgres real: duas (ou mais) revogações concorrentes não passam do limite', { skip }, () => withRealPg(concurrentRevocations));
test('Postgres real: dois aparelhos que se revogam ao mesmo tempo, só um passa', { skip }, () => withRealPg(mutualRevocation));
test('Postgres real: adições concorrentes não passam do limite', { skip }, () => withRealPg(concurrentAdds));
test('Postgres real: cadastros concorrentes com o mesmo código, só um vence', { skip }, () => withRealPg(concurrentEnroll));
