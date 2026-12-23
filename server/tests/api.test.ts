import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createEnrollCode } from '../src/codes.ts';
import { revokeDevice } from '../src/devices.ts';
import { journaled } from '../src/journal.ts';
import { sha256 } from '../src/util.ts';
import { makeEnv, newToken, type Env } from './helpers/env.ts';

let env: Env;
before(async () => {
  env = await makeEnv();
});
after(() => env.close());

const events = async (condoId: string, type?: string) =>
  (
    await env.db.query<{ type: string; via_recovery: boolean }>(
      'SELECT type, via_recovery FROM security_events WHERE condo_id = $1 ORDER BY id',
      [condoId],
    )
  ).rows.filter((e) => !type || e.type === type);

test('cadastro: código de uso único, hash no banco, criador vira recovery_reset_device', async () => {
  const code = await createEnrollCode(env.db);
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  // Só o hash fica no banco.
  const stored = await env.db.query<{ code_hash: Uint8Array }>('SELECT code_hash FROM cli_codes');
  assert.ok(stored.rows.some((r) => Buffer.from(r.code_hash).equals(sha256(code.replaceAll('-', '')))));
  assert.ok(!JSON.stringify((await env.db.query('SELECT * FROM cli_codes')).rows).includes(code));

  const t = newToken();
  const body = { enrollCode: code.toLowerCase(), keyId: randomBytes(16).toString('base64'), tokenHash: t.hashB64 };
  const r = await env.call('POST', '/v1/condos', { body });
  assert.equal(r.status, 201);
  const { condoId, deviceId, epoch } = r.json as { condoId: string; deviceId: string; epoch: string };
  assert.ok(condoId && deviceId && epoch);

  const c = await env.db.query<{ recovery_reset_device: string }>('SELECT recovery_reset_device FROM sync_condos WHERE id = $1', [condoId]);
  assert.equal(c.rows[0]?.recovery_reset_device, deviceId);
  assert.deepEqual((await events(condoId)).map((e) => e.type), ['device-added']);

  // O código já foi usado.
  const again = await env.call('POST', '/v1/condos', { body: { ...body, tokenHash: newToken().hashB64 } });
  assert.equal(again.status, 404);
  assert.equal(again.json?.error, 'not_found');
});

test('cadastro: código desconhecido, expirado e corpo inválido; token repetido não consome o código', async () => {
  const keyId = randomBytes(16).toString('base64');
  const ok = { keyId, tokenHash: newToken().hashB64 };
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...ok, enrollCode: 'AAAA-BBBB-CCCC-DDDD-EEEE' } })).status, 404);

  const expired = await createEnrollCode(env.db);
  await env.db.query("UPDATE cli_codes SET expires_at = now() - interval '1 second'");
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...ok, enrollCode: expired } })).status, 404);

  const code = await createEnrollCode(env.db);
  for (const bad of [
    { enrollCode: code, keyId: 'abc', tokenHash: ok.tokenHash },
    { enrollCode: code, keyId, tokenHash: 'abc' },
    { keyId, tokenHash: ok.tokenHash },
    { enrollCode: 123, keyId, tokenHash: ok.tokenHash },
  ]) {
    assert.equal((await env.call('POST', '/v1/condos', { body: bad })).status, 400);
  }
  assert.equal((await env.call('POST', '/v1/condos', { body: '[1]' })).status, 400);
  assert.equal((await env.call('POST', '/v1/condos', { body: '{x' })).status, 400);

  // tokenHash já existente: 400 e o código continua valendo.
  const first = await env.enroll();
  const used = sha256(Buffer.from(first.token, 'base64url')).toString('base64');
  assert.equal((await env.call('POST', '/v1/condos', { body: { enrollCode: code, keyId, tokenHash: used } })).status, 400);
  assert.equal((await env.call('POST', '/v1/condos', { body: { enrollCode: code, keyId, tokenHash: newToken().hashB64 } })).status, 201);
});

test('autenticação: sem token, malformado ou desconhecido => 401; o banco só tem o hash', async () => {
  const bad: Record<string, string>[] = [{}, { Authorization: 'Bearer' }, { Authorization: 'Bearer abc' }, { Authorization: 'Basic xxx' }, { Authorization: `Bearer ${newToken().token}` }];
  for (const headers of bad) {
    const r = await env.call('GET', '/v1/devices', { headers });
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'unauthorized' });
  }
  const a = await env.enroll();
  assert.ok(!JSON.stringify((await env.db.query('SELECT * FROM devices')).rows).includes(a.token));
  assert.equal((await env.call('GET', '/v1/devices', { token: a.token })).status, 200);
});

test('aparelhos: listar, rótulo, sair; revogado => 403 revoked com reason e on', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const label = randomBytes(40).toString('base64');
  assert.equal((await env.call('PUT', '/v1/devices/me', { token: b.token, body: { label } })).status, 204);
  assert.equal((await env.call('PUT', '/v1/devices/me', { token: b.token, body: { label: '!!' } })).status, 400);
  assert.equal((await env.call('PUT', '/v1/devices/me', { token: b.token, body: { label: randomBytes(513).toString('base64') } })).status, 400);

  const list = await env.call('GET', '/v1/devices', { token: a.token });
  const devices = list.json!.devices as { id: string; label: string | null; self: boolean }[];
  assert.equal(devices.length, 2);
  assert.equal(devices.find((d) => d.self)?.id, a.deviceId);
  assert.equal(devices.find((d) => d.id === b.deviceId)?.label, label);

  assert.equal((await env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);
  const denied = await env.call('GET', '/v1/devices', { token: b.token });
  assert.equal(denied.status, 403);
  assert.equal(denied.json?.error, 'revoked');
  assert.equal(denied.json?.reason, 'revoked');
  assert.match(denied.json?.on as string, /^\d{4}-\d{2}-\d{2}$/);

  const after = (await env.call('GET', '/v1/devices', { token: a.token })).json!.devices as { id: string; revokedReason?: string }[];
  assert.equal(after.find((d) => d.id === b.deviceId)?.revokedReason, 'revoked');

  // Sair: motivo left.
  const c = await env.addDevice(a.condoId);
  assert.equal((await env.call('DELETE', '/v1/devices/me', { token: c.token })).status, 204);
  assert.equal((await env.call('GET', '/v1/devices', { token: c.token })).json?.reason, 'left');
  assert.equal((await events(a.condoId, 'device-left')).length, 1);
});

test('revogar: a si mesmo => 409; inexistente, de outro condomínio ou id inválido => 404', async () => {
  const a = await env.enroll();
  const other = await env.enroll();
  assert.equal((await env.call('DELETE', `/v1/devices/${a.deviceId}`, { token: a.token })).json?.error, 'cannot_revoke_self');
  assert.equal((await env.call('DELETE', `/v1/devices/${other.deviceId}`, { token: a.token })).status, 404);
  assert.equal((await env.call('DELETE', `/v1/devices/${randomUUID()}`, { token: a.token })).status, 404);
  assert.equal((await env.call('DELETE', '/v1/devices/xyz', { token: a.token })).status, 404);
  assert.equal((await env.call('GET', '/v1/devices', { token: other.token })).status, 200);
});

test('token pendente: 403 pending fora de /result; em /result funciona (202 / 404)', async () => {
  const a = await env.enroll();
  const p = await env.addDevice(a.condoId, { pending: true });
  const attempts = [
    ['GET', '/v1/devices'],
    ['PUT', '/v1/devices/me'],
    ['DELETE', '/v1/devices/me'],
    ['DELETE', `/v1/devices/${a.deviceId}`],
  ] as const;
  for (const [m, path] of attempts) {
    const r = await env.call(m, path, { token: p.token, ...(m === 'PUT' ? { body: { label: 'AAAAAAAAAAAAAAAA' } } : {}) });
    assert.equal(r.status, 403, `${m} ${path}`);
    assert.equal(r.json?.error, 'pending');
  }
  const pairingId = randomUUID();
  assert.equal((await env.call('GET', `/v1/pairings/${pairingId}/result`, { token: p.token })).status, 404);
  // Pareamento reivindicado por ele e ainda não confirmado: 202.
  await env.db.query(
    `INSERT INTO pairings (id, condo_id, created_by, auth_hash, blob, expires_at, claimed_device)
     VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes', $6)`,
    [pairingId, a.condoId, a.deviceId, randomBytes(32), randomBytes(100), p.deviceId],
  );
  assert.equal((await env.call('GET', `/v1/pairings/${pairingId}/result`, { token: p.token })).status, 202);
  // Quem não reivindicou o pareamento: 404.
  assert.equal((await env.call('GET', `/v1/pairings/${pairingId}/result`, { token: a.token })).status, 404);
  // Revogado (pairing-rejected) vê 403 revoked até em /result.
  await env.call('DELETE', `/v1/devices/${p.deviceId}`, { token: a.token });
  const rej = await env.call('GET', `/v1/pairings/${pairingId}/result`, { token: p.token });
  assert.equal(rej.status, 403);
  assert.equal(rej.json?.reason, 'pairing-rejected');
});

test('limite de revogações: 2 por dia; o 3º => 429 revoke_limit com Retry-After', async () => {
  const a = await env.enroll();
  const ds = [await env.addDevice(a.condoId), await env.addDevice(a.condoId), await env.addDevice(a.condoId)];
  assert.equal((await env.call('DELETE', `/v1/devices/${ds[0]!.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.call('DELETE', `/v1/devices/${ds[1]!.deviceId}`, { token: a.token })).status, 204);
  const r = await env.call('DELETE', `/v1/devices/${ds[2]!.deviceId}`, { token: a.token });
  assert.equal(r.status, 429);
  assert.equal(r.json?.error, 'revoke_limit');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  // Repetir a revogação de quem já foi revogado é idempotente e não gasta limite.
  assert.equal((await env.call('DELETE', `/v1/devices/${ds[0]!.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.call('GET', '/v1/devices', { token: ds[2]!.token })).status, 200);
  // Outro condomínio tem o próprio limite.
  const b = await env.enroll();
  const x = await env.addDevice(b.condoId);
  assert.equal((await env.call('DELETE', `/v1/devices/${x.deviceId}`, { token: b.token })).status, 204);
});

test('revogar pendente ("Não fui eu") grava pairing-rejected e não conta no limite', async () => {
  const a = await env.enroll();
  for (let i = 0; i < 4; i++) {
    const p = await env.addDevice(a.condoId, { pending: true });
    assert.equal((await env.call('DELETE', `/v1/devices/${p.deviceId}`, { token: a.token })).status, 204);
  }
  assert.equal((await events(a.condoId, 'pairing-rejected')).length, 4);
  assert.equal((await events(a.condoId, 'device-revoked')).length, 0);
  // O limite de 2 revogações continua intacto.
  const r1 = await env.addDevice(a.condoId);
  const r2 = await env.addDevice(a.condoId);
  assert.equal((await env.call('DELETE', `/v1/devices/${r1.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.call('DELETE', `/v1/devices/${r2.deviceId}`, { token: a.token })).status, 204);
});

test('revogações via_recovery (código, rotação) e "left" não entram no limite', async () => {
  const a = await env.enroll();
  const targets: { deviceId: string; token: string }[] = [];
  for (let i = 0; i < 4; i++) targets.push(await env.addDevice(a.condoId));
  const row = async (id: string) => (await env.db.query<{ id: string; token_hash: Uint8Array }>('SELECT id, token_hash FROM devices WHERE id = $1', [id])).rows[0]!;
  const [t0, t1] = [await row(targets[0]!.deviceId), await row(targets[1]!.deviceId)];
  await journaled(env.journal, env.db, async (tx, emit) => {
    await revokeDevice(tx, emit, { condoId: a.condoId, actor: a.deviceId, target: t0, reason: 'revoked', viaRecovery: true });
    await revokeDevice(tx, emit, { condoId: a.condoId, actor: null, target: t1, reason: 'key-rotated' });
  });
  assert.deepEqual(
    (await events(a.condoId)).map((e) => [e.type, e.via_recovery]),
    [['device-added', false], ['device-revoked', true], ['device-revoked', true]],
  );
  assert.equal((await env.call('DELETE', `/v1/devices/${targets[2]!.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.call('DELETE', `/v1/devices/${targets[3]!.deviceId}`, { token: a.token })).status, 204);
});

test('rate limit por IP em /v1/condos (5/h) e por aparelho, sem limite global', async () => {
  const e = await makeEnv({ condosPerHour: 2, devicePerMinute: 3, trustProxy: 'caddy' });
  try {
    const body = () => ({ enrollCode: 'AAAA-BBBB-CCCC-DDDD-EEEE', keyId: randomBytes(16).toString('base64'), tokenHash: newToken().hashB64 });
    const from = (ip: string) => ({ 'X-Forwarded-For': ip });
    assert.equal((await e.call('POST', '/v1/condos', { body: body(), headers: from('203.0.113.7') })).status, 404);
    assert.equal((await e.call('POST', '/v1/condos', { body: body(), headers: from('203.0.113.7') })).status, 404);
    const blocked = await e.call('POST', '/v1/condos', { body: body(), headers: from('203.0.113.7') });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json?.error, 'rate_limited');
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    // Outro IP (outro /24) não é afetado.
    assert.equal((await e.call('POST', '/v1/condos', { body: body(), headers: from('203.0.114.8') })).status, 404);

    // Por aparelho: 3 por minuto.
    const a = await e.enroll();
    for (let i = 0; i < 3; i++) assert.equal((await e.call('GET', '/v1/devices', { token: a.token, headers: from('198.51.100.1') })).status, 200);
    assert.equal((await e.call('GET', '/v1/devices', { token: a.token, headers: from('198.51.100.1') })).status, 429);
    // Outro aparelho segue livre; token falso não gasta saldo de ninguém.
    const b = await e.enroll();
    assert.equal((await e.call('GET', '/v1/devices', { token: b.token, headers: from('198.51.100.1') })).status, 200);
  } finally {
    await e.close();
  }
});

test('cadastro: repetição idempotente quando a resposta se perdeu (mesmo tokenHash, keyId e código já consumido)', async () => {
  const code = await createEnrollCode(env.db);
  const t = newToken();
  const keyId = randomBytes(16).toString('base64');
  const body = { enrollCode: code, keyId, tokenHash: t.hashB64 };
  const first = await env.call('POST', '/v1/condos', { body });
  assert.equal(first.status, 201);
  const again = await env.call('POST', '/v1/condos', { body });
  assert.equal(again.status, 201);
  assert.deepEqual(again.json, first.json);
  const condoId = (first.json as { condoId: string }).condoId;
  // Nada novo: um aparelho, um evento.
  assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1', [condoId])).rows.length, 1);
  assert.equal((await events(condoId, 'device-added')).length, 1);
  // Outro keyId, outro código (não consumido) ou outro tokenHash com o código velho: continua recusado.
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...body, keyId: randomBytes(16).toString('base64') } })).status, 400);
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...body, enrollCode: await createEnrollCode(env.db) } })).status, 400);
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...body, tokenHash: newToken().hashB64 } })).status, 404);
  // Código consumido por OUTRO condomínio não vale como repetição, mesmo com o tokenHash e o keyId deste.
  const other = await createEnrollCode(env.db);
  assert.equal((await env.call('POST', '/v1/condos', { body: { enrollCode: other, keyId: randomBytes(16).toString('base64'), tokenHash: newToken().hashB64 } })).status, 201);
  assert.equal((await env.call('POST', '/v1/condos', { body: { ...body, enrollCode: other } })).status, 400);
  // Aparelho revogado: a repetição deixa de valer.
  const deviceId = (first.json as { deviceId: string }).deviceId;
  await env.db.query("UPDATE devices SET revoked_on = current_date, revoked_reason = 'revoked' WHERE id = $1", [deviceId]);
  assert.equal((await env.call('POST', '/v1/condos', { body })).status, 400);
});
