import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createCondoCode } from '../src/admin.ts';
import { HttpError } from '../src/app.ts';
import { createCliCode } from '../src/codes.ts';
import { assertRevokeLimit } from '../src/limits.ts';
import { LIVE_MIN_BYTES } from '../src/sync.ts';
import { makeEnv, newToken, type Account, type Env } from './helpers/env.ts';
import { b64, createPairing, keyIdOf, newRecovery, postRotation, putRecovery } from './helpers/flows.ts';

let env: Env;
before(async () => {
  env = await makeEnv({ reenrollPerHour: 100_000 });
});
after(() => env.close());

const journalLines = (): Record<string, unknown>[] =>
  readFileSync(env.journalPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const intents = (from: number): Record<string, unknown>[] => journalLines().slice(from).filter((l) => l.phase === 'intent');
const events = async (condoId: string, type?: string) =>
  (
    await env.db.query<{ type: string; via_recovery: boolean; actor_device: string | null; target_device: string | null }>(
      `SELECT type, via_recovery, actor_device, target_device FROM security_events WHERE condo_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY id`,
      type ? [condoId, type] : [condoId],
    )
  ).rows;
const condoRow = async (id: string) =>
  (
    await env.db.query<{ epoch: string; key_id: Uint8Array; last_rotation_id: string | null; bytes_used: string; records_count: string; gc_rev: string; rev: string; recovery_auth_hash: Uint8Array | null; recovery_reset_device: string | null }>(
      'SELECT epoch, key_id, last_rotation_id, bytes_used::text, records_count::text, gc_rev::text, rev::text, recovery_auth_hash, recovery_reset_device FROM sync_condos WHERE id = $1',
      [id],
    )
  ).rows[0]!;
const hex = (u: Uint8Array | null): string | null => (u ? Buffer.from(u).toString('hex') : null);

/** Condomínio com código de recuperação, dados e mais dois aparelhos. */
async function setup() {
  const a = await env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(env, a, r1)).status, 204);
  const b = await env.addDevice(a.condoId);
  const c = await env.addDevice(a.condoId);
  const keyId = await keyIdOf(env, a.condoId);
  const push = await env.call('POST', '/v1/sync/push', {
    token: a.token,
    headers: { 'X-Key-Id': b64(keyId) },
    body: { changes: [1, 2, 3].map(() => ({ rid: randomBytes(16).toString('hex'), baseRev: 0, blob: randomBytes(LIVE_MIN_BYTES).toString('base64') })) },
  });
  assert.equal(push.status, 200);
  return { a, b, c, r1, keyId };
}

test('rotação: sem o código atual (ausente, errado, outro formato) => 403 e nada muda', async () => {
  const { a, keyId, r1 } = await setup();
  const before = await condoRow(a.condoId);
  for (const proof of ['AAAA', b64(randomBytes(32)), b64(randomBytes(31)), 'x'.repeat(65)]) {
    const r = await postRotation(env, a, { keyId, recoveryAuth: proof });
    assert.ok([400, 403].includes(r.status), proof);
    if (r.status === 403) assert.equal(r.json?.error, 'recovery_auth_required');
  }
  const noProof = await env.call('POST', '/v1/rotation', {
    token: a.token,
    headers: { 'X-Key-Id': b64(keyId) },
    body: { rotationId: randomUUID(), newKeyId: b64(randomBytes(16)), newRecoveryAuthHash: b64(randomBytes(32)), newRecoveryBlob: b64(randomBytes(50)) },
  });
  assert.equal(noProof.status, 400);
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: b64(randomBytes(32)) })).status, 403);
  assert.deepEqual(await condoRow(a.condoId), before);
  assert.equal((await env.db.query('SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).rows.length, 3);
  assert.equal((await events(a.condoId, 'key-rotated')).length, 0);
  // Um código `rotation` da CLI não vale quando o condomínio já tem código de recuperação.
  const cli = await createCliCode(env.db, 'rotation', a.condoId);
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: cli })).status, 403);
  // A CLI nem gera o código `rotation` para condomínio que tem código de recuperação.
  await assert.rejects(createCondoCode(env.db, 'rotation', a.condoId), (e: unknown) => e instanceof HttpError && e.status === 409);
  // Com o certo, passa.
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) })).status, 200);
});

test('rotação: troca chave, epoch e código; apaga records e pairings; revoga os outros; diário e eventos', async () => {
  const { a, b, c, r1, keyId } = await setup();
  const pairing = await createPairing(env, a);
  assert.equal(pairing.res.status, 201);
  const pend = await env.addDevice(a.condoId, { pending: true });
  const before = await condoRow(a.condoId);
  assert.equal(before.records_count, '3');
  assert.ok(Number(before.bytes_used) > 0);
  const n = journalLines().length;

  const r = await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) });
  assert.equal(r.status, 200);
  assert.notEqual(r.json!.epoch, before.epoch);
  assert.equal(r.headers.get('x-epoch'), r.json!.epoch);
  const after = await condoRow(a.condoId);
  assert.deepEqual(
    [after.epoch, hex(after.key_id), after.last_rotation_id, after.bytes_used, after.records_count, after.gc_rev, after.rev, hex(after.recovery_auth_hash), after.recovery_reset_device],
    [r.json!.epoch, r.newKeyId.toString('hex'), r.rotationId, '0', '0', '0', before.rev, r.next.authHash.toString('hex'), null],
  );
  assert.equal((await env.db.query('SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).rows.length, 0);
  assert.equal((await env.db.query('SELECT 1 FROM pairings WHERE condo_id = $1', [a.condoId])).rows.length, 0, 'pairings ativos somem');

  // Outros aparelhos (inclusive o pendente): 403 revoked key-rotated; o que rotacionou segue ativo.
  for (const d of [b, c, pend]) {
    const g = await env.call('GET', '/v1/devices', { token: d.token });
    assert.deepEqual([g.status, g.json?.error, g.json?.reason], [403, 'revoked', 'key-rotated']);
  }
  assert.equal((await env.call('GET', '/v1/devices', { token: a.token })).status, 200);
  // As revogações da rotação são via_recovery e não contam no limite (R6).
  const rev = await events(a.condoId, 'device-revoked');
  assert.equal(rev.length, 3);
  assert.ok(rev.every((e) => e.via_recovery && e.actor_device === a.deviceId));
  await env.db.transaction((tx) => assertRevokeLimit(tx, a.condoId));
  const d = await env.addDevice(a.condoId);
  assert.equal((await env.call('DELETE', `/v1/devices/${d.deviceId}`, { token: a.token })).status, 204, 'nenhum 429 revoke_limit');
  // Eventos do condomínio.
  assert.equal((await events(a.condoId, 'key-rotated')).length, 1);
  assert.equal((await events(a.condoId, 'recovery-changed')).length, 1);

  // Diário: key-id, recovery-retired, recovery-set e um token-revoked por aparelho (key-rotated), no mesmo tx.
  const lines = intents(n).slice(0, 6);
  assert.deepEqual(
    lines.map((l) => l.t),
    ['key-id', 'recovery-retired', 'recovery-set', 'token-revoked', 'token-revoked', 'token-revoked'],
  );
  assert.deepEqual([lines[0]!.keyId, lines[0]!.rotationId], [r.newKeyId.toString('hex'), r.rotationId]);
  assert.equal(lines[1]!.hash, r1.authHash.toString('hex'));
  assert.deepEqual([lines[2]!.hash, lines[2]!.blob], [r.next.authHash.toString('hex'), b64(r.next.blob)]);
  assert.ok(lines.slice(3).every((l) => l.reason === 'key-rotated'));
  assert.equal(new Set(lines.map((l) => l.tx)).size, 1);
  assert.ok(journalLines().some((l) => l.phase === 'commit' && l.tx === lines[0]!.tx));

  // O código novo vale e o antigo não.
  assert.equal((await putRecovery(env, a, newRecovery(), r1.auth)).status, 403);
  assert.equal((await putRecovery(env, a, newRecovery(), r.next.auth)).status, 204);
  // O aparelho que rotacionou já usa a chave nova no sync.
  assert.equal((await env.call('GET', '/v1/sync/pull?since=0&full=1', { token: a.token, headers: { 'X-Key-Id': b64(r.newKeyId) } })).status, 200);
});

test('rotação: rotationId novo com X-Key-Id antigo/ausente => 409 key_mismatch / 400; mesmo rotationId => 200 com o mesmo epoch', async () => {
  const { a, r1, keyId } = await setup();
  const stale = await postRotation(env, a, { keyId: randomBytes(16), recoveryAuth: b64(r1.auth) });
  assert.deepEqual([stale.status, stale.json?.error], [409, 'key_mismatch']);
  assert.equal(typeof stale.json?.epoch, 'string');
  assert.equal((await condoRow(a.condoId)).last_rotation_id, null);
  const noHeader = await env.call('POST', '/v1/rotation', {
    token: a.token,
    body: { rotationId: randomUUID(), newKeyId: b64(randomBytes(16)), recoveryAuth: b64(r1.auth), newRecoveryAuthHash: b64(randomBytes(32)), newRecoveryBlob: b64(randomBytes(40)) },
  });
  assert.equal(noHeader.status, 400);

  const first = await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) });
  assert.equal(first.status, 200);
  const n = journalLines().length;
  const ev = (await events(a.condoId)).length;
  // Repetição (queda entre o envio e o 200): o aparelho ainda manda a chave ANTIGA e o código já trocado.
  const again = await postRotation(env, a, { rotationId: first.rotationId, keyId, recoveryAuth: b64(r1.auth), newKeyId: first.newKeyId, next: first.next });
  assert.equal(again.status, 200);
  assert.equal(again.json!.epoch, first.json!.epoch);
  assert.equal(journalLines().length, n, 'nada refeito: diário igual');
  assert.equal((await events(a.condoId)).length, ev);
  assert.equal((await condoRow(a.condoId)).epoch, first.json!.epoch);

  // Mesmo rotationId com outro newKeyId: conflito (não é a repetição de uma rotação aplicada).
  const clash = await postRotation(env, a, { rotationId: first.rotationId, keyId, recoveryAuth: b64(r1.auth), newKeyId: randomBytes(16), next: first.next });
  assert.deepEqual([clash.status, clash.json?.error], [409, 'rotation_conflict']);
  assert.equal(journalLines().length, n);

  // Outro rotationId com a chave antiga: 409 key_mismatch (já trocada).
  const late = await postRotation(env, a, { keyId, recoveryAuth: b64(first.next.auth) });
  assert.deepEqual([late.status, late.json?.error], [409, 'key_mismatch']);
  assert.equal(late.json?.epoch, first.json!.epoch);
  // Com a chave certa, newKeyId igual ao atual: 409 rotation_conflict.
  const same = await postRotation(env, a, { keyId: first.newKeyId, newKeyId: first.newKeyId, recoveryAuth: b64(first.next.auth) });
  assert.deepEqual([same.status, same.json?.error], [409, 'rotation_conflict']);
});

test('GET /v1/rotation/:id: só a rotação vigente; a anterior à última (superada) e a nunca aplicada dão 404', async () => {
  const { a, r1, keyId } = await setup();
  const one = await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) });
  const g1 = await env.call('GET', `/v1/rotation/${one.rotationId}`, { token: a.token });
  assert.deepEqual([g1.status, g1.json?.epoch], [200, one.json!.epoch]);
  assert.equal((await env.call('GET', `/v1/rotation/${randomUUID()}`, { token: a.token })).status, 404);
  assert.equal((await env.call('GET', '/v1/rotation/xyz', { token: a.token })).status, 404);

  const two = await postRotation(env, a, { keyId: one.newKeyId, recoveryAuth: b64(one.next.auth) });
  assert.equal(two.status, 200);
  assert.equal((await env.call('GET', `/v1/rotation/${one.rotationId}`, { token: a.token })).status, 404, 'superada');
  assert.equal((await env.call('GET', `/v1/rotation/${two.rotationId}`, { token: a.token })).status, 200);
  // Outro condomínio não enxerga.
  const x = await env.enroll();
  assert.equal((await env.call('GET', `/v1/rotation/${two.rotationId}`, { token: x.token })).status, 404);
});

test('rotação sem código de recuperação: só com o código `rotation` da CLI, de uso único e do próprio condomínio', async () => {
  const a = await env.enroll();
  const other = await env.enroll();
  const keyId = await keyIdOf(env, a.condoId);
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: b64(randomBytes(32)) })).status, 403);
  const foreign = await createCondoCode(env.db, 'rotation', other.condoId);
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: foreign })).status, 403);
  const reenrollCode = await createCondoCode(env.db, 'reenroll', a.condoId);
  assert.equal((await postRotation(env, a, { keyId, recoveryAuth: reenrollCode })).status, 403, 'finalidade errada');
  const code = await createCondoCode(env.db, 'rotation', a.condoId);
  const n = journalLines().length;
  const ok = await postRotation(env, a, { keyId, recoveryAuth: code });
  assert.equal(ok.status, 200);
  assert.deepEqual(intents(n).map((l) => l.t), ['key-id', 'recovery-set'], 'não havia código a aposentar');
  assert.equal((await events(a.condoId, 'recovery-created')).length, 1);
  // Consumido: não serve de novo (nem ao rotacionar outra vez; agora há código de recuperação).
  assert.equal((await postRotation(env, a, { keyId: ok.newKeyId, recoveryAuth: code })).status, 403);
  assert.equal(
    (await env.db.query<{ used: boolean }>('SELECT used FROM cli_codes WHERE purpose = $1 AND condo_id = $2', ['rotation', a.condoId])).rows[0]!.used,
    true,
  );
});

// --- Recadastro -------------------------------------------------------------------------------------------

const reenroll = (condoId: string, code: string, keyId: Buffer, t = newToken()) =>
  env.call('POST', `/v1/condos/${condoId}/reenroll`, { body: { code, keyId: b64(keyId), tokenHash: t.hashB64 } }).then((res) => ({ res, t }));

/** Simula o estado de depois de uma restauração: todos os aparelhos revogados com `restore`. */
async function restored() {
  const s = await setup();
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1`, [s.a.condoId]);
  return s;
}

test('reenroll com aparelho ativo (ou pendente) => 409 devices_active sem tocar em cli_codes; código inválido => 404 antes disso', async () => {
  const { a, keyId } = await setup();
  const code = await createCondoCode(env.db, 'reenroll', a.condoId);
  const ttl = (await env.db.query<{ h: number }>("SELECT extract(epoch FROM (expires_at - now())) / 3600 AS h FROM cli_codes WHERE condo_id = $1 AND purpose = 'reenroll'", [a.condoId])).rows[0]!;
  assert.ok(Number(ttl.h) > 1.9 && Number(ttl.h) <= 2, 'validade de 2 h');
  // Sem código válido não se descobre o estado do condomínio.
  assert.equal((await reenroll(a.condoId, 'AAAA-AAAA-AAAA-AAAA-AAAA', randomBytes(16))).res.status, 404);
  const before = await condoRow(a.condoId);
  const r = await reenroll(a.condoId, code, randomBytes(16));
  assert.deepEqual([r.res.status, r.res.json?.error], [409, 'devices_active']);
  assert.deepEqual(await condoRow(a.condoId), before);
  assert.equal((await env.db.query('SELECT 1 FROM cli_codes WHERE condo_id = $1 AND used', [a.condoId])).rows.length, 0, 'código intacto');
  assert.equal((await env.db.query('SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).rows.length, 3);
  // Só pendente também conta.
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1 AND NOT pending`, [a.condoId]);
  await env.addDevice(a.condoId, { pending: true });
  assert.equal((await reenroll(a.condoId, code, keyId)).res.status, 409);
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1 AND revoked_on IS NULL`, [a.condoId]);
  // O mesmo código ainda vale agora.
  assert.equal((await reenroll(a.condoId, code, keyId)).res.status, 201);
});

test('reenroll com keyId diferente: records apagados, contadores zerados, epoch novo, diário, evento; código de uso único', async () => {
  const { a, r1, keyId } = await restored();
  const code = await createCondoCode(env.db, 'reenroll', a.condoId);
  const before = await condoRow(a.condoId);
  assert.equal(before.records_count, '3');
  const newKey = randomBytes(16);
  const n = journalLines().length;
  const { res, t } = await reenroll(a.condoId, code, newKey);
  assert.equal(res.status, 201);
  const after = await condoRow(a.condoId);
  assert.equal(res.json!.epoch, after.epoch);
  assert.notEqual(after.epoch, before.epoch);
  assert.deepEqual(
    [hex(after.key_id), after.bytes_used, after.records_count, after.gc_rev, after.recovery_auth_hash, after.recovery_reset_device],
    [newKey.toString('hex'), '0', '0', '0', null, res.json!.deviceId],
  );
  assert.equal((await env.db.query('SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).rows.length, 0);
  assert.equal(after.rev, before.rev, 'rev nunca volta');
  const ev = (await events(a.condoId, 'condo-reenrolled'))[0]!;
  assert.deepEqual([ev.actor_device, ev.target_device, ev.via_recovery], [res.json!.deviceId, res.json!.deviceId, false]);
  // `condo-reenrolled` não conta como adição.
  assert.equal((await events(a.condoId, 'device-added')).length, 1);
  assert.deepEqual(
    intents(n).map((l) => [l.t, l.keyId ?? l.hash]),
    [['key-id', newKey.toString('hex')], ['recovery-retired', r1.authHash.toString('hex')]],
  );
  assert.equal(intents(n)[0]!.rotationId, undefined);

  // O aparelho novo é ativo, usa a chave nova e cadastra o código sem currentAuth (é o reset_device).
  assert.equal((await env.call('GET', '/v1/sync/pull?since=0&full=1', { token: t.token, headers: { 'X-Key-Id': b64(newKey) } })).status, 200);
  assert.equal((await env.call('GET', '/v1/sync/pull?since=0&full=1', { token: t.token, headers: { 'X-Key-Id': b64(keyId) } })).status, 409);
  const sec = newRecovery();
  assert.equal((await putRecovery(env, { condoId: a.condoId, deviceId: res.json!.deviceId as string, token: t.token }, sec)).status, 204);

  // Código consumido não serve de novo (nem com a chave igual), e o condomínio errado não aceita código de outro.
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1 AND revoked_on IS NULL`, [a.condoId]);
  assert.equal((await reenroll(a.condoId, code, newKey)).res.status, 404);
  const other = await env.enroll();
  assert.equal((await reenroll(other.condoId, await createCondoCode(env.db, 'reenroll', a.condoId), newKey)).res.status, 404);
  assert.equal((await reenroll(a.condoId, await createCliCode(env.db, 'rotation', a.condoId), newKey)).res.status, 404, 'finalidade errada');
});

test('reenroll com o mesmo keyId: records e epoch ficam; sem key-id no diário', async () => {
  const { a, keyId } = await restored();
  const code = await createCondoCode(env.db, 'reenroll', a.condoId);
  const before = await condoRow(a.condoId);
  const n = journalLines().length;
  const { res } = await reenroll(a.condoId, code, keyId);
  assert.equal(res.status, 201);
  const after = await condoRow(a.condoId);
  assert.deepEqual([after.epoch, after.records_count, hex(after.key_id)], [before.epoch, '3', hex(before.key_id)]);
  assert.equal(res.json!.epoch, before.epoch);
  assert.ok(!intents(n).some((l) => l.t === 'key-id'));
  assert.equal(after.recovery_reset_device, res.json!.deviceId);
});

test('reenroll: entrada inválida, condomínio inexistente, token já usado e rate limit', async () => {
  const { a, keyId } = await restored();
  const code = await createCondoCode(env.db, 'reenroll', a.condoId);
  const call = (id: string, body: unknown) => env.call('POST', `/v1/condos/${id}/reenroll`, { body });
  assert.equal((await call(a.condoId, { code, keyId: 'x', tokenHash: newToken().hashB64 })).status, 400);
  assert.equal((await call(a.condoId, { code: 5, keyId: b64(keyId), tokenHash: newToken().hashB64 })).status, 400);
  assert.equal((await call('xyz', { code, keyId: b64(keyId), tokenHash: newToken().hashB64 })).status, 404);
  assert.equal((await reenroll(randomUUID(), code, keyId)).res.status, 404);
  const used = newToken();
  await env.db.query('INSERT INTO devices (id, condo_id, token_hash, revoked_on, revoked_reason) VALUES ($1, $2, $3, current_date, $4)', [randomUUID(), a.condoId, used.hash, 'restore']);
  assert.equal((await reenroll(a.condoId, code, keyId, used)).res.status, 400);
  assert.equal((await reenroll(a.condoId, code, keyId)).res.status, 201, 'o código sobreviveu aos erros');

  const e = await makeEnv({ reenrollPerHour: 2 });
  try {
    const wrong = (): Promise<number> => e.call('POST', `/v1/condos/${randomUUID()}/reenroll`, { body: { code: 'AAAA', keyId: b64(keyId), tokenHash: newToken().hashB64 } }).then((r) => r.status);
    assert.deepEqual([await wrong(), await wrong(), await wrong()], [404, 404, 429]);
  } finally {
    await e.close();
  }
});

test('todo fluxo gera security_events: visão geral de um condomínio do cadastro ao recadastro', async () => {
  const a: Account = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const keyId = await keyIdOf(env, a.condoId);
  const rot = await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) });
  assert.equal(rot.status, 200);
  assert.equal((await condoRow(a.condoId)).last_rotation_id, rot.rotationId);
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1`, [a.condoId]);
  const { res } = await reenroll(a.condoId, await createCondoCode(env.db, 'reenroll', a.condoId), randomBytes(16));
  assert.equal(res.status, 201);
  assert.equal((await condoRow(a.condoId)).last_rotation_id, null, 'keyId novo zera last_rotation_id');
  assert.deepEqual(
    (await events(a.condoId)).map((e) => e.type),
    ['device-added', 'recovery-created', 'key-rotated', 'recovery-changed', 'condo-reenrolled'],
  );
});

test('gravar código de recuperação (PUT ou rotação) invalida os códigos `rotation` pendentes do condomínio', async () => {
  const a = await env.enroll();
  const code = await createCondoCode(env.db, 'rotation', a.condoId);
  const used = () => env.db.query<{ used: boolean }>("SELECT used FROM cli_codes WHERE condo_id = $1 AND purpose = 'rotation'", [a.condoId]).then((r) => r.rows.map((x) => x.used));
  assert.deepEqual(await used(), [false]);
  assert.equal((await putRecovery(env, a, newRecovery())).status, 204);
  assert.deepEqual(await used(), [true]);
  assert.equal((await postRotation(env, a, { keyId: await keyIdOf(env, a.condoId), recoveryAuth: code })).status, 403);

  // Rotação com código da CLI: o que sobrar de outros códigos `rotation` também morre.
  const b = await env.enroll();
  const c1 = await createCondoCode(env.db, 'rotation', b.condoId);
  const c2 = await createCondoCode(env.db, 'rotation', b.condoId);
  assert.equal((await postRotation(env, b, { keyId: await keyIdOf(env, b.condoId), recoveryAuth: c1 })).status, 200);
  assert.equal((await env.db.query('SELECT 1 FROM cli_codes WHERE condo_id = $1 AND purpose = $2 AND NOT used', [b.condoId, 'rotation'])).rows.length, 0);
  assert.equal((await postRotation(env, b, { keyId: await keyIdOf(env, b.condoId), recoveryAuth: c2 })).status, 403);
});

test('GET /v1/rotation/:id com token de aparelho revogado: 403 revoked (nunca 404), para o app não descartar M′ sozinho', async () => {
  const { a, b, r1, keyId } = await setup();
  const one = await postRotation(env, a, { keyId, recoveryAuth: b64(r1.auth) });
  assert.equal(one.status, 200);
  // B foi revogado pela rotação: a consulta dele dá 403 revoked key-rotated, não 404.
  const g = await env.call('GET', `/v1/rotation/${one.rotationId}`, { token: b.token });
  assert.deepEqual([g.status, g.json?.error, g.json?.reason], [403, 'revoked', 'key-rotated']);
  // Revogado à mão também.
  const c = await env.addDevice(a.condoId);
  assert.equal((await env.call('DELETE', `/v1/devices/${c.deviceId}`, { token: a.token, headers: { 'X-Key-Id': b64(one.newKeyId) } })).status, 204);
  const gc = await env.call('GET', `/v1/rotation/${one.rotationId}`, { token: c.token });
  assert.deepEqual([gc.status, gc.json?.error], [403, 'revoked']);
});
