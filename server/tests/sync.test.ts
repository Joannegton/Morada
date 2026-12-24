import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { test } from 'node:test';
import type { Db } from '../src/db.ts';
import { createPgDb } from '../src/db-pg.ts';
import { runMigrations } from '../src/migrate.ts';
import { decodeB64 } from '../src/util.ts';
import { gcTombstones, LIVE_MIN_BYTES, TOMBSTONE_BYTES } from '../src/sync.ts';
import { createPgliteDb } from './helpers/pglite-db.ts';
import { makeEnv, MIGRATIONS_DIR, type Account, type Env } from './helpers/env.ts';

const rid = (): string => randomBytes(16).toString('hex');
const live = (n = LIVE_MIN_BYTES): string => randomBytes(n).toString('base64');
const tomb = (): string => randomBytes(TOMBSTONE_BYTES).toString('base64');

async function keyHeader(env: Env, a: Account): Promise<Record<string, string>> {
  const { rows } = await env.db.query<{ key_id: Uint8Array }>('SELECT key_id FROM sync_condos WHERE id = $1', [a.condoId]);
  return { 'X-Key-Id': Buffer.from(rows[0]!.key_id).toString('base64') };
}

async function setup(): Promise<{ env: Env; a: Account; h: Record<string, string> }> {
  const env = await makeEnv();
  const a = await env.enroll();
  return { env, a, h: await keyHeader(env, a) };
}

type Item = { rid: string; baseRev: number; blob: string; deleted?: boolean };
const push = (env: Env, a: Account, h: Record<string, string>, changes: Item[]) =>
  env.call('POST', '/v1/sync/push', { token: a.token, headers: h, body: { changes } });
const pull = (env: Env, a: Account, h: Record<string, string>, qs = '') =>
  env.call('GET', `/v1/sync/pull${qs}`, { token: a.token, headers: h });

test('push: cria, atualiza com baseRev, rev sobe 1 a 1; resposta traz epoch/head/jseq', async () => {
  const { env, a, h } = await setup();
  try {
    const r1 = rid();
    const p1 = await push(env, a, h, [{ rid: r1, baseRev: 0, blob: live() }, { rid: rid(), baseRev: 0, blob: live(2000) }]);
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.json!.results, [
      { rid: r1, status: 'ok', rev: 1 },
      { rid: (p1.json!.results as { rid: string }[])[1]!.rid, status: 'ok', rev: 2 },
    ]);
    assert.equal(p1.json!.head, 2);
    assert.equal(typeof p1.json!.epoch, 'string');
    assert.equal(typeof p1.json!.jseq, 'number');
    assert.equal(p1.headers.get('x-head'), '2');
    const p2 = await push(env, a, h, [{ rid: r1, baseRev: 1, blob: live() }]);
    assert.deepEqual((p2.json!.results as unknown[])[0], { rid: r1, status: 'ok', rev: 3 });
    const c = await env.db.query<{ rev: string; bytes_used: string }>('SELECT rev::text, bytes_used::text FROM sync_condos WHERE id = $1', [a.condoId]);
    assert.equal(c.rows[0]!.rev, '3');
    assert.equal(c.rows[0]!.bytes_used, String(2000 + LIVE_MIN_BYTES));
  } finally {
    await env.close();
  }
});

test('push: conflito (baseRev diferente, maior que a atual, rid inexistente com baseRev > 0)', async () => {
  const { env, a, h } = await setup();
  try {
    const r = rid();
    const blob = live();
    await push(env, a, h, [{ rid: r, baseRev: 0, blob }]);
    const res = await push(env, a, h, [
      { rid: r, baseRev: 0, blob: live() }, // novo, mas já existe
      { rid: r, baseRev: 99, blob: live() }, // duplicado no lote
      { rid: rid(), baseRev: 5, blob: live() }, // inexistente com baseRev > 0
    ]);
    const results = res.json!.results as Record<string, unknown>[];
    assert.deepEqual(results[0], { rid: r, status: 'conflict', current: { rev: 1, blob, deleted: false } });
    assert.deepEqual(results[1], { rid: r, status: 'rejected', reason: 'duplicate_rid' });
    assert.equal(results[2]!.status, 'conflict');
    assert.equal(results[2]!.current, null);
    const higher = await push(env, a, h, [{ rid: r, baseRev: 7, blob: live() }]);
    assert.equal((higher.json!.results as Record<string, unknown>[])[0]!.status, 'conflict');
    assert.equal(higher.json!.head, 1, 'conflito não move a rev');
  } finally {
    await env.close();
  }
});

test('push: item inválido não derruba o lote; tombstone só com 284 B; vivo de 540 a 262172 B', async () => {
  const { env, a, h } = await setup();
  try {
    const good = rid();
    const res = await push(env, a, h, [
      { rid: rid(), baseRev: 0, blob: live(539) },
      { rid: rid(), baseRev: 0, blob: live(262_173) },
      { rid: rid(), baseRev: 0, blob: live(TOMBSTONE_BYTES) }, // vivo com tamanho de tombstone
      { rid: rid(), baseRev: 0, blob: live(300), deleted: true },
      { rid: rid(), baseRev: 0, blob: live(540), deleted: true },
      { rid: 'zz', baseRev: 0, blob: live() },
      { rid: rid(), baseRev: -1, blob: live() },
      { rid: rid(), baseRev: 0, blob: '!!!' },
      { rid: good, baseRev: 0, blob: live(262_172) },
      { rid: rid(), baseRev: 0, blob: tomb(), deleted: true },
    ]);
    assert.equal(res.status, 200);
    const reasons = (res.json!.results as { status: string; reason?: string }[]).map((r) => (r.status === 'rejected' ? r.reason : r.status));
    assert.deepEqual(reasons, ['size', 'size', 'size', 'tombstone_size', 'tombstone_size', 'invalid', 'invalid', 'invalid', 'ok', 'ok']);
    assert.equal(res.json!.head, 2);
    const n = await env.db.query('SELECT 1 FROM records WHERE condo_id = $1', [a.condoId]);
    assert.equal(n.rows.length, 2);
  } finally {
    await env.close();
  }
});

test('push: corpo inteiro inválido é 400; 0 ou mais de 100 itens também; corpo acima de 2 MiB é 413', async () => {
  const { env, a, h } = await setup();
  try {
    for (const body of ['não json', '[]', '{}', '{"changes":[]}', '{"changes":"x"}']) {
      const r = await env.call('POST', '/v1/sync/push', { token: a.token, headers: h, body });
      assert.equal(r.status, 400, body);
      assert.equal(typeof r.json!.jseq, 'number');
    }
    const many = Array.from({ length: 101 }, () => ({ rid: rid(), baseRev: 0, blob: live() }));
    assert.equal((await push(env, a, h, many)).status, 400);
    const ok100 = await push(env, a, h, many.slice(0, 100));
    assert.equal(ok100.status, 200);
    assert.equal(ok100.json!.head, 100);
    const huge = await env.call('POST', '/v1/sync/push', { token: a.token, headers: h, body: JSON.stringify({ changes: [], pad: 'x'.repeat(2 * 1024 * 1024) }) }).catch(() => null);
    if (huge) assert.equal(huge.status, 413);
  } finally {
    await env.close();
  }
});

test('X-Key-Id: ausente/malformado é 400; diferente de condos.key_id é 409 key_mismatch com epoch', async () => {
  const { env, a, h } = await setup();
  try {
    const body = { changes: [{ rid: rid(), baseRev: 0, blob: live() }] };
    assert.equal((await env.call('POST', '/v1/sync/push', { token: a.token, body })).status, 400);
    assert.equal((await env.call('POST', '/v1/sync/push', { token: a.token, headers: { 'X-Key-Id': 'abc' }, body })).status, 400);
    const wrong = { 'X-Key-Id': randomBytes(16).toString('base64') };
    const r = await env.call('POST', '/v1/sync/push', { token: a.token, headers: wrong, body });
    assert.equal(r.status, 409);
    assert.equal(r.json!.error, 'key_mismatch');
    assert.equal(typeof r.json!.epoch, 'string');
    assert.equal(typeof r.json!.jseq, 'number');
    const p = await env.call('GET', '/v1/sync/pull', { token: a.token, headers: wrong });
    assert.equal(p.status, 409);
    assert.equal((await env.db.query('SELECT 1 FROM records')).rows.length, 0, 'nada gravado');
    assert.equal((await push(env, a, h, body.changes)).status, 200);
  } finally {
    await env.close();
  }
});

test('push e pull: aparelho revogado ou pendente é barrado; outro condomínio não vê os registros', async () => {
  const { env, a, h } = await setup();
  try {
    const pend = await env.addDevice(a.condoId, { pending: true });
    assert.equal((await push(env, { ...a, token: pend.token }, h, [{ rid: rid(), baseRev: 0, blob: live() }])).status, 403);
    assert.equal((await pull(env, { ...a, token: pend.token }, h)).status, 403);
    await push(env, a, h, [{ rid: rid(), baseRev: 0, blob: live() }]);
    const b = await env.enroll();
    const hb = await keyHeader(env, b);
    assert.deepEqual((await pull(env, b, hb)).json!.changes, []);
  } finally {
    await env.close();
  }
});

test('pull: paginação por rev, hasMore, next, limit e estado final', async () => {
  const { env, a, h } = await setup();
  try {
    const rids = Array.from({ length: 5 }, rid);
    await push(env, a, h, rids.map((r) => ({ rid: r, baseRev: 0, blob: live() })));
    const p1 = await pull(env, a, h, '?since=0&limit=2');
    assert.equal(p1.status, 200);
    assert.deepEqual((p1.json!.changes as { rev: number }[]).map((c) => c.rev), [1, 2]);
    assert.equal(p1.json!.next, 2);
    assert.equal(p1.json!.hasMore, true);
    assert.equal(p1.json!.head, 5);
    assert.equal(typeof p1.json!.epoch, 'string');
    const p2 = await pull(env, a, h, '?since=2&limit=2');
    assert.deepEqual((p2.json!.changes as { rev: number }[]).map((c) => c.rev), [3, 4]);
    const p3 = await pull(env, a, h, '?since=4&limit=2');
    assert.deepEqual((p3.json!.changes as { rev: number }[]).map((c) => c.rev), [5]);
    assert.equal(p3.json!.hasMore, false);
    const first = (p1.json!.changes as { rid: string; blob: string; deleted: boolean }[])[0]!;
    assert.equal(first.rid, rids[0]);
    assert.equal(first.deleted, false);
    const end = await pull(env, a, h, '?since=5');
    assert.deepEqual(end.json!.changes, []);
    assert.equal(end.json!.next, 5);
    // Atualizar um registro o move para o fim (rev nova).
    await push(env, a, h, [{ rid: rids[0]!, baseRev: 1, blob: live() }]);
    const p4 = await pull(env, a, h, '?since=5');
    assert.deepEqual((p4.json!.changes as { rid: string; rev: number }[]).map((c) => [c.rid, c.rev]), [[rids[0], 6]]);
    for (const bad of ['?since=-1', '?since=x', '?limit=0', '?limit=1001', '?since=1&since=2']) {
      assert.equal((await pull(env, a, h, bad)).status, 400, bad);
    }
  } finally {
    await env.close();
  }
});

test('pull: página corta pelo tamanho (4 MiB em base64), sempre com ao menos um item', async () => {
  const { env, a, h } = await setup();
  try {
    // 3 blobs de 262172 B => ~349 KB cada em base64; 4 MiB cabe 11. Usa 13.
    const items = Array.from({ length: 13 }, () => ({ rid: rid(), baseRev: 0, blob: live(262_172) }));
    for (let i = 0; i < items.length; i += 4) await push(env, a, h, items.slice(i, i + 4));
    const p = await pull(env, a, h, '?since=0&limit=1000');
    const n = (p.json!.changes as unknown[]).length;
    assert.ok(n >= 1 && n < 13, `cortou a página (${n})`);
    assert.equal(p.json!.hasMore, true);
    assert.equal(p.json!.next, n);
  } finally {
    await env.close();
  }
});

test('GC: apaga tombstones com mais de 90 dias, abate bytes_used, sobe gc_rev; pull antigo dá 410', async () => {
  const { env, a, h } = await setup();
  try {
    const old = rid();
    const recent = rid();
    const keep = rid();
    await push(env, a, h, [
      { rid: old, baseRev: 0, blob: tomb(), deleted: true },
      { rid: recent, baseRev: 0, blob: tomb(), deleted: true },
      { rid: keep, baseRev: 0, blob: live() },
    ]);
    await env.db.query(`UPDATE records SET deleted_on = current_date - 91 WHERE rid = decode($1, 'hex')`, [old]);
    await env.db.query(`UPDATE records SET deleted_on = current_date - 90 WHERE rid = decode($1, 'hex')`, [recent]);
    assert.equal(await gcTombstones(env.db), 1, '90 dias exatos ainda fica');
    const c = await env.db.query<{ gc_rev: string; bytes_used: string; rev: string }>('SELECT gc_rev::text, bytes_used::text, rev::text FROM sync_condos WHERE id = $1', [a.condoId]);
    assert.equal(c.rows[0]!.gc_rev, '1');
    assert.equal(c.rows[0]!.bytes_used, String(TOMBSTONE_BYTES + LIVE_MIN_BYTES));
    assert.equal(c.rows[0]!.rev, '3', 'rev não volta');
    assert.equal(await gcTombstones(env.db), 0, 'idempotente');

    // since < gc_rev: 410. since == gc_rev ou full=1: segue.
    await env.db.query('UPDATE sync_condos SET gc_rev = 2 WHERE id = $1', [a.condoId]);
    const gone = await pull(env, a, h, '?since=1');
    assert.equal(gone.status, 410);
    assert.equal(gone.json!.error, 'resync_required');
    assert.equal(typeof gone.json!.epoch, 'string');
    assert.equal(typeof gone.json!.jseq, 'number');
    assert.equal((await pull(env, a, h, '?since=0')).status, 410);
    assert.equal((await pull(env, a, h, '?since=2')).status, 200);
    const fullRes = await pull(env, a, h, '?since=0&full=1');
    assert.equal(fullRes.status, 200);
    assert.deepEqual((fullRes.json!.changes as { rev: number }[]).map((x) => x.rev), [2, 3]);
  } finally {
    await env.close();
  }
});

test('GC em lotes apaga tudo o que venceu', async () => {
  const { env, a, h } = await setup();
  try {
    await push(env, a, h, Array.from({ length: 7 }, () => ({ rid: rid(), baseRev: 0, blob: tomb(), deleted: true })));
    await env.db.query(`UPDATE records SET deleted_on = current_date - 200`);
    assert.equal(await gcTombstones(env.db, { batch: 3 }), 7);
    assert.equal((await env.db.query('SELECT 1 FROM records')).rows.length, 0);
  } finally {
    await env.close();
  }
});

test('epoch trocado aparece nas respostas de pull e push', async () => {
  const { env, a, h } = await setup();
  try {
    const before = (await pull(env, a, h)).json!.epoch;
    const next = randomUUID();
    await env.db.query('UPDATE sync_condos SET epoch = $2 WHERE id = $1', [a.condoId, next]);
    assert.notEqual(before, next);
    assert.equal((await pull(env, a, h)).json!.epoch, next);
    assert.equal((await push(env, a, h, [{ rid: rid(), baseRev: 0, blob: live() }])).json!.epoch, next);
  } finally {
    await env.close();
  }
});

test('cotas: bytes viram rejected quota; encolher segue', async () => {
  const { env, a, h } = await setup();
  try {
    const r1 = rid();
    await push(env, a, h, [{ rid: r1, baseRev: 0, blob: live(2000) }]);
    // Simula o condomínio no limite de bytes.
    await env.db.query('UPDATE sync_condos SET bytes_used = $2 WHERE id = $1', [a.condoId, 2 * 1024 * 1024 * 1024 - 2000]);
    const res = await push(env, a, h, [
      { rid: rid(), baseRev: 0, blob: live(600) }, // cabe na folga
      { rid: r1, baseRev: 1, blob: live(600) }, // encolhe: passa
      { rid: rid(), baseRev: 0, blob: tomb(), deleted: true }, // folga restante basta
    ]);
    const st = (res.json!.results as { status: string; reason?: string }[]).map((r) => (r.reason ?? r.status));
    assert.deepEqual(st, ['ok', 'ok', 'ok'], 'cabem: folga de 2000 B');
    await env.db.query('UPDATE sync_condos SET bytes_used = $2 WHERE id = $1', [a.condoId, 2 * 1024 * 1024 * 1024]);
    const full = await push(env, a, h, [
      { rid: rid(), baseRev: 0, blob: live() },
      { rid: r1, baseRev: 3, blob: live(900) }, // cresce: estoura
      { rid: r1, baseRev: 3, blob: live(600) }, // duplicado
    ]);
    assert.deepEqual(
      (full.json!.results as { status: string; reason?: string }[]).map((r) => r.reason ?? r.status),
      ['quota', 'quota', 'duplicate_rid'],
    );
  } finally {
    await env.close();
  }
});

// --- Postgres real: concorrência ------------------------------------------------------------------------

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'TEST_DATABASE_URL não definida';

async function withRealPg(fn: (db: Db) => Promise<void>): Promise<void> {
  const schema = `t033_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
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

test('Postgres real: pushes concorrentes não deixam buraco nem repetem rev', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db });
    try {
      const a = await env.enroll();
      const b = await env.addDevice(a.condoId);
      const h = await keyHeader(env, a);
      const workers = 8;
      const perBatch = 5;
      const rounds = 4;
      const all = await Promise.all(
        Array.from({ length: workers }, async (_, w) => {
          const tok = w % 2 === 0 ? a.token : b.token;
          const revs: number[] = [];
          for (let r = 0; r < rounds; r++) {
            const res = await env.call('POST', '/v1/sync/push', {
              token: tok,
              headers: h,
              body: { changes: Array.from({ length: perBatch }, () => ({ rid: rid(), baseRev: 0, blob: live() })) },
            });
            assert.equal(res.status, 200);
            for (const it of res.json!.results as { status: string; rev: number }[]) {
              assert.equal(it.status, 'ok');
              revs.push(it.rev);
            }
          }
          return revs;
        }),
      );
      const total = workers * perBatch * rounds;
      const flat = all.flat().sort((x, y) => x - y);
      assert.deepEqual(flat, Array.from({ length: total }, (_, i) => i + 1), 'revs 1..N, sem buraco nem repetição');
      const c = await db.query<{ rev: string; n: string; mx: string }>(
        'SELECT (SELECT rev FROM sync_condos WHERE id = $1)::text AS rev, count(*)::text AS n, max(rev)::text AS mx FROM records WHERE condo_id = $1',
        [a.condoId],
      );
      assert.equal(c.rows[0]!.rev, String(total));
      assert.equal(c.rows[0]!.n, String(total));
      assert.equal(c.rows[0]!.mx, String(total));
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: dois pushes no mesmo rid com o mesmo baseRev, só um vence', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db });
    try {
      const a = await env.enroll();
      const h = await keyHeader(env, a);
      const r = rid();
      await push(env, a, h, [{ rid: r, baseRev: 0, blob: live() }]);
      const res = await Promise.all(Array.from({ length: 6 }, () => push(env, a, h, [{ rid: r, baseRev: 1, blob: live() }])));
      const st = res.map((x) => (x.json!.results as { status: string }[])[0]!.status).sort();
      assert.deepEqual(st, ['conflict', 'conflict', 'conflict', 'conflict', 'conflict', 'ok']);
    } finally {
      await env.close();
    }
  }),
);

test('Postgres real: GC concorrente com push não perde rev nem estraga bytes_used', { skip }, () =>
  withRealPg(async (db) => {
    const env = await makeEnv({ db });
    try {
      const a = await env.enroll();
      const h = await keyHeader(env, a);
      await push(env, a, h, Array.from({ length: 10 }, () => ({ rid: rid(), baseRev: 0, blob: tomb(), deleted: true })));
      await db.query(`UPDATE records SET deleted_on = current_date - 100`);
      const [, , g] = await Promise.all([
        push(env, a, h, [{ rid: rid(), baseRev: 0, blob: live() }]),
        push(env, a, h, [{ rid: rid(), baseRev: 0, blob: live() }]),
        gcTombstones(db, { batch: 4 }),
      ]);
      assert.equal(g, 10);
      const c = await db.query<{ rev: string; bytes_used: string }>('SELECT rev::text, bytes_used::text FROM sync_condos WHERE id = $1', [a.condoId]);
      assert.equal(c.rows[0]!.rev, '12');
      assert.equal(c.rows[0]!.bytes_used, String(2 * LIVE_MIN_BYTES));
    } finally {
      await env.close();
    }
  }),
);

test('cotas: número de registros por condomínio vira rejected quota; atualizar existente segue', async () => {
  const env = await makeEnv({ quotaRecords: 3 });
  try {
    const a = await env.enroll();
    const h = await keyHeader(env, a);
    const r1 = rid();
    const res = await push(env, a, h, [
      { rid: r1, baseRev: 0, blob: live() },
      { rid: rid(), baseRev: 0, blob: live() },
      { rid: rid(), baseRev: 0, blob: live() },
      { rid: rid(), baseRev: 0, blob: live() },
      { rid: rid(), baseRev: 0, blob: tomb(), deleted: true },
    ]);
    assert.deepEqual(
      (res.json!.results as { status: string; reason?: string }[]).map((r) => r.reason ?? r.status),
      ['ok', 'ok', 'ok', 'quota', 'quota'],
    );
    assert.equal(res.json!.head, 3, 'rejeitado não consome rev');
    const upd = await push(env, a, h, [{ rid: r1, baseRev: 1, blob: live(700) }]);
    assert.equal((upd.json!.results as { status: string }[])[0]!.status, 'ok');
    // Outro condomínio tem a própria cota.
    const b = await env.enroll();
    assert.equal((await push(env, b, await keyHeader(env, b), [{ rid: rid(), baseRev: 0, blob: live() }])).status, 200);
  } finally {
    await env.close();
  }
});

test('conflito com orçamento: blobs até 4 MiB de base64 por resposta; o resto vem truncated; baseRev maior não lê blob', async () => {
  const { env, a, h } = await setup();
  try {
    const rids = Array.from({ length: 13 }, rid);
    for (let i = 0; i < rids.length; i += 4) {
      const r = await push(env, a, h, rids.slice(i, i + 4).map((x) => ({ rid: x, baseRev: 0, blob: live(262_172) })));
      assert.equal(r.status, 200);
    }
    // 13 conflitos contra registros de ~350 KB cada: não devolve ~4,5 MiB de blobs, devolve no máximo 4 MiB.
    const res = await push(env, a, h, rids.map((x) => ({ rid: x, baseRev: 0, blob: live() })));
    const results = res.json!.results as { status: string; truncated?: boolean; current: { rev: number; deleted: boolean; blob?: string } }[];
    const withBlob = results.filter((r) => r.current.blob !== undefined);
    const truncated = results.filter((r) => r.truncated === true);
    assert.equal(withBlob.length + truncated.length, 13);
    assert.ok(truncated.length >= 1 && withBlob.length >= 1);
    assert.ok(withBlob.reduce((s, r) => s + r.current.blob!.length, 0) <= 4 * 1024 * 1024);
    for (const r of truncated) {
      assert.equal(r.status, 'conflict');
      assert.equal(r.current.blob, undefined);
      assert.equal(typeof r.current.rev, 'number');
      assert.equal(r.current.deleted, false);
    }
    // baseRev acima da rev atual: sem blob, truncated.
    const above = await push(env, a, h, [{ rid: rids[0]!, baseRev: 999, blob: live() }]);
    const r0 = (above.json!.results as { status: string; truncated?: boolean; current: { blob?: string } }[])[0]!;
    assert.deepEqual([r0.status, r0.truncated, r0.current.blob], ['conflict', true, undefined]);
  } finally {
    await env.close();
  }
});

test('records_count acompanha push e GC', async () => {
  const { env, a, h } = await setup();
  try {
    const t = rid();
    await push(env, a, h, [
      { rid: rid(), baseRev: 0, blob: live() },
      { rid: t, baseRev: 0, blob: tomb(), deleted: true },
      { rid: rid(), baseRev: 0, blob: live(10) }, // rejeitado
    ]);
    const count = async (): Promise<string> => (await env.db.query<{ n: string }>('SELECT records_count::text n FROM sync_condos WHERE id = $1', [a.condoId])).rows[0]!.n;
    assert.equal(await count(), '2');
    await push(env, a, h, [{ rid: t, baseRev: 2, blob: live() }]); // atualizar não conta de novo
    assert.equal(await count(), '2');
    await push(env, a, h, [{ rid: t, baseRev: 3, blob: tomb(), deleted: true }]);
    await env.db.query(`UPDATE records SET deleted_on = current_date - 100 WHERE deleted`);
    assert.equal(await gcTombstones(env.db), 1);
    assert.equal(await count(), '1');
  } finally {
    await env.close();
  }
});

test('GC rodando entre as consultas do pull: 410 (sem full) em vez de página sem os tombstones', async () => {
  const db = createPgliteDb();
  await runMigrations(db, MIGRATIONS_DIR);
  let hook: (() => Promise<void>) | null = null;
  const wrapped: Db = {
    ...db,
    query: async (sql, params) => {
      if (hook && sql.includes('length(blob)::int AS len FROM records')) {
        const h = hook;
        hook = null;
        await h();
      }
      return db.query(sql, params);
    },
  };
  const env = await makeEnv({ db: wrapped });
  try {
    const a = await env.enroll();
    const h = await keyHeader(env, a);
    await push(env, a, h, [
      { rid: rid(), baseRev: 0, blob: tomb(), deleted: true },
      { rid: rid(), baseRev: 0, blob: live() },
    ]);
    await db.query(`UPDATE records SET deleted_on = current_date - 100 WHERE deleted`);
    hook = async () => void (await gcTombstones(db));
    const raced = await pull(env, a, h, '?since=0');
    assert.equal(raced.status, 410);
    assert.equal(raced.json!.error, 'resync_required');
    // full=1 não depende dos tombstones apagados.
    hook = async () => void (await gcTombstones(db));
    assert.equal((await pull(env, a, h, '?since=0&full=1')).status, 200);
    // Aparelho revogado durante a leitura não recebe a página.
    const b = await env.addDevice(a.condoId);
    hook = async () => void (await db.query(`UPDATE devices SET revoked_on = current_date, revoked_reason = 'revoked' WHERE id = $1`, [b.deviceId]));
    const rev = await pull(env, { ...a, token: b.token }, h, '?since=0&full=1');
    assert.equal(rev.status, 403);
    assert.equal(rev.json!.error, 'revoked');
  } finally {
    await env.close();
    await db.close();
  }
});

test('full=1 pagina até o fim com gc_rev > 0, sempre a partir de since=0', async () => {
  const { env, a, h } = await setup();
  try {
    const old = rid();
    await push(env, a, h, [{ rid: old, baseRev: 0, blob: tomb(), deleted: true }]);
    await push(env, a, h, Array.from({ length: 5 }, () => ({ rid: rid(), baseRev: 0, blob: live() })));
    await env.db.query(`UPDATE records SET deleted_on = current_date - 100 WHERE deleted`);
    await gcTombstones(env.db);
    assert.equal((await pull(env, a, h, '?since=0&limit=2')).status, 410, 'sem full, since < gc_rev');
    let since = 0;
    let revs: number[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const p = await pull(env, a, h, `?since=${since}&limit=2&full=1`);
      assert.equal(p.status, 200);
      revs = revs.concat((p.json!.changes as { rev: number }[]).map((c) => c.rev));
      since = p.json!.next as number;
      if (!p.json!.hasMore) break;
    }
    assert.deepEqual(revs, [2, 3, 4, 5, 6]);
    assert.equal(since, 6);
  } finally {
    await env.close();
  }
});

test('erro antes de ler o corpo numa rota que aceita corpo fecha a conexão', async () => {
  const { env } = await setup();
  try {
    const u = new URL(env.base);
    const out = await new Promise<string>((resolve) => {
      const s = net.connect(Number(u.port), '127.0.0.1', () =>
        s.write('POST /v1/sync/push HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{"changes":[1,2,3,4]'),
      );
      let data = '';
      s.on('data', (d) => (data += d.toString()));
      s.on('close', () => resolve(data));
      s.on('error', () => resolve(data));
    });
    assert.match(out, /^HTTP\/1\.1 401/);
    assert.match(out, /connection: close/i);
  } finally {
    await env.close();
  }
});

test('decodeB64: alfabeto único, padding exato ou nenhum, forma canônica', () => {
  const ok = (v: string, n: number): void => assert.equal(decodeB64(v)?.length, n, v);
  const bad = (v: unknown): void => assert.equal(decodeB64(v), null, String(v));
  ok('AAAA', 3);
  ok('AAA=', 2);
  ok('AA==', 1);
  ok('AAA', 2); // sem padding
  ok('AA', 1);
  ok('-_-_', 3); // url-safe
  ok('+/+/', 3); // padrão
  bad('A'); // resto 1
  bad('AA='); // padding incompleto
  bad('A==='); // padding demais
  bad('AAAA='); // padding sem fechar múltiplo de 4
  bad('+_+_'); // alfabetos misturados
  bad('-/-/');
  bad('AAB='); // bits sobrando (não canônico)
  bad('AB==');
  bad('');
  bad('AA AA');
  bad(123);
  bad('A'.repeat(4100));
  assert.equal(decodeB64('A'.repeat(4100), { maxChars: 5000 })?.length, 3075);
  assert.equal(decodeB64('AAAA', { exact: 3 })?.length, 3);
  assert.equal(decodeB64('AAAA', { exact: 4 }), null);
});
