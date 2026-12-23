import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { startPairingJob, sweepPairings } from '../src/pairing.ts';
import { makeEnv, newToken, type Account, type Env } from './helpers/env.ts';
import { claimPairing, confirmPairing, createPairing, pairDevice } from './helpers/flows.ts';

let env: Env;
before(async () => {
  env = await makeEnv({ claimsPerHour: 100_000 });
});
after(() => env.close());

const journalLines = (): Record<string, unknown>[] =>
  readFileSync(env.journalPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

const events = async (condoId: string, type?: string) =>
  (
    await env.db.query<{ type: string; via_recovery: boolean; actor_device: string | null; target_device: string | null }>(
      `SELECT type, via_recovery, actor_device, target_device FROM security_events WHERE condo_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY id`,
      type ? [condoId, type] : [condoId],
    )
  ).rows;

const deviceRow = async (id: string) =>
  (await env.db.query<{ pending: boolean; revoked_reason: string | null }>('SELECT pending, revoked_reason FROM devices WHERE id = $1', [id])).rows[0]!;

test('criar: 201 com expiresAt (5 min), máximo de 3 ativos por condomínio, entrada validada', async () => {
  const a = await env.enroll();
  const first = await createPairing(env, a);
  assert.equal(first.res.status, 201);
  const exp = Date.parse(first.res.json!.expiresAt as string);
  assert.ok(Math.abs(exp - Date.now() - 5 * 60_000) < 30_000);
  assert.equal(typeof first.res.json!.jseq, 'number');
  assert.equal((await createPairing(env, a)).res.status, 201);
  assert.equal((await createPairing(env, a)).res.status, 201);
  const fourth = await createPairing(env, a);
  assert.equal(fourth.res.status, 429);
  assert.ok(Number(fourth.res.headers.get('retry-after')) >= 1);
  // Vencido não conta.
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = $1`, [first.id]);
  assert.equal((await createPairing(env, a)).res.status, 201);

  const b = await env.enroll();
  const bad = (body: unknown) => env.call('POST', '/v1/pairings', { token: b.token, body });
  const ok = { pairingId: randomUUID(), authHash: randomBytes(32).toString('base64'), blob: randomBytes(100).toString('base64') };
  assert.equal((await bad({ ...ok, pairingId: 'x' })).status, 400);
  assert.equal((await bad({ ...ok, authHash: randomBytes(31).toString('base64') })).status, 400);
  assert.equal((await bad({ ...ok, blob: randomBytes(513).toString('base64') })).status, 400);
  assert.equal((await bad({ ...ok, blob: randomBytes(512).toString('base64') })).status, 201);
  assert.equal((await bad({ ...ok, pairingId: ok.pairingId })).status, 400, 'id repetido');
  const pend = await env.addDevice(b.condoId, { pending: true });
  assert.equal((await env.call('POST', '/v1/pairings', { token: pend.token, body: ok })).status, 403);
  assert.equal((await env.call('POST', '/v1/pairings', { body: ok })).status, 401);
});

test('fluxo completo: claim, status com tokenHash, confirm, result uma única vez', async () => {
  const a = await env.enroll();
  const p = await createPairing(env, a);
  const st0 = await env.call('GET', `/v1/pairings/${p.id}`, { token: a.token });
  assert.deepEqual([st0.status, st0.json!.status], [200, 'waiting']);

  const c = await claimPairing(env, p);
  assert.equal(c.res.status, 200);
  assert.match(c.deviceId, /^[0-9a-f-]{36}$/);
  assert.equal((await deviceRow(c.deviceId)).pending, true);
  assert.equal((await events(a.condoId, 'device-added')).length, 1, 'claim ainda não grava device-added');

  const st1 = await env.call('GET', `/v1/pairings/${p.id}`, { token: a.token });
  assert.deepEqual([st1.json!.status, st1.json!.deviceId, st1.json!.tokenHash], ['claimed', c.deviceId, c.hashB64]);

  // Token pendente: só /result (202 enquanto aguarda); o resto é 403 pending.
  const wait = await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token });
  assert.deepEqual([wait.status, wait.json!.status], [202, 'waiting']);
  assert.equal((await env.call('GET', '/v1/devices', { token: c.token })).json?.error, 'pending');
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}`, { token: c.token })).status, 403, 'pendente só acessa /result');

  const ok = await confirmPairing(env, a, p.id, c.deviceId, c.hashB64);
  assert.equal(ok.status, 204);
  assert.equal((await deviceRow(c.deviceId)).pending, false);
  const added = await events(a.condoId, 'device-added');
  assert.equal(added.length, 2);
  assert.deepEqual([added[1]!.actor_device, added[1]!.target_device, added[1]!.via_recovery], [a.deviceId, c.deviceId, false]);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}`, { token: a.token })).json?.status, 'confirmed');
  // O mesmo confirm de novo (já confirmado): 404, nada muda.
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, c.hashB64)).status, 404);

  const res = await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token });
  assert.equal(res.status, 200);
  const cond = (await env.db.query<{ epoch: string; key_id: Uint8Array }>('SELECT epoch, key_id FROM sync_condos WHERE id = $1', [a.condoId])).rows[0]!;
  assert.equal(res.json!.condoId, a.condoId);
  assert.equal(res.json!.epoch, cond.epoch);
  assert.equal(res.json!.keyId, Buffer.from(cond.key_id).toString('base64'));
  assert.equal(Buffer.from(res.json!.blob as string, 'base64').length, 100);
  // O mesmo aparelho busca de novo até 1 h depois da primeira entrega; depois, 404 e a limpeza apaga.
  const again = await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token });
  assert.deepEqual([again.status, again.json!.blob], [200, res.json!.blob]);
  assert.equal((await env.db.query('SELECT 1 FROM pairings WHERE id = $1 AND delivered_at IS NOT NULL', [p.id])).rows.length, 1);
  assert.equal((await env.call('HEAD', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 405, 'sem HEAD');
  const other = await env.addDevice(a.condoId);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: other.token })).status, 404, 'só o aparelho reivindicado');
  await env.db.query(`UPDATE pairings SET delivered_at = now() - interval '11 minutes' WHERE id = $1`, [p.id]);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 404, 'carência acabou');
  await env.db.query('UPDATE devices SET synced = true WHERE id = $1', [c.deviceId]); // B já sincronizou
  assert.ok((await sweepPairings(env.db, env.journal)) >= 1);
  assert.equal((await env.db.query('SELECT 1 FROM pairings WHERE id = $1', [p.id])).rows.length, 0);
  assert.equal((await deviceRow(c.deviceId)).revoked_reason, null, 'B recebeu M: segue ativo');
  assert.equal((await env.call('GET', '/v1/devices', { token: c.token })).status, 200, 'B agora é ativo');
});

test('result só depois do confirm e só para o aparelho reivindicado: antes, outro aparelho e id desconhecido dão 404/202', async () => {
  const a = await env.enroll();
  const p = await createPairing(env, a);
  const c = await claimPairing(env, p);
  const other = await env.addDevice(a.condoId);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: other.token })).status, 404);
  assert.equal((await env.call('GET', `/v1/pairings/${randomUUID()}/result`, { token: c.token })).status, 404);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 202);
  // Vencido sem confirmar: 404.
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 second' WHERE id = $1`, [p.id]);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 404);
});

test('claim: auth errado, vencido, já usado, id desconhecido => 404; 5 falhas travam o pareamento', async () => {
  const a = await env.enroll();
  const p = await createPairing(env, a);
  assert.equal((await claimPairing(env, p, newToken(), randomBytes(32))).res.status, 404);
  assert.equal((await env.db.query<{ failures: number }>('SELECT failures FROM pairings WHERE id = $1', [p.id])).rows[0]!.failures, 1);
  assert.equal((await claimPairing(env, { id: randomUUID(), auth: p.auth })).res.status, 404);
  assert.equal((await claimPairing(env, { id: 'xyz', auth: p.auth })).res.status, 404);
  for (let i = 0; i < 4; i++) await claimPairing(env, p, newToken(), randomBytes(32));
  // Cinco falhas: nem o auth certo passa.
  assert.equal((await claimPairing(env, p)).res.status, 404);
  assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending', [a.condoId])).rows.length, 0);

  const q = await createPairing(env, a);
  const first = await claimPairing(env, q);
  assert.equal(first.res.status, 200);
  assert.equal((await claimPairing(env, q)).res.status, 404, 'QR de uso único');
  assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending', [a.condoId])).rows.length, 1);

  const r = await createPairing(env, a);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.id]);
  assert.equal((await claimPairing(env, r)).res.status, 404);

  // Entrada inválida e token já usado.
  const s = await createPairing(env, a);
  assert.equal((await env.call('POST', `/v1/pairings/${s.id}/claim`, { body: { auth: 'x', tokenHash: 'y' } })).status, 400);
  assert.equal((await claimPairing(env, s, { token: 'x', hash: Buffer.alloc(32), hashB64: first.hashB64 })).res.status, 400);
});

test('claim: limite de adição (added_today + pending + pairing-rejected de hoje); ciclo claim + "Não fui eu" não devolve o saldo', async () => {
  const a = await env.enroll(); // 1 device-added
  for (let i = 0; i < 4; i++) {
    const p = await createPairing(env, a);
    const c = await claimPairing(env, p);
    assert.equal(c.res.status, 200, `ciclo ${i}`);
    assert.equal((await env.call('POST', `/v1/pairings/${p.id}/reject`, { token: a.token })).status, 204);
  }
  assert.equal((await events(a.condoId, 'pairing-rejected')).length, 4);
  // 1 adicionado + 4 recusados = 5, mesmo sem nenhum pendente: o 6º do dia é recusado.
  const p = await createPairing(env, a);
  const c = await claimPairing(env, p);
  assert.equal(c.res.status, 429);
  assert.equal(c.res.json?.error, 'add_limit');
  assert.ok(Number(c.res.headers.get('retry-after')) >= 1);
  // O 429 desfaz tudo: sem pendente e sem falha contada.
  assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL', [a.condoId])).rows.length, 0);
  assert.equal((await env.db.query<{ failures: number }>('SELECT failures FROM pairings WHERE id = $1', [p.id])).rows[0]!.failures, 0);
});

test('claim: pendentes contam no limite; expirado não conta como adição de hoje', async () => {
  const a = await env.enroll(); // 1
  for (let i = 0; i < 3; i++) await env.addDevice(a.condoId, { pending: true });
  const one = await createPairing(env, a);
  assert.equal((await claimPairing(env, one)).res.status, 200); // 1 + 3 pendentes: cabe mais um
  const extra = await createPairing(env, a);
  assert.equal((await claimPairing(env, extra)).res.status, 429); // 1 + 4 pendentes = 5
  // Um pendente expira (job): o saldo volta, e `pairing-expired` não entra na conta.
  await sweepPairings(env.db, env.journal);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = $1`, [one.id]);
  assert.equal(await sweepPairings(env.db, env.journal), 1);
  assert.equal((await claimPairing(env, extra)).res.status, 200);
});

test('confirm: deviceId ou tokenHash diferente do reivindicado => 404 e nada é ativado', async () => {
  const a = await env.enroll();
  const p = await createPairing(env, a);
  const c = await claimPairing(env, p);
  const intruder = await env.addDevice(a.condoId, { pending: true });
  const other = newToken();

  assert.equal((await confirmPairing(env, a, p.id, intruder.deviceId, c.hashB64)).status, 404, 'outro aparelho pendente');
  assert.equal((await confirmPairing(env, a, p.id, randomUUID(), c.hashB64)).status, 404, 'deviceId desconhecido');
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, other.hashB64)).status, 404, 'tokenHash trocado');
  const tokenOfIntruder = (await env.db.query<{ token_hash: Uint8Array }>('SELECT token_hash FROM devices WHERE id = $1', [intruder.deviceId])).rows[0]!;
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, Buffer.from(tokenOfIntruder.token_hash).toString('base64'))).status, 404);

  assert.equal((await deviceRow(c.deviceId)).pending, true);
  assert.equal((await deviceRow(intruder.deviceId)).pending, true);
  assert.equal((await env.db.query<{ confirmed: boolean }>('SELECT confirmed FROM pairings WHERE id = $1', [p.id])).rows[0]!.confirmed, false);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 202);
  assert.equal((await events(a.condoId, 'device-added')).length, 1);

  // Só o criador confirma; formato do código e do corpo.
  const x = await env.addDevice(a.condoId);
  assert.equal((await confirmPairing(env, x, p.id, c.deviceId, c.hashB64)).status, 404);
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, c.hashB64, '12345')).status, 400);
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, c.hashB64, 'abcdef')).status, 400);
  assert.equal((await env.call('POST', `/v1/pairings/${p.id}/confirm`, { token: a.token, body: { code: '123456' } })).status, 400);
  assert.equal((await confirmPairing(env, a, p.id, c.deviceId, c.hashB64)).status, 204);
});

test('confirm: vencido => 404; limite atingido entre o claim e o confirm => 429 e o aparelho segue pendente', async () => {
  const a = await env.enroll();
  const exp = await createPairing(env, a);
  const ce = await claimPairing(env, exp);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 second' WHERE id = $1`, [exp.id]);
  assert.equal((await confirmPairing(env, a, exp.id, ce.deviceId, ce.hashB64)).status, 404);

  const b = await env.enroll();
  const p = await createPairing(env, b);
  const c = await claimPairing(env, p);
  assert.equal(c.res.status, 200);
  // Entre o claim e o confirm, outros 4 aparelhos entram (por outros caminhos): 1 + 4 = 5 adicionados hoje.
  for (let i = 0; i < 4; i++) await env.db.query(`INSERT INTO security_events (condo_id, type) VALUES ($1, 'device-added')`, [b.condoId]);
  const r = await confirmPairing(env, b, p.id, c.deviceId, c.hashB64);
  assert.equal(r.status, 429);
  assert.equal(r.json?.error, 'add_limit');
  assert.equal((await deviceRow(c.deviceId)).pending, true);
  assert.equal((await env.db.query<{ confirmed: boolean }>('SELECT confirmed FROM pairings WHERE id = $1', [p.id])).rows[0]!.confirmed, false);
  assert.equal((await events(b.condoId, 'device-added')).length, 5);
  assert.equal((await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token })).status, 202);
});

test('reject ("Não fui eu"): revoga o pendente, apaga o pareamento, grava diário e não conta como revogação', async () => {
  const a = await env.enroll();
  const p = await createPairing(env, a);
  const c = await claimPairing(env, p);
  const before = journalLines().length;
  const r = await env.call('POST', `/v1/pairings/${p.id}/reject`, { token: a.token });
  assert.equal(r.status, 204);
  assert.equal((await deviceRow(c.deviceId)).revoked_reason, 'pairing-rejected');
  assert.equal((await env.db.query('SELECT 1 FROM pairings WHERE id = $1', [p.id])).rows.length, 0);
  const ev = (await events(a.condoId, 'pairing-rejected'))[0]!;
  assert.deepEqual([ev.actor_device, ev.target_device, ev.via_recovery], [a.deviceId, c.deviceId, false]);
  const added = journalLines().slice(before).filter((l) => l.t === 'token-revoked');
  assert.deepEqual(added.map((l) => [l.reason, l.condo]), [['pairing-rejected', a.condoId]]);
  assert.equal((await events(a.condoId, 'device-revoked')).length, 0);

  // B perde o acesso com o motivo certo.
  const gone = await env.call('GET', `/v1/pairings/${p.id}/result`, { token: c.token });
  assert.deepEqual([gone.status, gone.json?.error, gone.json?.reason], [403, 'revoked', 'pairing-rejected']);
  // Repetir: 404. Sem claim: só cancela (sem evento).
  assert.equal((await env.call('POST', `/v1/pairings/${p.id}/reject`, { token: a.token })).status, 404);
  const q = await createPairing(env, a);
  assert.equal((await env.call('POST', `/v1/pairings/${q.id}/reject`, { token: a.token })).status, 204);
  assert.equal((await events(a.condoId, 'pairing-rejected')).length, 1);
  assert.equal((await claimPairing(env, q)).res.status, 404);
  // Depois do confirm, "Não fui eu" não serve (o aparelho é ativo): 404.
  const done = await pairDevice(env, a);
  assert.equal((await env.call('POST', `/v1/pairings/${done.pairingId}/reject`, { token: a.token })).status, 404);
  // Outro aparelho não rejeita o pareamento alheio.
  const z = await createPairing(env, a);
  const x = await env.addDevice(a.condoId);
  assert.equal((await env.call('POST', `/v1/pairings/${z.id}/reject`, { token: x.token })).status, 404);
});

test('limpeza: pendente expirado é revogado (pairing-expired, no diário), o pareamento some; o que vale fica', async () => {
  await sweepPairings(env.db, env.journal); // limpa o que os testes anteriores deixaram vencido
  const a = await env.enroll();
  const old = await createPairing(env, a);
  const oldB = await claimPairing(env, old);
  const fresh = await createPairing(env, a);
  const freshB = await claimPairing(env, fresh);
  const idle = await createPairing(env, a); // sem claim, vencido
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])`, [[old.id, idle.id]]);
  const before = journalLines().length;
  assert.equal(await sweepPairings(env.db, env.journal), 2);
  assert.equal((await deviceRow(oldB.deviceId)).revoked_reason, 'pairing-expired');
  assert.equal((await deviceRow(freshB.deviceId)).revoked_reason, null);
  assert.deepEqual((await env.db.query<{ id: string }>('SELECT id FROM pairings WHERE condo_id = $1', [a.condoId])).rows.map((r) => r.id), [fresh.id]);
  const lines = journalLines().slice(before);
  const intent = lines.filter((l) => l.phase === 'intent');
  assert.deepEqual(intent.map((l) => [l.t, l.reason]), [['token-revoked', 'pairing-expired']]);
  assert.ok(lines.some((l) => l.phase === 'commit' && l.tx === intent[0]!.tx));
  assert.equal((await events(a.condoId, 'pairing-expired')).length, 1);
  assert.equal((await events(a.condoId, 'device-revoked')).length, 0);
  const gone = await env.call('GET', `/v1/pairings/${old.id}/result`, { token: oldB.token });
  assert.deepEqual([gone.status, gone.json?.reason], [403, 'pairing-expired']);
  assert.equal(await sweepPairings(env.db, env.journal), 0);

  // Confirmado que B nunca retirou: vale mais 1 h; depois some e o aparelho é revogado.
  const c = await pairDevice(env, a);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '30 minutes' WHERE id = $1`, [c.pairingId]);
  assert.equal(await sweepPairings(env.db, env.journal), 0);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '2 hours' WHERE id = $1`, [c.pairingId]);
  assert.equal(await sweepPairings(env.db, env.journal), 1);
  assert.equal((await deviceRow(c.deviceId)).revoked_reason, 'pairing-expired');
});

test('claim: rate limit de 1 h por IP (10 por padrão), 429 com Retry-After', async () => {
  const e = await makeEnv({ claimsPerHour: 3 });
  try {
    const a = await e.enroll();
    const p = await createPairing(e, a);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await claimPairing(e, p, newToken(), randomBytes(32))).res.status);
    assert.deepEqual(codes, [404, 404, 404, 429]);
    const r = await claimPairing(e, p);
    assert.equal(r.res.json?.error, 'rate_limited');
    assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  } finally {
    await e.close();
  }
});

test('claim, confirm e reject não aparecem em log com token ou segredo', async () => {
  const a: Account = await env.enroll();
  const p = await createPairing(env, a);
  const c = await claimPairing(env, p);
  await confirmPairing(env, a, p.id, c.deviceId, c.hashB64);
  const all = env.lines.join('\n');
  for (const secret of [a.token, c.token, c.hashB64, p.id, p.auth.toString('base64'), p.auth.toString('base64url')]) assert.ok(!all.includes(secret));
  assert.ok(env.lines.some((l) => l.startsWith('POST /v1/pairings/:id/claim ')));
});

test('claim: criador revogado => 404; revogar o criador apaga os pareamentos dele e revoga o pendente que ficou', async () => {
  const a = await env.enroll();
  const b = await pairDevice(env, a);
  const p = await createPairing(env, b);
  const q = await createPairing(env, b);
  const pending = await claimPairing(env, q);
  assert.equal(pending.res.status, 200);
  assert.equal((await env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await env.db.query('SELECT 1 FROM pairings WHERE created_by = $1', [b.deviceId])).rows.length, 0);
  assert.equal((await deviceRow(pending.deviceId)).revoked_reason, 'pairing-expired');
  assert.equal((await claimPairing(env, p)).res.status, 404);
  // Criador revogado por fora (linha ainda existe): o claim também recusa.
  const r = await createPairing(env, a);
  await env.db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'revoked' WHERE id = $1`, [a.deviceId]);
  assert.equal((await claimPairing(env, r)).res.status, 404);
  assert.equal((await env.db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL', [a.condoId])).rows.length, 0);
});

test('limpeza: falha em um condomínio é logada (nome e código) e não impede os outros', async () => {
  await sweepPairings(env.db, env.journal);
  const a = await env.enroll();
  const b = await env.enroll();
  const pa = await createPairing(env, a);
  const pb = await createPairing(env, b);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])`, [[pa.id, pb.id]]);
  const lines: string[] = [];
  let failed = false;
  const flaky = {
    ...env.db,
    transaction: <T>(fn: Parameters<typeof env.db.transaction<T>>[0]) =>
      env.db.transaction(async (tx) => {
        const r = await fn(tx);
        if (!failed) {
          failed = true;
          throw Object.assign(new Error(`senha=segredo ${pa.id}`), { code: 'XX000' });
        }
        return r;
      }),
  };
  assert.equal(await sweepPairings(flaky, env.journal, (l) => lines.push(l)), 1);
  assert.deepEqual(lines, ['limpeza de pareamentos falhou: Error XX000']);
  assert.ok(!lines.join().includes('segredo') && !lines.join().includes(pa.id));
});

test('job de limpeza: sem sobreposição, stop() espera o que está rodando e o log não tem segredo', async () => {
  await sweepPairings(env.db, env.journal);
  const a = await env.enroll();
  const p = await createPairing(env, a);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = $1`, [p.id]);
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  let scans = 0;
  const slow = {
    ...env.db,
    query: async <T extends object>(sql: string, params?: readonly unknown[]) => {
      if (sql.includes('SELECT DISTINCT condo_id FROM pairings')) {
        scans += 1;
        await gate;
      }
      return env.db.query<T>(sql, params);
    },
  };
  const lines: string[] = [];
  const job = startPairingJob(slow, env.journal, (l) => lines.push(l), 3_600_000);
  const r1 = job.runOnce();
  const r2 = job.runOnce();
  assert.equal(r1, r2, 'mesma execução: sem sobreposição');
  let stopped = false;
  const stopping = job.stop().then(() => (stopped = true));
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(stopped, false, 'stop() espera o job em andamento');
  release();
  await stopping;
  assert.equal(scans, 1);
  assert.deepEqual(lines, ['pareamentos vencidos removidos: 1']);
  assert.ok(!lines.join().includes(p.id) && !lines.join().includes(a.token));
});

// ID-037: o QR vazado só vale enquanto o blob existir.
const blobOf = async (id: string) =>
  (await env.db.query<{ blob: Uint8Array | null }>('SELECT blob FROM pairings WHERE id = $1', [id])).rows[0]?.blob;

test('blob vira NULL quando o pareamento vence (claim recusado e limpeza) e some no "Não fui eu"', async () => {
  const a = await env.enroll();
  const expired = await createPairing(env, a);
  assert.ok(await blobOf(expired.id));
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = $1`, [expired.id]);
  assert.equal((await claimPairing(env, expired)).res.status, 404);
  assert.equal(await blobOf(expired.id), null, 'vencido: o blob já não existe, mesmo antes da limpeza');

  const swept = await createPairing(env, a);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id = $1`, [swept.id]);
  await sweepPairings(env.db, env.journal);
  assert.equal(await blobOf(swept.id), undefined, 'limpeza apaga a linha inteira');

  const rejected = await createPairing(env, a);
  const c = await claimPairing(env, rejected);
  assert.equal(c.res.status, 200);
  assert.equal((await env.call('POST', `/v1/pairings/${rejected.id}/reject`, { token: a.token })).status, 204);
  assert.equal(await blobOf(rejected.id), undefined, 'rejeitado: linha (e blob) apagados');
  await sweepPairings(env.db, env.journal);
});

test('carência depois da entrega é de 10 min: depois disso o blob é apagado e o result dá 404', async () => {
  const a = await env.enroll();
  const b = await pairDevice(env, a);
  assert.equal((await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token })).status, 200);
  await env.db.query(`UPDATE pairings SET delivered_at = now() - interval '9 minutes' WHERE id = $1`, [b.pairingId]);
  assert.equal((await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token })).status, 200, 'dentro de 10 min ainda entrega');
  await env.db.query(`UPDATE pairings SET delivered_at = now() - interval '11 minutes' WHERE id = $1`, [b.pairingId]);
  assert.equal((await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token })).status, 404);
  assert.equal(await blobOf(b.pairingId), null, 'passada a carência o blob não existe mais');
});

test('limpeza revoga o aparelho entregue que nunca sincronizou e poupa o que já sincronizou', async () => {
  const a = await env.enroll();
  const lost = await pairDevice(env, a); // recebeu o resultado e sumiu
  const synced = await pairDevice(env, a);
  for (const d of [lost, synced]) {
    assert.equal((await env.call('GET', `/v1/pairings/${d.pairingId}/result`, { token: d.token })).status, 200);
    await env.db.query(`UPDATE pairings SET delivered_at = now() - interval '11 minutes' WHERE id = $1`, [d.pairingId]);
  }
  // O segundo faz um pull de verdade (marca `synced`).
  const keyId = (await env.db.query<{ key_id: Uint8Array }>('SELECT key_id FROM sync_condos WHERE id = $1', [a.condoId])).rows[0]!.key_id;
  const pull = await env.call('GET', '/v1/sync/pull?since=0', { token: synced.token, headers: { 'x-key-id': Buffer.from(keyId).toString('base64') } });
  assert.equal(pull.status, 200);

  assert.ok((await sweepPairings(env.db, env.journal)) >= 2);
  assert.equal((await deviceRow(lost.deviceId)).revoked_reason, 'pairing-expired');
  assert.equal((await deviceRow(synced.deviceId)).revoked_reason, null);
  assert.ok(journalLines().some((l) => l.t === 'token-revoked'));
});

test('claim e result só limpam a própria linha; o apagamento global é da limpeza; o rótulo conta como sinal de vida', async () => {
  const a = await env.enroll();
  const one = await createPairing(env, a);
  const two = await createPairing(env, a);
  await env.db.query(`UPDATE pairings SET expires_at = now() - interval '1 minute' WHERE id IN ($1, $2)`, [one.id, two.id]);
  assert.equal((await claimPairing(env, one)).res.status, 404);
  assert.equal(await blobOf(one.id), null);
  assert.ok(await blobOf(two.id), 'a outra linha só é limpa pelo job');
  await sweepPairings(env.db, env.journal);
  assert.equal(await blobOf(two.id), undefined);

  // Aparelho entregue que só mandou o rótulo (PUT /v1/devices/me) não é revogado pela limpeza.
  const b = await pairDevice(env, a);
  assert.equal((await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token })).status, 200);
  assert.equal((await env.call('PUT', '/v1/devices/me', { token: b.token, body: { label: randomBytes(40).toString('base64') } })).status, 204);
  await env.db.query(`UPDATE pairings SET delivered_at = now() - interval '11 minutes' WHERE id = $1`, [b.pairingId]);
  await sweepPairings(env.db, env.journal);
  assert.equal((await deviceRow(b.deviceId)).revoked_reason, null);
});
