import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { appendAudit, auditHead, createCentral, dropSessions, InvalidCondoError, verifyAuditChain, withCondo } from '../../src/db-central.ts';
import type { Db, Queryable } from '../../src/db.ts';
import { createStaff, editStaff, listTeam, lockStaff, readAudit, resetStaffPassword, setStaffActive } from '../../src/db-team.ts';
import { runMigrations } from '../../src/migrate.ts';
import { MIGRATIONS_DIR } from './env.ts';

/**
 * Cenários de RLS, privilégios, FKs compostas, auditoria encadeada e funções auth_*.
 * Rodam no PGlite (central-rls.test.ts, com os papéis criados na hora) e no Postgres real (pg.test.ts,
 * com os papéis do deploy/roles.sql), com o mesmo código.
 */
export interface CentralEnv {
  /** Dono do esquema (ou superusuário): semeia dados e adultera linhas. Sob FORCE RLS o dono também precisa de withCondo. */
  admin: Db;
  /** O que a API usa (portaria_app). */
  app: Db;
  /** portaria_maint (BYPASSRLS), se houver: grava a cadeia da instalação (condo nulo). */
  maint?: Db;
}

/** Roda `Db` como outro papel (PGlite tem uma conexão só: SET ROLE em cada comando e SET LOCAL ROLE em cada transação). */
function asRole(db: Db, role: string): Db {
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    await db.exec(`SET ROLE ${role}`);
    try {
      return await fn();
    } finally {
      await db.exec('RESET ROLE');
    }
  };
  return {
    query: (sql, params) => wrap(() => db.query(sql, params)),
    exec: (sql) => wrap(() => db.exec(sql)),
    transaction: (fn) =>
      db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${role}`);
        return fn(tx);
      }),
    close: () => db.close(),
  };
}

/** PGlite com os papéis do roles.sql (sem senha) e as migrations aplicadas como superusuário. */
export async function createCentralPglite(): Promise<{ env: CentralEnv; close: () => Promise<void> }> {
  const lite = new PGlite();
  const base: Db = {
    async query<T extends object>(sql: string, params?: readonly unknown[]) {
      const r = await lite.query<T>(sql, params ? [...params] : undefined);
      return { rows: r.rows };
    },
    async exec(sql) {
      await lite.exec(sql);
    },
    transaction: (fn) =>
      lite.transaction((tx) =>
        fn({
          async query<T extends object>(sql: string, params?: readonly unknown[]) {
            const r = await tx.query<T>(sql, params ? [...params] : undefined);
            return { rows: r.rows };
          },
          async exec(sql) {
            await tx.exec(sql);
          },
        }),
      ),
    close: () => lite.close(),
  };
  await base.exec('CREATE ROLE portaria_app NOSUPERUSER NOBYPASSRLS; CREATE ROLE portaria_maint NOSUPERUSER BYPASSRLS');
  await runMigrations(base, MIGRATIONS_DIR);
  return {
    env: { admin: base, app: asRole(base, 'portaria_app'), maint: asRole(base, 'portaria_maint') },
    close: () => base.close(),
  };
}

const sha = (): Buffer => randomBytes(32);

async function seedCondo(env: CentralEnv, name = 'Condomínio'): Promise<string> {
  const id = randomUUID();
  await withCondo(env.admin, id, (q) => q.query('INSERT INTO condos (id, name) VALUES ($1, $2)', [id, name]));
  return id;
}

async function seedUser(env: CentralEnv, condoId: string, role = 'porteiro', extra: { username?: string; active?: boolean; tempExpiresAt?: Date } = {}) {
  const id = randomUUID();
  const username = extra.username ?? `u${id.replaceAll('-', '').slice(0, 12)}`;
  await withCondo(env.admin, condoId, (q) =>
    q.query(
      'INSERT INTO users (id, condo_id, username, name, role, password_hash, unit, active, temp_password_expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [id, condoId, username, 'Fulano', role, `hash-de-teste-${id}`, role === 'morador' ? '101' : null, extra.active ?? true, extra.tempExpiresAt ?? null],
    ),
  );
  return { id, username };
}

async function seedPackage(env: CentralEnv, condoId: string, receivedBy: string | null = null): Promise<string> {
  const id = randomUUID();
  await withCondo(env.admin, condoId, (q) =>
    q.query("INSERT INTO packages (id, condo_id, code, carrier, unit, received_by) VALUES ($1, $2, $3, 'correios', '101', $4)", [
      id,
      condoId,
      `C-${id.slice(0, 8)}`,
      receivedBy,
    ]),
  );
  return id;
}

const countIn = async (db: Db, condoId: string, sql: string): Promise<number> =>
  withCondo(db, condoId, async (q) => Number((await q.query<{ n: string }>(`SELECT count(*)::text AS n FROM (${sql}) x`)).rows[0]!.n));

/** O que o portaria_app consegue ler (sem sessions e access_log). */
const APP_READABLE = ['condos', 'units', 'signatures', 'packages', 'package_events', 'contacts', 'resident_invites', 'audit_log'];

type Scenario = [name: string, fn: (env: CentralEnv) => Promise<void>];

export const centralScenarios: Scenario[] = [
  [
    'RLS ENABLE + FORCE em toda tabela com condo_id (descobertas pelo catálogo); a API não é superusuário nem BYPASSRLS',
    async ({ admin, app }) => {
      const found = await admin.query<{ table_name: string }>(
        `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
          WHERE c.table_schema = current_schema() AND c.column_name = 'condo_id'`,
      );
      const tables = [...new Set([...found.rows.map((x) => x.table_name), 'condos'])].sort();
      assert.ok(tables.length >= 11, tables.join(','));
      const r = await admin.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; policies: string }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::text AS policies
           FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1)`,
        [tables],
      );
      assert.equal(r.rows.length, tables.length);
      for (const row of r.rows) {
        assert.deepEqual([row.relrowsecurity, row.relforcerowsecurity], [true, true], row.relname);
        assert.ok(Number(row.policies) >= 1, `${row.relname} sem política`);
      }
      const flags = await app.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      assert.deepEqual(flags.rows[0], { rolsuper: false, rolbypassrls: false });
    },
  ],
  [
    'sem set_config nenhuma tabela devolve linha; com set_config só as do próprio condomínio',
    async (env) => {
      const a = await seedCondo(env);
      const u = await seedUser(env, a);
      const pkg = await seedPackage(env, a, u.id);
      await withCondo(env.admin, a, async (q) => {
        await q.query("INSERT INTO units (condo_id, block, unit) VALUES ($1, '', '101')", [a]);
        await q.query("INSERT INTO contacts (condo_id, unit, entries) VALUES ($1, '101', '[{\"phone\":\"11999999999\",\"label\":\"\"}]')", [a]);
        await q.query(
          "INSERT INTO package_events (condo_id, package_id, user_id, user_name, user_role, action) VALUES ($1, $2, $3, 'Fulano', 'porteiro', 'recebido')",
          [a, pkg, u.id],
        );
        await q.query("INSERT INTO resident_invites (condo_id, code_hash, unit, expires_at) VALUES ($1, $2, '101', now() + interval '1 day')", [a, sha()]);
        await q.query("INSERT INTO signatures (condo_id, delivery_id, png, sha256) VALUES ($1, $2, '\\x89504e470d0a1a0a00'::bytea, $3)", [a, pkg, sha()]);
        await appendAudit(q, a, { actorKind: 'sistema', action: 'teste' });
      });
      for (const t of APP_READABLE) {
        const solto = await env.app.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t}`);
        assert.equal(solto.rows[0]!.n, '0', `${t} sem set_config`);
        assert.ok((await countIn(env.app, a, `SELECT 1 FROM ${t}`)) >= 1, `${t} com set_config`);
      }
      assert.equal((await env.app.query('SELECT id FROM users')).rows.length, 0);
      // app.condo_id vazio (conexão reaproveitada do pool) também não enxerga nada.
      await env.app.transaction(async (tx) => {
        await tx.query("SELECT set_config('app.condo_id', '', true)");
        assert.equal((await tx.query('SELECT 1 FROM packages')).rows.length, 0);
      });
      // O ajuste não vaza para fora da transação.
      assert.equal((await env.app.query<{ v: string | null }>("SELECT NULLIF(current_setting('app.condo_id', true), '') AS v")).rows[0]!.v, null);
    },
  ],
  [
    'condomínio A não lê nem grava em B, inclusive por FK cruzada',
    async (env) => {
      const a = await seedCondo(env, 'A');
      const b = await seedCondo(env, 'B');
      const ua = await seedUser(env, a);
      const ub = await seedUser(env, b);
      const pa = await seedPackage(env, a, ua.id);
      const pb = await seedPackage(env, b, ub.id);
      await withCondo(env.admin, b, (q) => q.query("INSERT INTO units (condo_id, block, unit) VALUES ($1, '', '202')", [b]));

      await withCondo(env.app, a, async (q) => {
        assert.equal((await q.query('SELECT id FROM packages WHERE id = $1', [pb])).rows.length, 0);
        assert.equal((await q.query('SELECT id FROM users WHERE id = $1', [ub.id])).rows.length, 0);
        assert.equal((await q.query('UPDATE packages SET unit = $2 WHERE id = $1 RETURNING id', [pb, '999'])).rows.length, 0);
        assert.equal((await q.query('DELETE FROM units WHERE condo_id = $1 RETURNING unit', [b])).rows.length, 0);
        assert.equal((await q.query("UPDATE condos SET name = 'x' WHERE id = $1 RETURNING id", [b])).rows.length, 0);
      });
      assert.equal(await countIn(env.admin, b, `SELECT 1 FROM packages WHERE unit = '999' AND condo_id = '${b}'`), 0);
      assert.equal(await countIn(env.admin, b, `SELECT 1 FROM units WHERE condo_id = '${b}'`), 1);

      // INSERT com o condo_id de outro condomínio: WITH CHECK recusa. Cada tentativa em transação própria.
      const bloqueia = (fn: (q: Queryable) => Promise<unknown>, msg: RegExp) => assert.rejects(withCondo(env.app, a, fn), msg);
      await bloqueia((q) => q.query("INSERT INTO packages (condo_id, code, carrier, unit) VALUES ($1, 'X1', 'outra', '1')", [b]), /row-level security/);
      await bloqueia((q) => q.query("INSERT INTO units (condo_id, block, unit) VALUES ($1, '', '1')", [b]), /row-level security/);
      await bloqueia((q) => appendAudit(q, b, { actorKind: 'usuario', action: 'forjada' }), /row-level security/);
      await bloqueia((q) => q.query('UPDATE packages SET condo_id = $2 WHERE id = $1', [pa, b]), /permission denied|row-level security/);
      // FK composta da assinatura (adiada): a retirada tem de ser de uma encomenda do mesmo condomínio.
      await bloqueia(
        (q) => q.query("INSERT INTO signatures (condo_id, delivery_id, png, sha256) VALUES ($1, $2, '\\x89504e470d0a1a0a00'::bytea, $3)", [a, pb, sha()]),
        /foreign key/,
      );
      // FK composta (S13): mesmo no condomínio certo, não aponta para linha de outro.
      await bloqueia(
        (q) => q.query("INSERT INTO package_events (condo_id, package_id, user_name, user_role, action) VALUES ($1, $2, 'F', 'porteiro', 'recebido')", [a, pb]),
        /foreign key/,
      );
      await bloqueia(
        (q) => q.query("INSERT INTO packages (condo_id, code, carrier, unit, received_by) VALUES ($1, 'X2', 'outra', '1', $2)", [a, ub.id]),
        /foreign key/,
      );
      await bloqueia(
        (q) => q.query("INSERT INTO users (condo_id, username, name, role, password_hash, created_by) VALUES ($1, 'cruzado1', 'F', 'porteiro', 'h', $2)", [a, ub.id]),
        /foreign key/,
      );
      await bloqueia((q) => q.query('UPDATE packages SET signature_id = $2 WHERE id = $1', [pa, randomUUID()]), /foreign key/);
      // A API não cria nem apaga condomínio.
      await bloqueia((q) => q.query("INSERT INTO condos (id, name) VALUES (gen_random_uuid(), 'novo')"), /permission denied/);
      await bloqueia((q) => q.query('DELETE FROM condos'), /permission denied/);
    },
  ],
  [
    'audit_log e package_events: sem UPDATE/DELETE para a API; a cadeia de hash detecta alteração',
    async (env) => {
      const a = await seedCondo(env);
      const u = await seedUser(env, a);
      const pkg = await seedPackage(env, a, u.id);
      await withCondo(env.app, a, async (q) => {
        await q.query(
          "INSERT INTO package_events (condo_id, package_id, user_id, user_name, user_role, action) VALUES ($1, $2, $3, 'Fulano', 'porteiro', 'recebido')",
          [a, pkg, u.id],
        );
        await appendAudit(q, a, { actorKind: 'usuario', actorUserId: u.id, action: 'um', meta: { n: 1 } });
        await appendAudit(q, a, { actorKind: 'usuario', actorUserId: u.id, action: 'dois' });
        // hash, seq e prev_hash passados pela API são ignorados: o gatilho recalcula.
        await q.query("INSERT INTO audit_log (condo_id, actor_kind, action, seq, hash, prev_hash) VALUES ($1, 'sistema', 'tres', 99, '\\xdead'::bytea, '\\xbeef'::bytea)", [a]);
      });
      const rows = await withCondo(env.app, a, async (q) => (await q.query<{ seq: string }>('SELECT seq::text AS seq FROM audit_log ORDER BY seq')).rows.map((r) => Number(r.seq)));
      assert.deepEqual(rows, [1, 2, 3]);
      assert.equal(await withCondo(env.app, a, (q) => verifyAuditChain(q, a)), null);
      const head = await withCondo(env.app, a, (q) => auditHead(q, a));
      assert.equal(head?.seq, 3);
      assert.match(head!.head, /^[0-9a-f]{16}$/);

      for (const sql of [
        "UPDATE audit_log SET action = 'x'",
        'DELETE FROM audit_log',
        "UPDATE package_events SET detail = 'x'",
        'DELETE FROM package_events',
        'DELETE FROM packages',
        'DELETE FROM signatures',
        'TRUNCATE audit_log',
      ]) {
        await assert.rejects(withCondo(env.app, a, (q) => q.query(sql)), /permission denied/, sql);
      }
      // A API não escreve linha de suporte (nem com o condo_id certo).
      await assert.rejects(
        withCondo(env.app, a, (q) => q.query("INSERT INTO audit_log (condo_id, actor_kind, actor_support, action) VALUES ($1, 'suporte', 'op', 'x')", [a])),
        /row-level security/,
      );

      // Adulteração por quem tem acesso ao banco: a cadeia acusa a primeira linha afetada.
      const edit = (sql: string) => withCondo(env.admin, a, (q) => q.query(sql));
      const check = () => withCondo(env.app, a, (q) => verifyAuditChain(q, a));
      await edit("UPDATE audit_log SET meta = '{\"n\":2}' WHERE seq = 1");
      assert.equal(await check(), 1);
      await edit("UPDATE audit_log SET meta = '{\"n\":1}' WHERE seq = 1");
      assert.equal(await check(), null);
      await edit("UPDATE audit_log SET actor_kind = 'sistema', actor_user_id = NULL WHERE seq = 2");
      assert.equal(await check(), 2);
      await edit(`UPDATE audit_log SET actor_kind = 'usuario', actor_user_id = '${u.id}' WHERE seq = 2`);
      assert.equal(await check(), null);
      // Linha apagada no meio: salto de seq.
      await edit('DELETE FROM audit_log WHERE seq = 2');
      assert.equal(await check(), 3);

      // Linha 1 apagada: a cadeia não começa mais no início.
      const c = await seedCondo(env);
      await withCondo(env.app, c, async (q) => {
        await appendAudit(q, c, { actorKind: 'sistema', action: 'um' });
        await appendAudit(q, c, { actorKind: 'sistema', action: 'dois' });
      });
      assert.equal(await withCondo(env.app, c, (q) => verifyAuditChain(q, c)), null);
      await withCondo(env.admin, c, (q) => q.query('DELETE FROM audit_log WHERE seq = 1'));
      assert.equal(await withCondo(env.app, c, (q) => verifyAuditChain(q, c)), 1);
      // action e actor_support têm charset fechado.
      await assert.rejects(withCondo(env.app, c, (q) => appendAudit(q, c, { actorKind: 'sistema', action: 'Ação Inválida' })), /check/);
    },
  ],
  [
    'cadeia da instalação (condo nulo): só o suporte grava e vê',
    async (env) => {
      if (!env.maint) return; // precisa do portaria_maint (TEST_MAINT_DATABASE_URL no Postgres real)
      const a = await seedCondo(env);
      const ins = (action: string) =>
        env.maint!.query("INSERT INTO audit_log (condo_id, actor_kind, actor_support, action) VALUES (NULL, 'suporte', 'operador', $1)", [action]);
      await ins('condo-criado');
      await ins('condo-criado');
      const seqs = await env.maint.query<{ seq: string }>('SELECT seq::text AS seq FROM audit_log WHERE condo_id IS NULL ORDER BY seq');
      assert.ok(seqs.rows.length >= 2);
      assert.equal((await env.maint.query<{ v: string | null }>('SELECT audit_verify(NULL)::text AS v')).rows[0]!.v, null);
      assert.equal(await countIn(env.app, a, 'SELECT 1 FROM audit_log WHERE condo_id IS NULL'), 0);
      await assert.rejects(
        withCondo(env.app, a, (q) => q.query("INSERT INTO audit_log (condo_id, actor_kind, action) VALUES (NULL, 'sistema', 'x')")),
        /row-level security/,
      );
    },
  ],
  [
    'a API não lê password_hash nem sessions; grava a senha mas não a devolve',
    async (env) => {
      const a = await seedCondo(env);
      const u = await seedUser(env, a, 'sindico');
      const denied = /permission denied/;
      for (const sql of [
        'SELECT password_hash FROM users',
        'SELECT * FROM users',
        "SELECT id FROM users WHERE password_hash = 'x'",
        'UPDATE users SET name = password_hash',
        'SELECT * FROM sessions',
        'SELECT 1 FROM sessions',
        'INSERT INTO sessions (token_hash, condo_id, user_id, expires_at) VALUES (NULL, NULL, NULL, now())',
        'SELECT * FROM access_log',
        'SELECT * FROM login_failures',
        'SELECT * FROM instance_settings',
        'UPDATE instance_settings SET access_log = true',
        "SELECT nextval('access_log_id_seq')",
        "UPDATE users SET username = 'trocado'",
        "UPDATE users SET password_hash = 'direto'",
        'UPDATE users SET password_hash = password_hash',
        'UPDATE users SET condo_id = condo_id',
        "UPDATE packages SET code = 'x'",
        'UPDATE packages SET condo_id = condo_id',
        'UPDATE resident_invites SET code_hash = code_hash',
        'SELECT maint_purge_login_failures()',
      ]) {
        await assert.rejects(withCondo(env.app, a, (q) => q.query(sql)), denied, sql);
      }
      await withCondo(env.app, a, async (q) => {
        const r = await q.query<{ username: string }>('SELECT id, condo_id, username, name, role, active FROM users WHERE id = $1', [u.id]);
        assert.equal(r.rows[0]?.username, u.username);
        assert.equal((await q.query<{ ok: boolean }>('SELECT auth_set_password($1, $2, NULL) AS ok', [u.id, 'hash-novo-de-teste'])).rows[0]!.ok, true);
      });
      await assert.rejects(
        withCondo(env.app, a, (q) => q.query('UPDATE users SET name = $2 WHERE id = $1 RETURNING password_hash', [u.id, 'x'])),
        denied,
      );
      // Foi gravada de verdade (quem vê é a função auth_login).
      assert.equal((await createCentral(env.app).auth.login(u.username, '10.0.0.0/24'))?.password_hash, 'hash-novo-de-teste');
    },
  ],
  [
    'equipe (PR 6) com o papel da API: criar, editar, redefinir, desativar e auditoria só alcançam o próprio condomínio; auth_set_password é escopada',
    async (env) => {
      const a = await seedCondo(env, 'A');
      const b = await seedCondo(env, 'B');
      const sa = await seedUser(env, a, 'sindico');
      const sb = await seedUser(env, b, 'sindico');
      const central = createCentral(env.app);
      const made = await withCondo(env.app, a, (q) => createStaff(q, a, sa.id, { username: 'equipe.a1', name: 'Ana', role: 'porteiro', hash: 'hash-prov-1' }));
      assert.equal(made.user.mustChangePassword, true);
      assert.ok(new Date(made.expiresAt).getTime() > Date.now() + 71 * 3_600_000);
      // O usuário é único na instalação: o mesmo nome em B é recusado com o mesmo erro, sem revelar de quem é.
      await assert.rejects(withCondo(env.app, b, (q) => createStaff(q, b, sb.id, { username: 'equipe.a1', name: 'X', role: 'porteiro', hash: 'h' })), { code: 'usuario_indisponivel' });

      assert.equal((await withCondo(env.app, a, (q) => listTeam(q, a))).length, 2);
      assert.equal((await withCondo(env.app, b, (q) => listTeam(q, b))).length, 1);
      // Alvo de outro condomínio: invisível (404 na rota), e a função de senha não o alcança.
      assert.equal(await withCondo(env.app, b, (q) => lockStaff(q, b, made.user.id)), null);
      const cross = await withCondo(env.app, b, async (q) => (await q.query<{ ok: boolean }>('SELECT auth_set_password($1, $2, 72) AS ok', [made.user.id, 'hash-invasor'])).rows[0]!.ok);
      assert.equal(cross, false);
      assert.equal((await central.auth.login('equipe.a1', '10.0.0.0/24'))?.password_hash, 'hash-prov-1');
      // Sem condomínio na transação, a função recusa.
      await assert.rejects(env.app.query('SELECT auth_set_password($1, $2, NULL)', [made.user.id, 'x']), /condo_ausente/);

      const target = (await withCondo(env.app, a, (q) => lockStaff(q, a, made.user.id)))!;
      const promoted = await withCondo(env.app, a, (q) => editStaff(q, a, sa.id, target, { role: 'subsindico' }));
      // Ainda com a provisória: a promoção mantém o prazo de 72 h (S7).
      assert.deepEqual([promoted.role, promoted.mustChangePassword, promoted.tempPasswordExpiresAt !== null], ['subsindico', true, true]);
      await withCondo(env.app, a, async (q) => {
        await resetStaffPassword(q, a, sa.id, (await lockStaff(q, a, made.user.id))!, 'hash-prov-2');
        await setStaffActive(q, a, sa.id, (await lockStaff(q, a, made.user.id))!, false);
      });
      assert.equal((await central.auth.login('equipe.a1', '10.0.0.0/24'))?.password_hash, 'hash-prov-2');
      const page = await withCondo(env.app, a, (q) => readAudit(q, a, null, 50));
      assert.deepEqual(page.items.map((i) => i.action).reverse(), ['usuario-criado', 'papel-alterado', 'senha-redefinida', 'usuario-desativado']);
      assert.equal(page.chain?.badSeq, null);
      assert.equal((await withCondo(env.app, b, (q) => readAudit(q, b, null, 50))).items.length, 0);
    },
  ],
  [
    'funções auth_*: SECURITY DEFINER com search_path fixo, dono portaria_maint, EXECUTE só para a API',
    async ({ admin }) => {
      const r = await admin.query<{ proname: string; prosecdef: boolean; proconfig: string[] | null; owner: string; proacl: string[] | null }>(
        `SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, p.proacl::text[] AS proacl
           FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname LIKE 'auth\\_%'`,
      );
      assert.deepEqual(
        r.rows.map((x) => x.proname).sort(),
        ['auth_drop_sessions', 'auth_fail', 'auth_hidden', 'auth_invite_condo', 'auth_lock_state', 'auth_login', 'auth_logout', 'auth_ok', 'auth_session', 'auth_set_password', 'auth_touch'],
      );
      for (const f of r.rows) {
        assert.equal(f.prosecdef, true, f.proname);
        assert.deepEqual(f.proconfig, ['search_path=pg_catalog, public, pg_temp'], f.proname);
        assert.equal(f.owner, 'portaria_maint', f.proname);
        assert.ok(f.proacl, `${f.proname} sem ACL (EXECUTE para PUBLIC)`);
        assert.ok(f.proacl.every((e) => !e.startsWith('=')), `${f.proname} com EXECUTE para PUBLIC`);
        assert.ok(f.proacl.some((e) => e.startsWith('portaria_app=X')), f.proname);
      }
      const trg = await admin.query<{ proconfig: string[] | null; owner: string }>(
        "SELECT proconfig, pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'audit_chain_trg' AND pronamespace = current_schema()::regnamespace",
      );
      assert.deepEqual(trg.rows[0]?.proconfig, ['search_path=pg_catalog, public, pg_temp']);
      assert.equal(trg.rows[0]?.owner, 'portaria_maint');
      // O maint é dono das funções, mas não fica com CREATE no schema (a migration concede e revoga).
      assert.equal((await admin.query<{ v: boolean }>("SELECT has_schema_privilege('portaria_maint', current_schema(), 'CREATE') AS v")).rows[0]!.v, false);
      // A sequence do access_log não é da API; o expurgo do login_failures é só do maint.
      assert.equal((await admin.query<{ v: boolean }>("SELECT has_sequence_privilege('portaria_app', 'access_log_id_seq', 'USAGE') AS v")).rows[0]!.v, false);
      const purge = await admin.query<{ owner: string; v: boolean }>(
        "SELECT pg_get_userbyid(proowner) AS owner, has_function_privilege('portaria_app', oid, 'EXECUTE') AS v FROM pg_proc WHERE proname = 'maint_purge_login_failures' AND pronamespace = current_schema()::regnamespace",
      );
      assert.deepEqual(purge.rows[0], { owner: 'portaria_maint', v: false });
    },
  ],
  [
    'auth_login, auth_session, auth_fail, auth_ok e auth_touch funcionam com FORCE RLS, sem condomínio na transação',
    async (env) => {
      const central = createCentral(env.app);
      const a = await seedCondo(env);
      const u = await seedUser(env, a, 'porteiro');
      const tok = sha();
      const exp = new Date(Date.now() + 3_600_000);
      const P = '10.0.0.0/24';

      const l = await central.auth.login(u.username, P);
      assert.equal(l?.user_id, u.id);
      assert.equal(l?.condo_id, a);
      assert.equal(l?.condo_status, 'ativo');
      assert.match(l!.password_hash!, /^hash-de-teste-/);
      assert.equal(await central.auth.login('naoexiste', P), null);
      // O prefixo é obrigatório e não vazio.
      await assert.rejects(central.auth.login(u.username, ''), /ip_prefix_obrigatorio/);
      await assert.rejects(central.auth.fail(u.username, ''), /ip_prefix_obrigatorio/);
      await assert.rejects(central.auth.ok(u.id, sha(), exp, ''), /ip_prefix_obrigatorio/);
      await assert.rejects(central.auth.lockState(u.username, ''), /ip_prefix_obrigatorio/);

      assert.equal(await central.auth.session(tok), null);
      await central.auth.ok(u.id, tok, exp, P);
      const s = await central.auth.session(tok);
      assert.deepEqual(
        [s?.user_id, s?.condo_id, s?.username, s?.role, s?.auto_lock_minutes, s?.must_change_password],
        [u.id, a, u.username, 'porteiro', 5, true],
      );
      const antes = s!.last_seen_at.getTime();
      await new Promise((ok) => setTimeout(ok, 15));
      assert.equal(await central.auth.touch(tok), true);
      assert.ok((await central.auth.session(tok))!.last_seen_at.getTime() > antes);

      // Limite absoluto: no máximo 12 h; sessão vencida não volta nem é renovada.
      await assert.rejects(central.auth.ok(u.id, sha(), new Date(Date.now() + 13 * 3_600_000), P), /sessao_longa_demais/);
      // Morador: 90 dias no total (89 passa, 91 não) e 30 dias de inatividade; equipe continua em 12 h.
      const m = await seedUser(env, a, 'morador');
      await assert.rejects(central.auth.ok(m.id, sha(), new Date(Date.now() + 91 * 86_400_000), P), /sessao_longa_demais/);
      const mt = sha();
      await central.auth.ok(m.id, mt, new Date(Date.now() + 89 * 86_400_000), P);
      assert.equal((await central.auth.session(mt))?.auto_lock_minutes, 30 * 24 * 60);
      await withCondo(env.admin, a, (q) => q.query("UPDATE sessions SET last_seen_at = now() - interval '29 days' WHERE token_hash = $1", [mt]));
      assert.equal(await central.auth.touch(mt), true);
      await withCondo(env.admin, a, (q) => q.query("UPDATE sessions SET last_seen_at = now() - interval '30 days 1 second' WHERE token_hash = $1", [mt]));
      assert.equal(await central.auth.touch(mt), false);
      // Tela oculta: não derruba morador (auth_hidden não faz nada e hidden_expired fica falso).
      await central.auth.hidden(mt);
      await withCondo(env.admin, a, (q) => q.query("UPDATE sessions SET hidden_at = now() - interval '5 minutes' WHERE token_hash = $1", [mt]));
      assert.equal((await central.auth.session(mt))?.hidden_expired, false);
      const old = sha();
      await central.auth.ok(u.id, old, new Date(Date.now() - 1000), P);
      assert.equal(await central.auth.session(old), null);
      assert.equal(await central.auth.touch(old), false);
      // Inativa além do auto_lock_minutes: touch recusa.
      const idle = sha();
      await central.auth.ok(u.id, idle, exp, P);
      await withCondo(env.admin, a, (q) => q.query("UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE token_hash = $1", [idle]));
      assert.equal(await central.auth.touch(idle), false);
      assert.equal(await central.auth.touch(sha()), false);

      // Erros: 5 travam o par (usuário, prefixo); outro prefixo não; o acerto zera só o par.
      for (let i = 0; i < 4; i++) assert.deepEqual(await central.auth.fail(u.username, P), { lockedUntil: null, accountCeiling: false });
      const until = (await central.auth.fail(u.username, P)).lockedUntil;
      assert.ok(until && until.getTime() > Date.now() && until.getTime() <= Date.now() + 61_000);
      assert.ok(await central.auth.lockState(u.username, P));
      const locked = await central.auth.login(u.username, P);
      assert.equal(locked?.password_hash, null);
      assert.ok(locked?.locked_until);
      assert.match((await central.auth.login(u.username, '20.0.0.0/24'))!.password_hash!, /^hash-de-teste-/);
      assert.equal(await central.auth.lockState(u.username, '20.0.0.0/24'), null);
      // Par travado não abre sessão, nem com a senha certa.
      await assert.rejects(central.auth.ok(u.id, sha(), exp, P), /conta_travada/);
      await central.auth.ok(u.id, sha(), exp, '20.0.0.0/24');
      // Passado o tempo da trava, o acerto abre e zera o par.
      await env.admin.query("UPDATE login_failures SET locked_until = now() - interval '1 second' WHERE username = $1", [u.username]);
      await central.auth.ok(u.id, sha(), exp, P);
      assert.equal((await env.admin.query('SELECT 1 FROM login_failures WHERE username = $1 AND ip_prefix = $2', [u.username, P])).rows.length, 0);

      // Usuário inexistente cai no mesmo caminho: trava igual, e a trava é consultável.
      const ghost = `fantasma${randomUUID().slice(0, 6)}`;
      for (let i = 0; i < 4; i++) assert.equal((await central.auth.fail(ghost, P)).lockedUntil, null);
      assert.ok((await central.auth.fail(ghost, P)).lockedUntil);
      assert.ok(await central.auth.lockState(ghost, P));

      // Teto por conta: 100 erros na última hora, somando prefixos, acende o alerta (sem travar o par).
      const victim = `alvo${randomUUID().slice(0, 6)}`;
      let last = { lockedUntil: null as Date | null, accountCeiling: false };
      for (let i = 0; i < 100; i++) {
        last = await central.auth.fail(victim, `p${i % 20}`);
        assert.equal(last.accountCeiling, i === 99, `erro ${i + 1}`);
      }
      // Expurgo do que ficou velho (função do maint; a API não executa).
      if (env.maint) {
        await env.admin.query("UPDATE login_failures SET last_at = now() - interval '2 days' WHERE username = $1", [victim]);
        const n = await env.maint.query<{ n: string }>('SELECT maint_purge_login_failures()::text AS n');
        assert.ok(Number(n.rows[0]!.n) >= 20);
      }

      // Logout.
      await central.auth.logout(tok);
      assert.equal(await central.auth.session(tok), null);

      // No máximo 5 sessões: a mais antiga cai.
      const u2 = await seedUser(env, a, 'porteiro');
      const toks = Array.from({ length: 6 }, sha);
      for (const t of toks) await central.auth.ok(u2.id, t, exp, P);
      assert.equal(await central.auth.session(toks[0]!), null);
      for (const t of toks.slice(1)) assert.ok(await central.auth.session(t));

      // auth_drop_sessions só age no condomínio da transação; fora de withCondo é erro.
      const b = await seedCondo(env);
      await assert.rejects(env.app.query('SELECT auth_drop_sessions($1, NULL)', [u2.id]), /condo_ausente/);
      await withCondo(env.app, b, (q) => dropSessions(q, u2.id));
      assert.ok(await central.auth.session(toks[5]!), 'de outro condomínio não derruba');
      await withCondo(env.app, a, (q) => dropSessions(q, u2.id, toks[5]!));
      assert.ok(await central.auth.session(toks[5]!));
      assert.equal(await central.auth.session(toks[4]!), null);
      await withCondo(env.app, a, (q) => dropSessions(q, u2.id));
      assert.equal(await central.auth.session(toks[5]!), null);

      // Desativado, suspenso, inexistente e provisória vencida não abrem sessão.
      const off = await seedUser(env, a, 'porteiro', { active: false });
      await assert.rejects(central.auth.ok(off.id, sha(), exp, P), /usuario_indisponivel/);
      await assert.rejects(central.auth.ok(randomUUID(), sha(), exp, P), /usuario_indisponivel/);
      const expired = await seedUser(env, a, 'porteiro', { tempExpiresAt: new Date(Date.now() - 1000) });
      await assert.rejects(central.auth.ok(expired.id, sha(), exp, P), /senha_provisoria_expirada/);
      const susp = await seedCondo(env);
      const us = await seedUser(env, susp, 'porteiro');
      await withCondo(env.admin, susp, (q) => q.query("UPDATE condos SET status = 'suspenso' WHERE id = $1", [susp]));
      await assert.rejects(central.auth.ok(us.id, sha(), exp, P), /usuario_indisponivel/);
      assert.equal((await central.auth.login(us.username, P))?.condo_status, 'suspenso');
    },
  ],
  [
    'access_log desligado não grava; ligado grava só login de conta existente (ok e erro) e a API não lê',
    async (env) => {
      const central = createCentral(env.app);
      const a = await seedCondo(env);
      const u = await seedUser(env, a, 'porteiro');
      const logins = () => countIn(env.admin, a, `SELECT 1 FROM access_log WHERE condo_id = '${a}'`);
      const exp = new Date(Date.now() + 60_000);
      const IP = '203.0.113.9:5555';
      assert.equal((await env.admin.query<{ access_log: boolean }>('SELECT access_log FROM instance_settings')).rows[0]!.access_log, false);
      await central.auth.fail(u.username, 'p', IP);
      await central.auth.ok(u.id, sha(), exp, 'p', IP);
      assert.equal(await logins(), 0);
      await env.admin.query('UPDATE instance_settings SET access_log = true');
      try {
        await central.auth.ok(u.id, sha(), exp, 'p'); // sem IP: nada
        assert.equal(await logins(), 0);
        await central.auth.fail(`inexistente${randomUUID().slice(0, 6)}`, 'p', IP); // conta que não existe: nada
        assert.equal(await logins(), 0);
        await central.auth.fail(u.username, 'p', IP);
        await central.auth.ok(u.id, sha(), exp, 'p', IP);
        const r = await withCondo(env.admin, a, (q) => q.query<{ ok: boolean; ip: string; user_id: string }>('SELECT ok, ip, user_id FROM access_log ORDER BY id'));
        assert.deepEqual(
          r.rows.map((x) => [x.ok, x.ip, x.user_id]),
          [
            [false, IP, u.id],
            [true, IP, u.id],
          ],
        );
      } finally {
        await env.admin.query('UPDATE instance_settings SET access_log = false');
      }
    },
  ],
  [
    'regras do esquema: um síndico ativo por condomínio, usuário único na instalação, morador exige apto, duplicado pendente',
    async (env) => {
      const a = await seedCondo(env);
      const b = await seedCondo(env);
      const s1 = await seedUser(env, a, 'sindico');
      await assert.rejects(seedUser(env, a, 'sindico'), /duplicate key|unique/);
      await seedUser(env, b, 'sindico'); // outro condomínio pode
      await withCondo(env.admin, a, (q) => q.query('UPDATE users SET active = false WHERE id = $1', [s1.id]));
      await seedUser(env, a, 'sindico'); // o antigo saiu: troca de síndico
      const dup = await seedUser(env, a, 'porteiro');
      await assert.rejects(seedUser(env, b, 'porteiro', { username: dup.username }), /duplicate key|unique/);
      await assert.rejects(
        withCondo(env.admin, a, (q) => q.query("INSERT INTO users (condo_id, username, name, role, password_hash) VALUES ($1, 'moradorx', 'M', 'morador', 'h')", [a])),
        /check/,
      );
      await assert.rejects(
        withCondo(env.admin, a, (q) => q.query("INSERT INTO users (condo_id, username, name, role, password_hash, unit) VALUES ($1, 'portx', 'M', 'porteiro', 'h', '1')", [a])),
        /check/,
      );
      // Duplicado pendente é regra do banco; depois de entregue o código pode voltar.
      const p = await seedPackage(env, a);
      const code = (await withCondo(env.admin, a, (q) => q.query<{ code: string }>('SELECT code FROM packages WHERE id = $1', [p]))).rows[0]!.code;
      await assert.rejects(
        withCondo(env.app, a, (q) => q.query("INSERT INTO packages (condo_id, code, carrier, unit) VALUES ($1, $2, 'outra', '1')", [a, code])),
        /duplicate key|unique/,
      );
      await withCondo(env.app, a, async (q) => {
        await q.query("UPDATE packages SET status = 'entregue' WHERE id = $1", [p]);
        await q.query("INSERT INTO packages (condo_id, code, carrier, unit) VALUES ($1, $2, 'outra', '1')", [a, code]);
      });
    },
  ],
  [
    'withCondo recusa id que não é uuid',
    async ({ app }) => {
      await assert.rejects(withCondo(app, "x'); DROP TABLE users; --", async () => 1), InvalidCondoError);
      await assert.rejects(withCondo(app, '', async () => 1), InvalidCondoError);
    },
  ],
  [
    'PR 4: retirada idempotente (signatures.client_op_id único por condomínio, par com o hash) e a API grava sem UPDATE em eventos',
    async (env) => {
      const a = await seedCondo(env);
      const u = await seedUser(env, a);
      const pkg = await seedPackage(env, a, u.id);
      const op = randomUUID();
      const png = "'\\x89504e470d0a1a0a00'::bytea";
      const ins = (id: string, opId: string | null, hash: Buffer | null) =>
        withCondo(env.app, a, (q) =>
          q.query(`INSERT INTO signatures (condo_id, delivery_id, png, sha256, client_op_id, client_op_hash) VALUES ($1, $2, ${png}, $3, $4, $5)`, [a, id, sha(), opId, hash]),
        );
      await ins(pkg, op, sha());
      const pkg2 = await seedPackage(env, a, u.id);
      await assert.rejects(ins(pkg2, op, sha()), /duplicate key|unique/);
      await assert.rejects(ins(pkg2, op, null), /check|violates/);
      await assert.rejects(ins(pkg2, null, sha()), /check|violates/);
      // A API só acrescenta eventos: nem UPDATE nem DELETE em package_events.
      await assert.rejects(withCondo(env.app, a, (q) => q.query("UPDATE package_events SET detail = 'x'")), /permission denied/);
      await assert.rejects(withCondo(env.app, a, (q) => q.query('DELETE FROM package_events')), /permission denied/);
      // Outro condomínio pode reutilizar o mesmo id de operação.
      const b = await seedCondo(env);
      const ub = await seedUser(env, b);
      const pb = await seedPackage(env, b, ub.id);
      await withCondo(env.app, b, (q) =>
        q.query(`INSERT INTO signatures (condo_id, delivery_id, png, sha256, client_op_id, client_op_hash) VALUES ($1, $2, ${png}, $3, $4, $5)`, [b, pb, sha(), op, sha()]),
      );
    },
  ],
];
