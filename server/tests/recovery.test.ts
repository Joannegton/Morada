import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createCondoCode, resetRecovery } from '../src/admin.ts';
import { HttpError } from '../src/app.ts';
import { makeEnv, newToken, type Account, type Env } from './helpers/env.ts';
import { b64, newRecovery, putRecovery } from './helpers/flows.ts';

let env: Env;
before(async () => {
  env = await makeEnv({ recoveryPerHour: 100_000 });
});
after(() => env.close());

const journalLines = (): Record<string, unknown>[] =>
  readFileSync(env.journalPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const intents = (from: number, t: string): Record<string, unknown>[] => journalLines().slice(from).filter((l) => l.phase === 'intent' && l.t === t);

const events = async (condoId: string, type?: string) =>
  (
    await env.db.query<{ type: string; via_recovery: boolean; actor_device: string | null; target_device: string | null }>(
      `SELECT type, via_recovery, actor_device, target_device FROM security_events WHERE condo_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY id`,
      type ? [condoId, type] : [condoId],
    )
  ).rows;

const condo = async (id: string) =>
  (
    await env.db.query<{ recovery_auth_hash: Uint8Array | null; recovery_blob: Uint8Array | null; recovery_reset_device: string | null }>(
      'SELECT recovery_auth_hash, recovery_blob, recovery_reset_device FROM condos WHERE id = $1',
      [id],
    )
  ).rows[0]!;

const claim = (auth: Buffer, t = newToken()) =>
  env.call('POST', '/v1/recovery/claim', { body: { auth: b64(auth), tokenHash: t.hashB64 } }).then((res) => ({ res, t }));
const revoke = (auth: Buffer, deviceId: string) => env.call('POST', '/v1/recovery/revoke', { body: { auth: b64(auth), deviceId } });

test('PUT sem currentAuth: só o recovery_reset_device e só sem código; grava, zera o reset e registra diário e evento', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const r1 = newRecovery();
  // Outro aparelho ativo, mas não o `recovery_reset_device`: recusado.
  const denied = await putRecovery(env, b, r1);
  assert.deepEqual([denied.status, denied.json?.error], [403, 'recovery_auth_required']);
  assert.equal((await condo(a.condoId)).recovery_auth_hash, null);

  const before = journalLines().length;
  const ok = await putRecovery(env, a, r1);
  assert.equal(ok.status, 204);
  const c = await condo(a.condoId);
  assert.equal(Buffer.from(c.recovery_auth_hash!).toString('hex'), r1.authHash.toString('hex'));
  assert.equal(Buffer.from(c.recovery_blob!).toString('hex'), r1.blob.toString('hex'));
  assert.equal(c.recovery_reset_device, null);
  const set = intents(before, 'recovery-set');
  assert.deepEqual(set.map((l) => [l.condo, l.hash, l.blob]), [[a.condoId, r1.authHash.toString('hex'), b64(r1.blob)]]);
  assert.equal(intents(before, 'recovery-retired').length, 0);
  const ev = await events(a.condoId, 'recovery-created');
  assert.deepEqual([ev.length, ev[0]!.actor_device, ev[0]!.via_recovery], [1, a.deviceId, false]);

  // Com código já cadastrado, sem currentAuth: recusado (o reset foi zerado).
  assert.equal((await putRecovery(env, a, newRecovery())).status, 403);
  assert.equal((await putRecovery(env, b, newRecovery())).status, 403);
});

test('PUT com currentAuth: troca, aposenta o antigo no diário e grava recovery-changed; errado, igual ou sem código => recusado', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const r2 = newRecovery();

  assert.equal((await putRecovery(env, a, r2, randomBytes(32))).json?.error, 'recovery_auth_required');
  assert.equal((await putRecovery(env, a, r1, r1.auth)).status, 400, 'mesmo hash: recusado');
  const before = journalLines().length;
  assert.equal((await putRecovery(env, a, r2, r1.auth)).status, 204);
  assert.equal(Buffer.from((await condo(a.condoId)).recovery_auth_hash!).toString('hex'), r2.authHash.toString('hex'));
  assert.deepEqual(intents(before, 'recovery-set').map((l) => l.hash), [r2.authHash.toString('hex')]);
  assert.deepEqual(intents(before, 'recovery-retired').map((l) => [l.condo, l.hash]), [[a.condoId, r1.authHash.toString('hex')]]);
  assert.equal((await events(a.condoId, 'recovery-changed')).length, 1);
  // O código antigo deixou de valer.
  assert.equal((await putRecovery(env, a, newRecovery(), r1.auth)).status, 403);

  // Condomínio sem código: currentAuth não vale.
  const x = await env.enroll();
  assert.equal((await putRecovery(env, x, newRecovery(), randomBytes(32))).status, 403);
  // Entrada: blob acima de 512 B e hash de tamanho errado.
  const bad = await env.call('PUT', '/v1/condo/recovery', { token: x.token, body: { authHash: b64(randomBytes(32)), blob: b64(randomBytes(513)) } });
  assert.equal(bad.status, 400);
  assert.equal((await env.call('PUT', '/v1/condo/recovery', { token: x.token, body: { authHash: 'x', blob: b64(randomBytes(10)) } })).status, 400);
  // Hash já usado por outro condomínio: 400, sem vazar qual.
  assert.equal((await putRecovery(env, x, { ...newRecovery(), authHash: r2.authHash })).status, 400);
});

test('claim por código: aparelho ativo, código consumido, via_recovery, diário e reset_device', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const before = journalLines().length;
  const { res, t } = await claim(r1.auth);
  assert.equal(res.status, 200);
  const cond = (await env.db.query<{ epoch: string; key_id: Uint8Array }>('SELECT epoch, key_id FROM condos WHERE id = $1', [a.condoId])).rows[0]!;
  assert.deepEqual(
    { condoId: res.json!.condoId, epoch: res.json!.epoch, keyId: res.json!.keyId, blob: res.json!.blob },
    { condoId: a.condoId, epoch: cond.epoch, keyId: Buffer.from(cond.key_id).toString('base64'), blob: b64(r1.blob) },
  );
  const newDevice = res.json!.deviceId as string;
  assert.equal((await env.call('GET', '/v1/devices', { token: t.token })).status, 200, 'já ativo');
  const c = await condo(a.condoId);
  assert.deepEqual([c.recovery_auth_hash, c.recovery_blob, c.recovery_reset_device], [null, null, newDevice]);
  const added = (await events(a.condoId, 'device-added')).filter((e) => e.target_device === newDevice);
  assert.deepEqual(added.map((e) => e.via_recovery), [true]);
  assert.equal((await events(a.condoId, 'recovery-used'))[0]!.via_recovery, true);
  assert.deepEqual(intents(before, 'recovery-retired').map((l) => l.hash), [r1.authHash.toString('hex')]);

  // Código usado deixa de valer.
  assert.equal((await claim(r1.auth)).res.status, 404);
  assert.equal((await claim(randomBytes(32))).res.status, 404);
  // O aparelho novo cadastra o código novo sem currentAuth (é o recovery_reset_device) e gera recovery-set.
  const r2 = newRecovery();
  const set = journalLines().length;
  assert.equal((await putRecovery(env, { condoId: a.condoId, deviceId: newDevice, token: t.token }, r2)).status, 204);
  assert.equal(intents(set, 'recovery-set').length, 1);
  assert.equal((await putRecovery(env, a, newRecovery())).status, 403, 'o criador já não é o reset_device');
});

test('claim por código não conta no limite diário de adição (nem é barrado por ele)', async () => {
  const a = await env.enroll();
  for (let i = 0; i < 4; i++) await env.db.query(`INSERT INTO security_events (condo_id, type) VALUES ($1, 'device-added')`, [a.condoId]); // 5 hoje
  const p = await env.addDevice(a.condoId, { pending: true });
  assert.ok(p.deviceId);
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  assert.equal((await claim(r1.auth)).res.status, 200, 'mesmo com 5 adições e pendente');
  // E o claim por código também não consumiu saldo: continua 5 (o evento dele é via_recovery).
  const counted = (await events(a.condoId, 'device-added')).filter((e) => !e.via_recovery);
  assert.equal(counted.length, 5);
});

test('claim: token já usado => 400 e o código NÃO é consumido; entrada inválida => 400', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const used = newToken();
  await env.db.query('INSERT INTO devices (id, condo_id, token_hash) VALUES ($1, $2, $3)', [randomUUID(), a.condoId, used.hash]);
  assert.equal((await claim(r1.auth, used)).res.status, 400);
  assert.equal((await claim(r1.auth)).res.status, 200);
  assert.equal((await env.call('POST', '/v1/recovery/claim', { body: { auth: 'x', tokenHash: 'y' } })).status, 400);
});

test('revogação por código ignora o limite diário, grava via_recovery e token-revoked e não consome o código', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const ds = [await env.addDevice(a.condoId), await env.addDevice(a.condoId), await env.addDevice(a.condoId), await env.addDevice(a.condoId)];
  assert.equal((await env.call('DELETE', `/v1/devices/${ds[0]!.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.call('DELETE', `/v1/devices/${ds[1]!.deviceId}`, { token: a.token })).status, 204);
  const limited = await env.call('DELETE', `/v1/devices/${ds[2]!.deviceId}`, { token: a.token });
  assert.deepEqual([limited.status, limited.json?.error], [429, 'revoke_limit']);

  const before = journalLines().length;
  assert.equal((await revoke(r1.auth, ds[2]!.deviceId)).status, 204);
  assert.equal((await revoke(r1.auth, ds[3]!.deviceId)).status, 204);
  assert.equal((await revoke(r1.auth, ds[3]!.deviceId)).status, 204, 'idempotente');
  const rev = (await events(a.condoId, 'device-revoked')).filter((e) => e.via_recovery);
  assert.deepEqual(rev.map((e) => e.target_device), [ds[2]!.deviceId, ds[3]!.deviceId]);
  assert.ok(rev.every((e) => e.actor_device === null));
  assert.deepEqual(intents(before, 'token-revoked').map((l) => l.reason), ['revoked', 'revoked']);
  const row = (await env.db.query<{ revoked_reason: string }>('SELECT revoked_reason FROM devices WHERE id = $1', [ds[2]!.deviceId])).rows[0]!;
  assert.equal(row.revoked_reason, 'revoked');
  assert.equal((await env.call('GET', '/v1/devices', { token: ds[2]!.token })).json?.reason, 'revoked');
  // Não consome o código, e não mexeu no saldo de revogações sem código (continua em 2).
  assert.ok((await condo(a.condoId)).recovery_auth_hash);
  assert.equal((await events(a.condoId, 'device-revoked')).filter((e) => !e.via_recovery).length, 2);

  // 404: código errado, aparelho de outro condomínio, aparelho inexistente, id inválido.
  const other = await env.enroll();
  assert.equal((await revoke(randomBytes(32), ds[0]!.deviceId)).status, 404);
  assert.equal((await revoke(r1.auth, other.deviceId)).status, 404);
  assert.equal((await revoke(r1.auth, randomUUID())).status, 404);
  assert.equal((await revoke(r1.auth, 'xyz')).status, 400);
});

test('rate limit por IP agregado, 1 h: claim e revogação por código dividem o saldo (5 por padrão)', async () => {
  const e = await makeEnv({ recoveryPerHour: 3 });
  try {
    const call = (path: string) => e.call('POST', path, { body: { auth: b64(randomBytes(32)), tokenHash: newToken().hashB64, deviceId: randomUUID() } });
    const codes = [(await call('/v1/recovery/claim')).status, (await call('/v1/recovery/revoke')).status, (await call('/v1/recovery/claim')).status];
    assert.deepEqual(codes, [404, 404, 404]);
    const r = await call('/v1/recovery/revoke');
    assert.deepEqual([r.status, r.json?.error], [429, 'rate_limited']);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally {
    await e.close();
  }
});

test('CLI reset-recovery: aposenta o código, indica o aparelho; revogado ou de outro condomínio => 404', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const b: Account = await env.addDevice(a.condoId);
  const before = journalLines().length;
  await resetRecovery(env.db, env.journal, a.condoId, b.deviceId);
  const c = await condo(a.condoId);
  assert.deepEqual([c.recovery_auth_hash, c.recovery_blob, c.recovery_reset_device], [null, null, b.deviceId]);
  assert.deepEqual(intents(before, 'recovery-retired').map((l) => l.hash), [r1.authHash.toString('hex')]);
  const ev = (await events(a.condoId, 'recovery-reset'))[0]!;
  assert.deepEqual([ev.target_device, ev.via_recovery], [b.deviceId, false]);
  assert.equal((await claim(r1.auth)).res.status, 404, 'código aposentado');
  assert.equal((await putRecovery(env, a, newRecovery())).status, 403);
  assert.equal((await putRecovery(env, b, newRecovery())).status, 204);

  // Sem código vigente: nada no diário; aparelho revogado: só a CLI reabre, apontando outro.
  const n = journalLines().length;
  const dead = await env.addDevice(a.condoId);
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'revoked' WHERE id = $1`, [dead.deviceId]);
  await assert.rejects(resetRecovery(env.db, env.journal, a.condoId, dead.deviceId), (e: unknown) => e instanceof HttpError && e.status === 404);
  const other = await env.enroll();
  await assert.rejects(resetRecovery(env.db, env.journal, a.condoId, other.deviceId), (e: unknown) => e instanceof HttpError && e.status === 404);
  assert.equal(journalLines().length, n);
  await resetRecovery(env.db, env.journal, a.condoId, a.deviceId);
  await resetRecovery(env.db, env.journal, a.condoId, a.deviceId); // sem código vigente: ok
  assert.equal(intents(n, 'recovery-retired').length, 1, 'só o código da troca do b');
});

test('CLI: createCondoCode só para condomínio que existe', async () => {
  const a = await env.enroll();
  const code = await createCondoCode(env.db, 'reenroll', a.condoId);
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  const row = (await env.db.query<{ purpose: string; condo_id: string; used: boolean }>('SELECT purpose, condo_id, used FROM cli_codes WHERE condo_id = $1', [a.condoId])).rows[0]!;
  assert.deepEqual([row.purpose, row.used], ['reenroll', false]);
  await assert.rejects(createCondoCode(env.db, 'rotation', randomUUID()), (e: unknown) => e instanceof HttpError && e.status === 404);
  await assert.rejects(createCondoCode(env.db, 'rotation', 'x'), (e: unknown) => e instanceof HttpError && e.status === 400);
});
