import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NEW_PASSWORD, PASSWORD, WRONG_PASSWORD, makeApi } from './helpers/api-env.ts';

const login = (e: Awaited<ReturnType<typeof makeApi>>, username: string, password: string) =>
  e.call('POST', '/api/v1/auth/login', { body: { username, password }, ip: '203.0.113.9' });

test('access_log (S11): desligado, nada é gravado; ligado nos dois lados, grava só logins de conta que existe', async () => {
  // Desligado na API (ACCESS_LOG=off), mesmo com a chave ligada no banco: nada.
  const off = await makeApi({ accessLog: false });
  try {
    const u = await off.seedUser(await off.seedCondo());
    await off.sql('UPDATE instance_settings SET access_log = true');
    await login(off, u.username, PASSWORD);
    await login(off, u.username, WRONG_PASSWORD);
    assert.equal((await off.sql('SELECT 1 FROM access_log')).length, 0);
  } finally {
    await off.close();
  }
  // Ligado na API e no banco: login certo e errado de conta existente; inexistente não grava (não há usuário).
  const on = await makeApi({ accessLog: true });
  try {
    const condo = await on.seedCondo();
    const u = await on.seedUser(condo);
    await login(on, u.username, WRONG_PASSWORD);
    assert.equal((await on.sql('SELECT 1 FROM access_log')).length, 0, 'API ligada, banco desligado: nada');
    await on.sql('UPDATE instance_settings SET access_log = true');
    await login(on, u.username, WRONG_PASSWORD);
    await login(on, 'fantasma.sumido', WRONG_PASSWORD);
    await login(on, u.username, PASSWORD);
    const rows = await on.sql<{ ok: boolean; ip: string; user_id: string }>('SELECT ok, ip, user_id FROM access_log ORDER BY id');
    assert.deepEqual(rows.map((r) => r.ok), [false, true]);
    assert.ok(rows.every((r) => r.user_id === u.id && r.ip === '203.0.113.9'));
    // Troca de senha não é login: não grava.
    const { cookie } = await on.login(u.username, PASSWORD, '198.51.100.4');
    const before = (await on.sql('SELECT 1 FROM access_log')).length;
    await on.call('POST', '/api/v1/auth/password', { cookie, body: { current: PASSWORD, next: NEW_PASSWORD }, ip: '198.51.100.4' });
    assert.equal((await on.sql('SELECT 1 FROM access_log')).length, before);
  } finally {
    await on.close();
  }
});

test('access_log (S11): atrás do proxy confiável grava ip:porta de X-Client-Port; porta inválida ou socket fora de TRUST_PROXY_FROM não conta', async () => {
  const on = await makeApi({ accessLog: true });
  const off = await makeApi({ accessLog: true, trustProxyFrom: ['10.255.0.0/16'] });
  // Cloudflare: não há Caddy para pôr X-Client-Port; um valor vindo no cabeçalho é ignorado (grava só o IP).
  const cf = await makeApi({ accessLog: true, trustProxy: 'cloudflare' });
  try {
    const cu = await cf.seedUser(await cf.seedCondo());
    await cf.sql('UPDATE instance_settings SET access_log = true');
    await cf.call('POST', '/api/v1/auth/login', { body: { username: cu.username, password: PASSWORD }, headers: { 'CF-Connecting-IP': '203.0.113.9', 'X-Client-Port': '54321' } });
    assert.deepEqual((await cf.sql<{ ip: string }>('SELECT ip FROM access_log WHERE user_id = $1', [cu.id])).map((r) => r.ip), ['203.0.113.9']);
    for (const [env, port, want] of [
      [on, '54321', '203.0.113.9:54321'],
      [on, '0', '203.0.113.9'],
      [on, '99999', '203.0.113.9'],
      [on, 'abc', '203.0.113.9'],
      [off, '54321', 'socket'],
    ] as const) {
      const u = await env.seedUser(await env.seedCondo());
      await env.sql('UPDATE instance_settings SET access_log = true');
      await env.call('POST', '/api/v1/auth/login', { body: { username: u.username, password: PASSWORD }, ip: '203.0.113.9', headers: { 'X-Client-Port': port } });
      const rows = await env.sql<{ ip: string }>('SELECT ip FROM access_log WHERE user_id = $1', [u.id]);
      assert.equal(rows.length, 1);
      if (env === off) assert.match(rows[0]!.ip, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/);
      else assert.equal(rows[0]!.ip, want);
    }
  } finally {
    await on.close();
    await off.close();
    await cf.close();
  }
});
