import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createCondoCode } from '../src/admin.ts';
import { createPgDb } from '../src/db-pg.ts';
import { acquireWriterLock } from '../src/writer-lock.ts';
import { runMigrations } from '../src/migrate.ts';
import { LIVE_MIN_BYTES } from '../src/sync.ts';
import { makeEnv, MIGRATIONS_DIR, newToken } from './helpers/env.ts';
import { b64, claimPairing, confirmPairing, createPairing, keyIdOf, newRecovery, pairDevice, postRotation, putRecovery } from './helpers/flows.ts';
import { SKIP_REAL_PG as skip, REAL_PG_URL, withRealPg } from './helpers/realpg.ts';

// Concorrência de verdade: Postgres real (TEST_DATABASE_URL), várias conexões, FOR UPDATE de verdade.

const count = (xs: number[], n: number): number => xs.filter((x) => x === n).length;

/** Corpo extra do claim atômico: o código novo (R′) que o app gera antes de consumir o antigo. */
function nextRecovery() {
  const n = newRecovery();
  return { newAuthHash: b64(n.authHash), newBlob: b64(n.blob) };
}

test('Postgres real: dois claims simultâneos no mesmo pareamento, só um vence e só há um pendente', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, claimsPerHour: 100_000 });
    try {
      for (let round = 0; round < 5; round++) {
        const a = await env.enroll();
        const p = await createPairing(env, a);
        const results = await Promise.all(Array.from({ length: 4 }, () => claimPairing(env, p)));
        const status = results.map((r) => r.res.status);
        assert.equal(count(status, 200), 1, `rodada ${round}: ${status}`);
        assert.equal(count(status, 404), 3);
        const pend = await db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL', [a.condoId]);
        assert.equal(pend.rows.length, 1);
        const winner = results.find((r) => r.res.status === 200)!;
        const claimed = await db.query<{ claimed_device: string }>('SELECT claimed_device FROM pairings WHERE id = $1', [p.id]);
        assert.equal(claimed.rows[0]!.claimed_device, winner.deviceId);
        assert.equal((await confirmPairing(env, a, p.id, winner.deviceId, winner.hashB64)).status, 204);
      }
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: claims simultâneos de pareamentos diferentes respeitam o limite de adição (sem estourar 5)', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, claimsPerHour: 100_000 });
    try {
      const a = await env.enroll(); // 1 adicionado
      await db.query(`INSERT INTO security_events (condo_id, type) VALUES ($1, 'device-added'), ($1, 'device-added')`, [a.condoId]); // 3: cabem 2
      const ps = [await createPairing(env, a), await createPairing(env, a), await createPairing(env, a)];
      const status = (await Promise.all(ps.map((p) => claimPairing(env, p)))).map((r) => r.res.status);
      assert.equal(count(status, 200), 2, String(status));
      assert.equal(count(status, 429), 1);
      assert.equal((await db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL', [a.condoId])).rows.length, 2);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: confirm e claim concorrentes no limite: nunca passam de 5 aparelhos adicionados hoje', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, claimsPerHour: 100_000 });
    try {
      const a = await env.enroll(); // 1
      await db.query(`INSERT INTO security_events (condo_id, type) VALUES ($1, 'device-added'), ($1, 'device-added'), ($1, 'device-added')`, [a.condoId]); // 4
      // Dois pendentes (limite do claim: 4 + 0, cabe 1... o primeiro entra, o segundo vê 4 + 1 = 5).
      const p1 = await createPairing(env, a);
      const c1 = await claimPairing(env, p1);
      assert.equal(c1.res.status, 200);
      const p2 = await createPairing(env, a);
      assert.equal((await claimPairing(env, p2)).res.status, 429);
      // Confirm e novo claim ao mesmo tempo: o confirm leva o total a 5 adicionados; o claim, que enxerga 4 + pendente
      // ou 5, é recusado em qualquer ordem. No fim, exatamente 5 `device-added` sem via_recovery.
      const [conf, again] = await Promise.all([confirmPairing(env, a, p1.id, c1.deviceId, c1.hashB64), claimPairing(env, p2)]);
      assert.equal(conf.status, 204);
      assert.equal(again.res.status, 429);
      const n = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM security_events WHERE condo_id = $1 AND type = 'device-added' AND NOT via_recovery`, [a.condoId]);
      assert.equal(n.rows[0]!.n, 5);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: dois usos simultâneos do mesmo código de recuperação, só um vence', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, recoveryPerHour: 100_000 });
    try {
      const a = await env.enroll();
      const r = newRecovery();
      await putRecovery(env, a, r);
      const calls = Array.from({ length: 4 }, () =>
        env.call('POST', '/v1/recovery/claim', { body: { auth: b64(r.auth), tokenHash: newToken().hashB64, ...nextRecovery() } }),
      );
      const status = (await Promise.all(calls)).map((x) => x.status);
      assert.equal(count(status, 200), 1, String(status));
      assert.equal(count(status, 404), 3);
      assert.equal((await db.query(`SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'recovery-used'`, [a.condoId])).rows.length, 1);
      assert.equal((await db.query('SELECT 1 FROM devices WHERE condo_id = $1', [a.condoId])).rows.length, 2);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: rotação concorrente com push e com outra rotação: sem deadlock, uma só rotação vence', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db });
    try {
      const a = await env.enroll();
      const b = await env.addDevice(a.condoId);
      const r = newRecovery();
      await putRecovery(env, a, r);
      const keyId = await keyIdOf(env, a.condoId);
      const push = (who: { token: string }, n: number) =>
        env.call('POST', '/v1/sync/push', {
          token: who.token,
          headers: { 'X-Key-Id': b64(keyId) },
          body: { changes: [{ rid: randomBytes(16).toString('hex'), baseRev: 0, blob: randomBytes(LIVE_MIN_BYTES + n).toString('base64') }] },
        });
      const rot = [
        postRotation(env, a, { keyId, recoveryAuth: b64(r.auth) }),
        postRotation(env, a, { keyId, recoveryAuth: b64(r.auth) }),
        ...Array.from({ length: 8 }, (_, i) => push(i % 2 ? a : b, i)),
      ];
      const settled = await Promise.race([
        Promise.all(rot),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('deadlock?')), 20_000).unref()),
      ]);
      const rotations = settled.slice(0, 2).map((x) => x.status);
      assert.deepEqual([...rotations].sort(), [200, 409], String(rotations));
      for (const x of settled.slice(2)) assert.ok([200, 403, 409].includes(x.status), String(x.status));
      const c = await db.query<{ records_count: string; bytes_used: string; n: number; real: number }>(
        `SELECT c.records_count::text, c.bytes_used::text, (SELECT count(*)::int FROM records WHERE condo_id = c.id) AS n,
                (SELECT coalesce(sum(length(blob)), 0)::int FROM records WHERE condo_id = c.id) AS real
           FROM condos c WHERE c.id = $1`,
        [a.condoId],
      );
      // Contadores batem com o que sobrou (nenhum push gravou entre o DELETE e o UPDATE da rotação).
      assert.equal(Number(c.rows[0]!.records_count), c.rows[0]!.n);
      assert.equal(Number(c.rows[0]!.bytes_used), c.rows[0]!.real);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: dois recadastros simultâneos com códigos diferentes, só um vence (o outro vê devices_active)', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, reenrollPerHour: 100_000 });
    try {
      const a = await env.enroll();
      await db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1`, [a.condoId]);
      const codes = [await createCondoCode(db, 'reenroll', a.condoId), await createCondoCode(db, 'reenroll', a.condoId)];
      const res = await Promise.all(
        codes.map((code) => env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code, keyId: b64(randomBytes(16)), tokenHash: newToken().hashB64 } })),
      );
      const status = res.map((x) => x.status).sort();
      assert.deepEqual(status, [201, 409]);
      // O código do perdedor não foi consumido (rollback).
      assert.equal((await db.query('SELECT 1 FROM cli_codes WHERE condo_id = $1 AND used', [a.condoId])).rows.length, 1);
      assert.equal((await db.query('SELECT 1 FROM devices WHERE condo_id = $1 AND revoked_on IS NULL', [a.condoId])).rows.length, 1);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: pareamento, recuperação, rotação e recadastro ponta a ponta (pool real, rollback real)', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db, claimsPerHour: 100_000, recoveryPerHour: 100_000, reenrollPerHour: 100_000 });
    try {
      const a = await env.enroll();
      const b = await pairDevice(env, a);
      const result = await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token });
      assert.equal(result.status, 200);
      const r = newRecovery();
      assert.equal((await putRecovery(env, a, r)).status, 204);
      const rot = await postRotation(env, a, { keyId: await keyIdOf(env, a.condoId), recoveryAuth: b64(r.auth) });
      assert.equal(rot.status, 200);
      assert.equal((await env.call('GET', '/v1/devices', { token: b.token })).json?.reason, 'key-rotated');
      await db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1 AND revoked_on IS NULL`, [a.condoId]);
      const code = await createCondoCode(db, 'reenroll', a.condoId);
      const re = await env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code, keyId: b64(randomBytes(16)), tokenHash: newToken().hashB64 } });
      assert.equal(re.status, 201);
      const wrongToken = await env.call('POST', `/v1/pairings/${randomUUID()}/claim`, { body: { auth: b64(randomBytes(32)), tokenHash: newToken().hashB64 } });
      assert.equal(wrongToken.status, 404);
    } finally {
      await env.close();
    }
  }),
);

// Papel restrito: os mesmos fluxos com `portaria_app` (sem UPDATE/DELETE em security_events, sem DDL).
const appUrl = process.env.TEST_APP_DATABASE_URL;
test('papel portaria_app executa os fluxos do ID-034 (permissões de tabela suficientes, sem tocar em security_events)', { skip: skip || (!appUrl && 'TEST_APP_DATABASE_URL não definida') }, async () => {
  const owner = createPgDb(REAL_PG_URL!);
  const app = createPgDb(appUrl!, { max: 5 });
  try {
    await owner.exec('DROP TABLE IF EXISTS security_events, pairings, records, devices, condos, cli_codes, journal_state, schema_migrations CASCADE; DROP FUNCTION IF EXISTS journal_state_monotonic()');
    await runMigrations(owner, MIGRATIONS_DIR);
    const env = await makeEnv({ db: app, claimsPerHour: 100_000, recoveryPerHour: 100_000, reenrollPerHour: 100_000 });
    try {
      const a = await env.enroll();
      const b = await pairDevice(env, a);
      assert.equal((await env.call('GET', `/v1/pairings/${b.pairingId}/result`, { token: b.token })).status, 200);
      const p = await createPairing(env, a);
      const c = await claimPairing(env, p);
      assert.equal((await env.call('POST', `/v1/pairings/${p.id}/reject`, { token: a.token })).status, 204);
      assert.equal(c.res.status, 200);
      const r = newRecovery();
      assert.equal((await putRecovery(env, a, r)).status, 204);
      const rot = await postRotation(env, a, { keyId: await keyIdOf(env, a.condoId), recoveryAuth: b64(r.auth) });
      assert.equal(rot.status, 200);
      const x = await env.addDevice(a.condoId);
      const revoked = await env.call('POST', '/v1/recovery/revoke', { body: { auth: b64(rot.next.auth), deviceId: x.deviceId } });
      assert.equal(revoked.status, 204);
      const used = await env.call('POST', '/v1/recovery/claim', { body: { auth: b64(rot.next.auth), tokenHash: newToken().hashB64, ...nextRecovery() } });
      assert.equal(used.status, 200);
      await app.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'restore' WHERE condo_id = $1 AND revoked_on IS NULL`, [a.condoId]);
      const code = await createCondoCode(app, 'reenroll', a.condoId);
      const re = await env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code, keyId: b64(randomBytes(16)), tokenHash: newToken().hashB64 } });
      assert.equal(re.status, 201);
    } finally {
      await env.close();
    }
  } finally {
    await app.close();
    await owner.close();
  }
});

test('Postgres real: uma segunda instância não vira escritora do diário; ao cair a conexão, onLost dispara', { skip }, async () => {
  const key = String(7_000_000_000 + Math.floor(Math.random() * 1_000_000)); // chave própria: não briga com outras execuções
  const lost: string[] = [];
  const first = await acquireWriterLock(REAL_PG_URL!, () => lost.push('first'), key);
  assert.equal(first.acquired, true);
  const second = await acquireWriterLock(REAL_PG_URL!, () => lost.push('second'), key);
  assert.equal(second.acquired, false, 'a segunda instância recusa subir');
  await second.release();
  // Derrubar a conexão do primeiro (queda do banco / rede): o lock some e a API é avisada.
  const admin = createPgDb(REAL_PG_URL!);
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = ($1::bigint >> 32)::oid AND objid = ($1::bigint & 4294967295)::oid AND granted`, [key]);
    for (let i = 0; i < 50 && lost.length === 0; i++) await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(lost, ['first']);
    // Com o lock livre, uma nova instância assume.
    const third = await acquireWriterLock(REAL_PG_URL!, () => lost.push('third'), key);
    assert.equal(third.acquired, true);
    await third.release();
  } finally {
    await first.release();
    await admin.close();
  }
});
