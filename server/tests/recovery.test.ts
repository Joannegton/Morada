import { RECOVERY_OPEN_PER_DAY } from '../src/recovery.ts';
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
      'SELECT recovery_auth_hash, recovery_blob, recovery_reset_device FROM sync_condos WHERE id = $1',
      [id],
    )
  ).rows[0]!;

const claim = (auth: Buffer, t = newToken(), next = newRecovery()) =>
  env.call('POST', '/v1/recovery/claim', { body: { auth: b64(auth), tokenHash: t.hashB64, newAuthHash: b64(next.authHash), newBlob: b64(next.blob) } }).then((res) => ({ res, t, next }));
const revoke = (auth: Buffer, deviceId: string) => env.call('POST', '/v1/recovery/revoke', { body: { auth: b64(auth), deviceId } });

test('PUT sem currentAuth: só o recovery_reset_device e só sem código; grava, zera o reset e registra diário e evento', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const r1 = newRecovery();
  // Outro aparelho ativo, mas não o `recovery_reset_device`: recusado.
  const denied = await putRecovery(env, b, r1);
  assert.deepEqual([denied.status, denied.json?.error], [403, 'recovery_not_reset_device']);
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
  assert.equal((await putRecovery(env, a, { ...r1, blob: randomBytes(120) }, r1.auth)).status, 400, 'mesmo hash com outro blob: recusado');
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
  const { res, t, next } = await claim(r1.auth);
  assert.equal(res.status, 200);
  const cond = (await env.db.query<{ epoch: string; key_id: Uint8Array }>('SELECT epoch, key_id FROM sync_condos WHERE id = $1', [a.condoId])).rows[0]!;
  assert.deepEqual(
    { condoId: res.json!.condoId, epoch: res.json!.epoch, keyId: res.json!.keyId },
    { condoId: a.condoId, epoch: cond.epoch, keyId: Buffer.from(cond.key_id).toString('base64') },
  );
  const newDevice = res.json!.deviceId as string;
  assert.equal((await env.call('GET', '/v1/devices', { token: t.token })).status, 200, 'já ativo');
  const c = await condo(a.condoId);
  // R′ entra no lugar do vigente JÁ COM o blob (nunca há hash sem blob) e o servidor já diz `hasRecovery`.
  assert.deepEqual(
    [Buffer.from(c.recovery_auth_hash!).toString('hex'), Buffer.from(c.recovery_blob!).toString('hex'), c.recovery_reset_device],
    [next.authHash.toString('hex'), next.blob.toString('hex'), null],
  );
  assert.equal((await env.call('GET', '/v1/devices', { token: t.token })).json?.hasRecovery, true);
  const added = (await events(a.condoId, 'device-added')).filter((e) => e.target_device === newDevice);
  assert.deepEqual(added.map((e) => e.via_recovery), [true]);
  assert.equal((await events(a.condoId, 'recovery-used'))[0]!.via_recovery, true);
  assert.deepEqual((await events(a.condoId, 'recovery-created')).filter((e) => e.actor_device === newDevice).map((e) => e.via_recovery), [false]);
  assert.deepEqual(intents(before, 'recovery-retired').map((l) => l.hash), [r1.authHash.toString('hex')]);
  assert.deepEqual(intents(before, 'recovery-set').map((l) => [l.hash, l.blob]), [[next.authHash.toString('hex'), b64(next.blob)]]);

  // Código usado deixa de valer.
  assert.equal((await claim(r1.auth)).res.status, 404);
  assert.equal((await claim(randomBytes(32))).res.status, 404);
  // O código novo já abre.
  const open = await env.call('POST', '/v1/recovery/open', { body: { auth: b64(next.auth) } });
  assert.deepEqual([open.status, open.json?.blob], [200, b64(next.blob)]);
});

test('open: devolve o blob sem consumir nada, sem aparelho e sem diário; grava só o evento recovery-opened; código errado é 404', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const devs = async () => (await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1', [a.condoId])).rows.length;
  const before = { j: journalLines().length, d: await devs(), e: (await env.db.query('SELECT 1 FROM security_events WHERE condo_id = $1', [a.condoId])).rows.length };
  for (let i = 0; i < 2; i++) {
    const res = await env.call('POST', '/v1/recovery/open', { body: { auth: b64(r1.auth) } });
    assert.equal(res.status, 200);
    assert.deepEqual([res.json!.condoId, res.json!.blob], [a.condoId, b64(r1.blob)]);
    assert.ok(res.json!.epoch !== undefined);
  }
  // Sem diário, sem aparelho; um evento `recovery-opened` por abertura bem-sucedida (via código, sem ator).
  assert.deepEqual({ j: journalLines().length, d: await devs(), e: (await env.db.query('SELECT 1 FROM security_events WHERE condo_id = $1', [a.condoId])).rows.length }, { ...before, e: before.e + 2 });
  const opened = await events(a.condoId, 'recovery-opened');
  assert.deepEqual(opened.map((e) => [e.via_recovery, e.actor_device, e.target_device]), [[true, null, null], [true, null, null]]);
  assert.equal((await env.call('POST', '/v1/recovery/open', { body: { auth: b64(randomBytes(32)) } })).status, 404);
  assert.equal((await events(a.condoId, 'recovery-opened')).length, 2, 'tentativa errada não grava');
  assert.equal((await env.call('POST', '/v1/recovery/open', { body: { auth: 'x' } })).status, 400);
  assert.equal((await claim(r1.auth)).res.status, 200, 'o código seguia valendo');
});

test('claim idempotente: a resposta se perdeu, repetir o mesmo pedido dá o mesmo sucesso, sem diário nem evento', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const t = newToken();
  const next = newRecovery();
  const first = await claim(r1.auth, t, next);
  assert.equal(first.res.status, 200);
  const j = journalLines().length;
  const used = (await events(a.condoId, 'recovery-used')).length;
  const again = await claim(r1.auth, t, next);
  assert.equal(again.res.status, 200);
  assert.deepEqual(again.res.json, first.res.json);
  assert.equal(journalLines().length, j);
  assert.equal((await events(a.condoId, 'recovery-used')).length, used);
  // Outro token, ou outro blob, com o código já consumido: 404.
  assert.equal((await claim(r1.auth, newToken(), next)).res.status, 404);
  assert.equal((await claim(r1.auth, t, { ...next, blob: randomBytes(99) })).res.status, 404);
  // Aparelho removido: a repetição deixa de valer.
  assert.equal((await env.call('DELETE', '/v1/devices/me', { token: t.token })).status, 204);
  assert.equal((await claim(r1.auth, t, next)).res.status, 404);
});

test('PUT sem código atual, sem código e fora do reset: recovery_not_reset_device', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const denied = await putRecovery(env, b, newRecovery());
  assert.deepEqual([denied.status, denied.json?.error], [403, 'recovery_not_reset_device']);
  const ok = newRecovery();
  assert.equal((await putRecovery(env, a, ok)).status, 204);
  // Com código e sem currentAuth: é outro erro.
  assert.equal((await putRecovery(env, b, newRecovery())).json?.error, 'recovery_auth_required');
  // Troca: a resposta perdida e repetida com o código ANTIGO ainda dá 204 (idempotência vem antes da prova).
  const r2 = newRecovery();
  assert.equal((await putRecovery(env, a, r2, ok.auth)).status, 204);
  assert.equal((await putRecovery(env, a, r2, ok.auth)).status, 204);
  assert.equal((await events(a.condoId, 'recovery-changed')).length, 1);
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
  // `newAuthHash` é obrigatório e não pode ser o do próprio código.
  const b2 = await env.enroll();
  const r3 = newRecovery();
  await putRecovery(env, b2, r3);
  const t3 = newToken();
  assert.equal((await env.call('POST', '/v1/recovery/claim', { body: { auth: b64(r3.auth), tokenHash: t3.hashB64 } })).status, 400);
  assert.equal((await env.call('POST', '/v1/recovery/claim', { body: { auth: b64(r3.auth), tokenHash: t3.hashB64, newAuthHash: b64(r3.authHash), newBlob: b64(r3.blob) } })).status, 400);
  assert.equal((await env.call('POST', '/v1/recovery/claim', { body: { auth: b64(r3.auth), tokenHash: t3.hashB64, newAuthHash: b64(randomBytes(32)) } })).status, 400, 'sem newBlob');
  assert.ok((await condo(b2.condoId)).recovery_auth_hash, 'nada foi consumido');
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

test('rate limit por IP, 1 h: open, claim e revogação têm contadores separados', async () => {
  const e = await makeEnv({ recoveryPerHour: 3 });
  try {
    const call = (path: string) => e.call('POST', path, { body: { auth: b64(randomBytes(32)), tokenHash: newToken().hashB64, newAuthHash: b64(randomBytes(32)), newBlob: b64(randomBytes(40)), deviceId: randomUUID() } });
    const codes = [(await call('/v1/recovery/claim')).status, (await call('/v1/recovery/claim')).status, (await call('/v1/recovery/claim')).status];
    assert.deepEqual(codes, [404, 404, 404]);
    const r = await call('/v1/recovery/claim');
    assert.deepEqual([r.status, r.json?.error], [429, 'rate_limited']);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    // Claim esgotado não bloqueia revogação nem open (cada um com o seu saldo; open: 2x, 6 aqui).
    assert.equal((await call('/v1/recovery/revoke')).status, 404);
    for (let i = 0; i < 6; i++) assert.equal((await call('/v1/recovery/open')).status, 404);
    assert.equal((await call('/v1/recovery/open')).status, 429);
    assert.equal((await call('/v1/recovery/revoke')).status, 404);
  } finally {
    await e.close();
  }
});

test('open: limite por condomínio por dia, além do limite por IP', async () => {
  const e = await makeEnv({ recoveryPerHour: 100 });
  try {
    const a = await e.enroll();
    const r = newRecovery();
    await putRecovery(e, a, r);
    for (let i = 0; i < RECOVERY_OPEN_PER_DAY; i++) assert.equal((await e.call('POST', '/v1/recovery/open', { body: { auth: b64(r.auth) } })).status, 200);
    const over = await e.call('POST', '/v1/recovery/open', { body: { auth: b64(r.auth) } });
    assert.deepEqual([over.status, over.json?.error], [429, 'rate_limited']);
    const n = (await e.db.query(`SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'recovery-opened'`, [a.condoId])).rows.length;
    assert.equal(n, RECOVERY_OPEN_PER_DAY);
    // O claim segue valendo (limite do open não bloqueia o uso real).
    const t = newToken();
    const next = newRecovery();
    assert.equal((await e.call('POST', '/v1/recovery/claim', { body: { auth: b64(r.auth), tokenHash: t.hashB64, newAuthHash: b64(next.authHash), newBlob: b64(next.blob) } })).status, 200);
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

test('GET /v1/security-events: eventos do condomínio em ordem, com paginação por `since`, só do próprio condomínio', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const other = await env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(env, a, r1)).status, 204);
  assert.equal((await env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);

  const all = await env.call('GET', '/v1/security-events', { token: a.token });
  assert.equal(all.status, 200);
  const list = all.json!.events as { id: number; type: string; viaRecovery: boolean; actorDevice: string | null; targetDevice: string | null; on: string }[];
  const types = list.map((e) => e.type);
  assert.deepEqual(types.filter((t) => t !== 'device-added'), ['device-revoked', 'recovery-created']); // mais novos primeiro
  assert.ok(list.every((e, i) => i === 0 || e.id < list[i - 1]!.id));
  assert.match(list[0]!.on, /^\d{4}-\d{2}-\d{2}$/);
  const revoked = list.find((e) => e.type === 'device-revoked')!;
  assert.deepEqual([revoked.viaRecovery, revoked.actorDevice, revoked.targetDevice], [false, a.deviceId, b.deviceId]);
  assert.equal(typeof all.json!.jseq, 'number');

  const page = await env.call('GET', `/v1/security-events?before=${list[1]!.id}`, { token: a.token });
  assert.deepEqual((page.json!.events as { id: number }[]).map((e) => e.id), list.slice(2).map((e) => e.id));
  assert.equal((await env.call('GET', '/v1/security-events?before=abc', { token: a.token })).status, 400);
  assert.equal((await env.call('GET', '/v1/devices', { token: a.token })).json?.hasRecovery, true);
  assert.equal((await env.call('GET', '/v1/security-events')).status, 401);
  // Outro condomínio não enxerga estes.
  const mine = await env.call('GET', '/v1/security-events', { token: other.token });
  assert.deepEqual((mine.json!.events as { type: string }[]).map((e) => e.type), ['device-added']);
});
