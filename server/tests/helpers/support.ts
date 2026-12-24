import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateNewPassword } from '../../../shared/domain/password.ts';
import { runCli } from '../../src/cli/run.ts';
import type { Db } from '../../src/db.ts';
import { verifyAuditChain, withCondo } from '../../src/db-central.ts';
import { createPasswordService } from '../../src/password.ts';
import type { CentralEnv } from './central.ts';

/**
 * Cenários da CLI de suporte (ID-084). Rodam no PGlite (support.test.ts) e no Postgres real (pg.test.ts, com
 * TEST_MAINT_DATABASE_URL). A CLI recebe a conexão do portaria_maint (`env.maint`), como no serviço `support`.
 */
const passwords = createPasswordService({ params: { logN: 10, r: 8, p: 3 } });

export interface Run {
  code: number;
  out: string;
  err: string;
}

export async function cli(db: Db, args: string[], ssh?: string): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { db, passwords, out: (l) => out.push(l), err: (l) => err.push(l), ...(ssh ? { ssh } : {}) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

export const POR = ['--por', 'Operador Teste'];
// Só letras (um usuário com 8 ou mais dígitos é recusado como possível CPF ou telefone).
export const uniq = (): string => Array.from(randomUUID().replaceAll('-', '').slice(0, 10), (c) => String.fromCharCode(97 + (parseInt(c, 16) % 26))).join('');

/** A única linha de senha provisória da saída. */
export function tempOf(out: string): string {
  const m = [...out.matchAll(/Senha provisória \(aparece só agora, vale 72 h\): (\S+)$/gm)];
  assert.equal(m.length, 1, 'a provisória aparece uma vez');
  return m[0]![1]!;
}

export async function newCondo(db: Db, name = 'Condomínio Suporte'): Promise<string> {
  const r = await cli(db, ['condo', 'criar', '--nome', name, ...POR]);
  assert.equal(r.code, 0, r.err);
  return /Condomínio criado: (\S+)/.exec(r.out)![1]!;
}

export async function newSindico(db: Db, condo: string, user = `sind${uniq()}`): Promise<{ user: string; temp: string }> {
  const r = await cli(db, ['sindico', 'criar', '--condo', condo, '--usuario', user, '--nome', 'Síndico Teste', ...POR]);
  assert.equal(r.code, 0, r.err);
  return { user, temp: tempOf(r.out) };
}

export const q = async <T extends object>(db: Db, sql: string, params?: readonly unknown[]): Promise<T[]> => (await db.query<T>(sql, params)).rows;
export const count = async (db: Db, sql: string, params?: readonly unknown[]): Promise<number> =>
  Number((await q<{ n: string }>(db, `SELECT count(*)::text AS n FROM (${sql}) x`, params))[0]!.n);

export async function seedSession(db: Db, condo: string, userId: string, expired = false): Promise<void> {
  const created = expired ? "now() - interval '2 days'" : "now() - interval '1 minute'";
  const expires = expired ? "now() - interval '47 hours'" : "now() + interval '1 hour'";
  await db.query(
    `INSERT INTO sessions (token_hash, condo_id, user_id, created_at, last_seen_at, expires_at)
     VALUES (sha256(gen_random_uuid()::text::bytea), $1, $2, ${created}, now(), ${expires})`,
    [condo, userId],
  );
}

export async function userId(db: Db, username: string): Promise<string> {
  return (await q<{ id: string }>(db, 'SELECT id FROM users WHERE username = $1', [username]))[0]!.id;
}

/**
 * Recua `at` das linhas até `upToSeq` e recalcula os hashes da cadeia (o hash cobre `at` e `meta`), a partir do prev_hash da
 * primeira linha: simula auditoria antiga, ou uma adulteração "bem feita" que mantém a cadeia coerente, sem quebrar o hash.
 */
async function rehash(db: Db, condo: string, upToSeq = 0, days = 0): Promise<void> {
  await db.exec(`
    DO $$
    DECLARE r audit_log; prev bytea;
    BEGIN
      FOR r IN SELECT * FROM audit_log WHERE condo_id = '${condo}' ORDER BY seq LOOP
        IF r.seq <= ${upToSeq} THEN r.at := r.at - interval '${days} days'; END IF;
        IF prev IS NOT NULL THEN r.prev_hash := prev; END IF;
        r.hash := audit_line_hash(r);
        UPDATE audit_log SET at = r.at, prev_hash = r.prev_hash, hash = r.hash, meta = r.meta WHERE id = r.id;
        prev := r.hash;
      END LOOP;
    END $$`);
}
export const backdate = (db: Db, condo: string, upToSeq: number, days: number): Promise<void> => rehash(db, condo, upToSeq, days);

type Scenario = [name: string, fn: (env: CentralEnv) => Promise<void>];

export const supportScenarios: Scenario[] = [
  [
    'CLI: roda como portaria_maint (BYPASSRLS)',
    async ({ maint }) => {
      if (!maint) return;
      const r = await q<{ u: string; b: boolean }>(maint, 'SELECT current_user::text AS u, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS b');
      assert.deepEqual({ ...r[0] }, { u: 'portaria_maint', b: true });
    },
  ],
  [
    'CLI: sem --por (ou com --por inválido) recusa, não grava nada e sai com código ≠ 0',
    async ({ maint }) => {
      if (!maint) return;
      const before = await count(maint, 'SELECT 1 FROM audit_log');
      const cmds = [['condo', 'criar', '--nome', 'X'], ['condo', 'listar'], ['auditoria', '--condo', 'instalacao'], ['expurgar'], ['usuario', 'desbloquear', '--usuario', 'abc']];
      for (const c of cmds) {
        const r = await cli(maint, c);
        assert.notEqual(r.code, 0, c.join(' '));
        assert.match(r.err, /--por/);
      }
      for (const por of ['', ' ', 'a;b', "x'y", '<b>', ' começa', 'a'.repeat(61)]) {
        const r = await cli(maint, ['condo', 'listar', '--por', por]);
        assert.notEqual(r.code, 0, JSON.stringify(por));
      }
      assert.equal((await cli(maint, [])).code, 2);
      assert.equal((await cli(maint, ['coisa', 'qualquer', ...POR])).code, 2);
      assert.equal((await cli(maint, ['condo', 'criar', '--nome', 'X', '--por', 'Op', '--nada', '1'])).code, 2);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log'), before);
    },
  ],
  [
    'condo criar e condo listar: auditam (a leitura vai para a cadeia da instalação)',
    async ({ maint }) => {
      if (!maint) return;
      const id = await newCondo(maint, `Cond ${uniq()}`);
      const row = (await q<{ actor_kind: string; actor_support: string; action: string; seq: string }>(maint, 'SELECT actor_kind, actor_support, action, seq::text AS seq FROM audit_log WHERE condo_id = $1', [id]))[0]!;
      assert.deepEqual({ ...row }, { actor_kind: 'suporte', actor_support: 'Operador Teste', action: 'condo-criar', seq: '1' });
      const before = await count(maint, "SELECT 1 FROM audit_log WHERE condo_id IS NULL AND action = 'leitura'");
      const r = await cli(maint, ['condo', 'listar', ...POR]);
      assert.equal(r.code, 0);
      assert.match(r.out, new RegExp(`${id}  ativo  sem síndico`));
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id IS NULL AND action = 'leitura'"), before + 1);
      assert.equal((await cli(maint, ['condo', 'criar', '--nome', '', ...POR])).code, 1);
      assert.equal((await cli(maint, ['condo', 'criar', '--nome', 'x'.repeat(81), ...POR])).code, 1);
    },
  ],
  [
    'sindico criar: provisória uma vez, 72 h, must_change, scrypt; nunca em erro nem na auditoria; só um síndico ativo',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const user = `sind${uniq()}`;
      const r = await cli(maint, ['sindico', 'criar', '--condo', condo, '--usuario', user, '--nome', 'Maria Síndica', ...POR]);
      assert.equal(r.code, 0, r.err);
      const temp = tempOf(r.out);
      assert.match(r.out, /em mãos|canal privado/);
      assert.equal(r.err, '');
      // Sorteada com folga sobre a regra de administração (12+), com número, maiúscula e especial.
      assert.ok(temp.length >= 16);
      assert.equal(validateNewPassword(temp, { admin: true, username: user }), null);

      const u = (await q<{ id: string; role: string; must_change_password: boolean; password_hash: string; hours: string }>(
        maint,
        'SELECT id, role, must_change_password, password_hash, (extract(epoch FROM temp_password_expires_at - now()) / 3600)::text AS hours FROM users WHERE username = $1',
        [user],
      ))[0]!;
      assert.equal(u.role, 'sindico');
      assert.equal(u.must_change_password, true);
      assert.ok(Number(u.hours) > 71.9 && Number(u.hours) <= 72, u.hours);
      assert.match(u.password_hash, /^scrypt\$10\$8\$3\$/);
      assert.ok(await passwords.verify(temp, u.password_hash));
      assert.ok(!u.password_hash.includes(temp));

      const a = await q<{ action: string; target_user_id: string; actor_kind: string }>(maint, "SELECT action, target_user_id, actor_kind FROM audit_log WHERE condo_id = $1 AND action = 'sindico-criar'", [condo]);
      assert.equal(a.length, 1);
      assert.equal(a[0]!.target_user_id, u.id);
      assert.equal(a[0]!.actor_kind, 'suporte');
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${temp}%`]), 0);

      // Segundo síndico ativo: recusa, sem senha nova na saída, sem linha de auditoria.
      const again = await cli(maint, ['sindico', 'criar', '--condo', condo, '--usuario', `outro${uniq()}`, '--nome', 'Outro', ...POR]);
      assert.equal(again.code, 1);
      assert.match(again.err, /síndico ativo/);
      assert.ok(!again.out.includes('provisória') && !again.err.includes(temp));
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'sindico-criar'", [condo]), 1);
      // Condomínio inexistente, usuário inválido ou reservado, id inválido, nome ausente.
      assert.match((await cli(maint, ['sindico', 'criar', '--condo', randomUUID(), '--usuario', `x${uniq()}`, '--nome', 'N', ...POR])).err, /não encontrado/);
      assert.equal((await cli(maint, ['sindico', 'criar', '--condo', condo, '--usuario', 'A', '--nome', 'N', ...POR])).code, 1);
      assert.equal((await cli(maint, ['sindico', 'criar', '--condo', condo, '--usuario', 'admin', '--nome', 'N', ...POR])).code, 1);
      assert.equal((await cli(maint, ['sindico', 'criar', '--condo', 'nao-uuid', '--usuario', 'abcd', '--nome', 'N', ...POR])).code, 1);
      assert.equal((await cli(maint, ['sindico', 'criar', '--condo', condo, '--usuario', 'abcd', ...POR])).code, 2);
    },
  ],
  [
    'sindico trocar: desativa o atual, derruba as sessões, cria ou promove o novo; sempre um síndico ativo',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const outroCondo = await newCondo(maint);
      const old = await newSindico(maint, condo);
      const oldId = await userId(maint, old.user);
      await seedSession(maint, condo, oldId);
      await seedSession(maint, condo, oldId);
      const novo = `novo${uniq()}`;
      const r = await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', novo, '--nome', 'Novo Síndico', ...POR]);
      assert.equal(r.code, 0, r.err);
      const temp = tempOf(r.out);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [oldId]), 0);
      assert.equal((await q<{ active: boolean }>(maint, 'SELECT active FROM users WHERE id = $1', [oldId]))[0]!.active, false);
      assert.equal(await count(maint, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condo]), 1);
      const nu = (await q<{ role: string; must_change_password: boolean; password_hash: string }>(maint, 'SELECT role, must_change_password, password_hash FROM users WHERE username = $1', [novo]))[0]!;
      assert.deepEqual([nu.role, nu.must_change_password], ['sindico', true]);
      assert.ok(await passwords.verify(temp, nu.password_hash));
      const aud = (await q<{ meta: { anterior: string } }>(maint, "SELECT meta FROM audit_log WHERE condo_id = $1 AND action = 'sindico-substituir'", [condo]))[0]!;
      assert.equal(aud.meta.anterior, oldId);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${temp}%`]), 0);

      // Promove um porteiro existente do mesmo condomínio (com sessão); o síndico atual cai de novo.
      const porteiro = `port${uniq()}`;
      await maint.query("INSERT INTO users (condo_id, username, name, role, password_hash) VALUES ($1, $2, 'Zé Porteiro', 'porteiro', 'x')", [condo, porteiro]);
      const pid = await userId(maint, porteiro);
      await seedSession(maint, condo, pid);
      const p = await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', porteiro, ...POR]);
      assert.equal(p.code, 0, p.err);
      assert.equal((await q<{ role: string }>(maint, 'SELECT role FROM users WHERE id = $1', [pid]))[0]!.role, 'sindico');
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [pid]), 0);
      assert.equal(await count(maint, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condo]), 1);

      // Recusas: sem nome para usuário novo, usuário de outro condomínio, o próprio síndico, condomínio sem síndico, morador.
      assert.equal((await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', `zzz${uniq()}`, ...POR])).code, 1);
      const other = await newSindico(maint, outroCondo);
      assert.match((await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', other.user, ...POR])).err, /outro condomínio/);
      assert.match((await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', porteiro, ...POR])).err, /já é o síndico/);
      const vazio = await newCondo(maint);
      assert.match((await cli(maint, ['sindico', 'trocar', '--condo', vazio, '--usuario', `v${uniq()}`, '--nome', 'N', ...POR])).err, /sindico criar/);
      const morador = `mor${uniq()}`;
      await maint.query("INSERT INTO users (condo_id, username, name, role, password_hash, unit) VALUES ($1, $2, 'Morador', 'morador', 'x', '101')", [condo, morador]);
      assert.match((await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', morador, ...POR])).err, /Morador/);
      assert.equal(await count(maint, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condo]), 1);
    },
  ],
  [
    'senha redefinir: nova provisória (72 h, must_change), sessões derrubadas, auditada sem a senha',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const s = await newSindico(maint, condo);
      const id = await userId(maint, s.user);
      await maint.query('UPDATE users SET must_change_password = false, temp_password_expires_at = NULL WHERE id = $1', [id]);
      await seedSession(maint, condo, id);
      const before = (await q<{ password_hash: string }>(maint, 'SELECT password_hash FROM users WHERE id = $1', [id]))[0]!.password_hash;
      const r = await cli(maint, ['senha', 'redefinir', '--usuario', s.user.toUpperCase(), ...POR]);
      assert.equal(r.code, 0, r.err);
      const temp = tempOf(r.out);
      assert.notEqual(temp, s.temp);
      const u = (await q<{ password_hash: string; must_change_password: boolean; hours: string }>(
        maint,
        'SELECT password_hash, must_change_password, (extract(epoch FROM temp_password_expires_at - now()) / 3600)::text AS hours FROM users WHERE id = $1',
        [id],
      ))[0]!;
      assert.notEqual(u.password_hash, before);
      assert.ok(await passwords.verify(temp, u.password_hash));
      assert.equal(u.must_change_password, true);
      assert.ok(Number(u.hours) > 71.9 && Number(u.hours) <= 72);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [id]), 0);
      const a = await q<{ target_user_id: string; actor_support: string }>(maint, "SELECT target_user_id, actor_support FROM audit_log WHERE condo_id = $1 AND action = 'senha-redefinir'", [condo]);
      assert.deepEqual(a.map((x) => ({ ...x })), [{ target_user_id: id, actor_support: 'Operador Teste' }]);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${temp}%`]), 0);
      // Inexistente e desativado: recusa sem gravar.
      const n = await count(maint, 'SELECT 1 FROM audit_log');
      const ghost = `nao${uniq()}`;
      assert.match((await cli(maint, ['senha', 'redefinir', '--usuario', ghost, ...POR])).err, /não encontrado/);
      await maint.query('UPDATE users SET active = false WHERE id = $1', [id]);
      const off = await cli(maint, ['senha', 'redefinir', '--usuario', s.user, ...POR]);
      assert.match(off.err, /desativado/);
      assert.ok(!off.out.includes('provisória'));
      // Recusa depois de consultar o banco: uma linha `recusado` por tentativa, na instalação, só com o comando (sem o usuário digitado).
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log'), n + 2);
      const ref = await q<{ meta: Record<string, unknown>; actor_support: string }>(maint, "SELECT meta, actor_support FROM audit_log WHERE condo_id IS NULL AND action = 'recusado' ORDER BY seq DESC LIMIT 2");
      assert.equal(ref.length, 2);
      for (const x of ref) {
        assert.deepEqual(x.meta, { comando: 'senha-redefinir' });
        assert.equal(x.actor_support, 'Operador Teste');
      }
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${ghost}%`]), 0);
      // Recusa por formato (antes de consultar) não grava.
      const m = await count(maint, 'SELECT 1 FROM audit_log');
      assert.equal((await cli(maint, ['senha', 'redefinir', '--usuario', 'A!', ...POR])).code, 1);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log'), m);
    },
  ],
  [
    'usuario desbloquear: limpa só os erros daquele usuário e audita',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const a = await newSindico(maint, condo);
      const b = await newSindico(maint, await newCondo(maint));
      for (const [u, ip] of [[a.user, '10.0.0.0/24'], [a.user, '10.0.1.0/24'], [b.user, '10.0.0.0/24']] as const) {
        await maint.query("INSERT INTO login_failures (username, ip_prefix, failures, locked_until) VALUES ($1, $2, 6, now() + interval '10 minutes')", [u, ip]);
      }
      const r = await cli(maint, ['usuario', 'desbloquear', '--usuario', a.user, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.equal(await count(maint, 'SELECT 1 FROM login_failures WHERE username = $1', [a.user]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM login_failures WHERE username = $1', [b.user]), 1);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'usuario-desbloquear'", [condo]), 1);
      assert.match((await cli(maint, ['usuario', 'desbloquear', '--usuario', `nao${uniq()}`, ...POR])).err, /não encontrado/);
    },
  ],
  [
    'auditoria: leitura também audita, mostra linhas e a cabeça, verifica a cadeia e acusa adulteração',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo);
      const r = await cli(maint, ['auditoria', '--condo', condo, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /condo-criar/);
      assert.match(r.out, /sindico-criar/);
      assert.match(r.out, /suporte:Operador Teste/);
      assert.match(r.out, /Cabeça da cadeia: linha 3, [0-9a-f]{16}/);
      assert.match(r.out, /Cadeia íntegra \(verificada a partir da linha 1\)/);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura' AND actor_kind = 'suporte'", [condo]), 1);
      // --desde por linha e por data.
      const s = await cli(maint, ['auditoria', '--condo', condo, '--desde', '3', ...POR]);
      assert.doesNotMatch(s.out, /condo-criar/);
      assert.match(s.out, /Cadeia íntegra/);
      assert.equal((await cli(maint, ['auditoria', '--condo', condo, '--desde', '2999-01-01', ...POR])).code, 0);
      assert.equal((await cli(maint, ['auditoria', '--condo', condo, '--desde', 'ontem', ...POR])).code, 1);
      assert.equal((await cli(maint, ['auditoria', '--condo', 'instalacao', ...POR])).code, 0);
      assert.match((await cli(maint, ['auditoria', '--condo', randomUUID(), ...POR])).err, /não encontrado/);
      // Adulteração: a CLI acusa e sai com código ≠ 0.
      await maint.query("UPDATE audit_log SET action = 'outra' WHERE condo_id = $1 AND seq = 2", [condo]);
      const bad = await cli(maint, ['auditoria', '--condo', condo, ...POR]);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /inconsistente a partir da linha 2/);
    },
  ],
  [
    'expurgar: login_failures e sessões vencidas, baixadas além da retenção (com eventos e assinatura), pendentes nunca; audita',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const s = await newSindico(maint, condo);
      const uid = await userId(maint, s.user);
      await maint.query('UPDATE condos SET retention_days = 30 WHERE id = $1', [condo]);
      await seedSession(maint, condo, uid, true);
      await seedSession(maint, condo, uid, false);
      const old = `velho${uniq()}`;
      const fresh = `novo${uniq()}`;
      await maint.query("INSERT INTO login_failures (username, ip_prefix, failures, last_at) VALUES ($1, '10.9.0.0/24', 2, now() - interval '3 days'), ($2, '10.9.0.0/24', 2, now())", [old, fresh]);

      const pkg = async (status: string, delivered: string | null, updated: string): Promise<string> => {
        const id = randomUUID();
        await maint.query(
          `INSERT INTO packages (id, condo_id, code, carrier, unit, status, delivered_at, updated_at, received_at)
           VALUES ($1, $2, $3, 'correios', '101', $4, ${delivered ? `now() - interval '${delivered}'` : 'NULL'}, now() - interval '${updated}', now() - interval '${updated}')`,
          [id, condo, `C-${id.slice(0, 8)}`, status],
        );
        await maint.query("INSERT INTO package_events (condo_id, package_id, user_name, user_role, action) VALUES ($1, $2, 'Fulano', 'porteiro', 'recebido')", [condo, id]);
        return id;
      };
      // Convites: usado, revogado e vencido há mais de 30 dias saem; o recente (usado há 5 dias) e o pendente ficam.
      const invite = async (created: string, expires: string, ended: 'used_at' | 'revoked_at' | null, endedAt: string | null): Promise<void> =>
        void (await maint.query(
          `INSERT INTO resident_invites (condo_id, code_hash, unit, created_at, expires_at${ended ? `, ${ended}` : ''})
           VALUES ($1, sha256(gen_random_uuid()::text::bytea), '101', now() - interval '${created}', now() - interval '${expires}'${ended ? `, now() - interval '${endedAt}'` : ''})`,
          [condo],
        ));
      await invite('40 days', '40 days 1 hour', 'used_at', '40 days');
      await invite('40 days', '40 days 1 hour', 'revoked_at', '39 days');
      await invite('40 days', '39 days 23 hours', null, null);
      await invite('6 days', '5 days 23 hours', 'used_at', '5 days');
      await invite('1 hour', '-71 hours', null, null);
      const oldDelivered = await pkg('entregue', '40 days', '40 days');
      const oldReturned = await pkg('devolvido', null, '40 days');
      const recent = await pkg('entregue', '10 days', '10 days');
      const pending = await pkg('aguardando', null, '400 days');
      const sig = randomUUID();
      await maint.query("INSERT INTO signatures (id, condo_id, delivery_id, png, sha256) VALUES ($1, $2, $3, '\\x89504e470d0a1a0a00'::bytea, sha256('x'::bytea))", [sig, condo, oldDelivered]);
      await maint.query('UPDATE packages SET signature_id = $1 WHERE id = $2', [sig, oldDelivered]);

      const r = await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /\d+ encomenda\(s\) baixada\(s\) \(\d+ assinatura\(s\)\)/);
      const left = (await q<{ id: string }>(maint, 'SELECT id FROM packages WHERE condo_id = $1', [condo])).map((x) => x.id).sort();
      assert.deepEqual(left, [recent, pending].sort());
      assert.ok(!left.includes(oldDelivered) && !left.includes(oldReturned));
      assert.equal(await count(maint, 'SELECT 1 FROM package_events WHERE condo_id = $1', [condo]), 2);
      assert.equal(await count(maint, 'SELECT 1 FROM signatures WHERE condo_id = $1', [condo]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [uid]), 1);
      assert.match(r.out, /3 convite\(s\) encerrado\(s\)/);
      assert.equal(await count(maint, 'SELECT 1 FROM resident_invites WHERE condo_id = $1', [condo]), 2);
      assert.equal(await count(maint, 'SELECT 1 FROM login_failures WHERE username = $1', [old]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM login_failures WHERE username = $1', [fresh]), 1);
      const a = await q<{ actor_support: string; meta: { encomendas: number } }>(maint, "SELECT actor_support, meta FROM audit_log WHERE condo_id IS NULL AND action = 'expurgo' ORDER BY seq DESC LIMIT 1");
      assert.equal(a[0]!.actor_support, 'expurgo-diario');
      assert.ok(a[0]!.meta.encomendas >= 2);
    },
  ],
  [
    'expurgar: auditoria com mais de 365 dias sai com linha âncora e a verificação continua a partir dela',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo); // linhas 1 e 2
      await backdate(maint, condo, 2, 400);
      assert.equal((await cli(maint, ['auditoria', '--condo', condo, ...POR])).code, 0); // linha 3 (leitura), recente
      const r = await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      assert.equal(r.code, 0, r.err);
      const rows = await q<{ seq: string; action: string; meta: Record<string, unknown> }>(maint, 'SELECT seq::text AS seq, action, meta FROM audit_log WHERE condo_id = $1 ORDER BY seq', [condo]);
      assert.deepEqual(rows.map((x) => x.action), ['leitura', 'expurgo-auditoria']);
      const anchor = rows[1]!;
      assert.equal(anchor.meta.a_partir_de, 3);
      assert.equal(anchor.meta.apagadas_ate, 2);
      assert.equal(anchor.meta.linhas, 2);
      assert.match(String(anchor.meta.hash_ate), /^[0-9a-f]{16}$/);
      // A verificação passa a valer da linha 3.
      const v = await cli(maint, ['auditoria', '--condo', condo, ...POR]);
      assert.equal(v.code, 0, v.err);
      assert.match(v.out, /verificada a partir da linha 3/);
      // Segundo expurgo não cria outra âncora; adulterar uma linha depois dela continua sendo percebido.
      await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'expurgo-auditoria'", [condo]), 1);
      await maint.query("UPDATE audit_log SET action = 'x-leitura' WHERE condo_id = $1 AND seq = 3", [condo]);
      assert.equal((await cli(maint, ['auditoria', '--condo', condo, ...POR])).code, 1);
    },
  ],
  [
    'expurgar: cadeia de auditoria já inconsistente não é apagada e o comando sai com código ≠ 0',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo);
      await backdate(maint, condo, 2, 400);
      await maint.query("UPDATE audit_log SET action = 'adulterada' WHERE condo_id = $1 AND seq = 2", [condo]);
      const r = await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      assert.equal(r.code, 1);
      assert.match(r.err, /inconsistente/);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE condo_id = $1', [condo]), 2);
      // Tira a cadeia suja para os outros cenários (o expurgo dos demais não deve falhar por ela).
      await maint.query('DELETE FROM audit_log WHERE condo_id = $1', [condo]);
    },
  ],
  [
    'expurgar: a verificação da API (audit_verify_anchored, como portaria_app) respeita a âncora; âncora adulterada é inconsistência',
    async ({ maint, app }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo);
      await backdate(maint, condo, 2, 400);
      assert.equal((await cli(maint, ['expurgar', '--por', 'expurgo-diario'])).code, 0);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'expurgo-auditoria'", [condo]), 1);
      // Antes do expurgo a API acusaria o início sumido; agora a cadeia, que começa na linha 3, está íntegra.
      assert.equal(await withCondo(app, condo, (c) => verifyAuditChain(c, condo)), null);
      // Adulteração que mantém os hashes coerentes (rehash) mas troca o hash_ate da âncora: o prev_hash da linha inicial não bate.
      const anchorSeq = (await q<{ seq: string }>(maint, "SELECT seq::text AS seq FROM audit_log WHERE condo_id = $1 AND action = 'expurgo-auditoria'", [condo]))[0]!.seq;
      await maint.query("UPDATE audit_log SET meta = jsonb_set(meta, '{hash_ate}', '\"ffffffffffffffff\"') WHERE condo_id = $1 AND action = 'expurgo-auditoria'", [condo]);
      await rehash(maint, condo);
      assert.equal(await withCondo(app, condo, (c) => verifyAuditChain(c, condo)), Number(anchorSeq));
      // a_partir_de depois da própria âncora também é recusado.
      await maint.query("UPDATE audit_log SET meta = jsonb_set(meta, '{a_partir_de}', '999') WHERE condo_id = $1 AND action = 'expurgo-auditoria'", [condo]);
      await rehash(maint, condo);
      assert.equal(await withCondo(app, condo, (c) => verifyAuditChain(c, condo)), Number(anchorSeq));
    },
  ],
  [
    'expurgar: corte da auditoria nunca alcança linha recente, mesmo com relógio fora de ordem',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo); // 1 e 2
      await cli(maint, ['auditoria', '--condo', condo, ...POR]); // 3
      // A linha 2 é velha, mas a 3 (e a 4, do mesmo tipo) continuam recentes; a 1 é velha. Só vale o prefixo antes da primeira recente.
      await backdate(maint, condo, 1, 400);
      await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      const seqs = (await q<{ seq: string }>(maint, 'SELECT seq::text AS seq FROM audit_log WHERE condo_id = $1 ORDER BY seq', [condo])).map((x) => x.seq);
      assert.deepEqual(seqs, ['2', '3', '4']);
    },
  ],
  [
    'expurgar: access_log com mais de 6 meses sai (6 meses menos 1 dia fica); contagem no resultado e no meta',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const s = await newSindico(maint, condo);
      const uid = await userId(maint, s.user);
      for (const age of ["interval '6 months' + interval '1 day'", "interval '6 months' - interval '1 day'"]) {
        await maint.query(`INSERT INTO access_log (condo_id, user_id, at, ok, ip) VALUES ($1, $2, now() - (${age}), true, '203.0.113.9:1234')`, [condo, uid]);
      }
      const r = await cli(maint, ['expurgar', '--por', 'expurgo-diario']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /1 registro\(s\) de acesso/);
      assert.equal(await count(maint, 'SELECT 1 FROM access_log WHERE condo_id = $1', [condo]), 1);
      const a = await q<{ meta: { access_log: number } }>(maint, "SELECT meta FROM audit_log WHERE condo_id IS NULL AND action = 'expurgo' ORDER BY seq DESC LIMIT 1");
      assert.equal(a[0]!.meta.access_log, 1);
    },
  ],
  [
    'meta.ssh traz o usuário do host em toda linha; --por é declarado',
    async ({ maint }) => {
      if (!maint) return;
      const r = await cli(maint, ['condo', 'criar', '--nome', 'Com SSH', ...POR], 'deploy.op');
      const id = /Condomínio criado: (\S+)/.exec(r.out)![1]!;
      const m = await q<{ meta: Record<string, unknown> }>(maint, 'SELECT meta FROM audit_log WHERE condo_id = $1', [id]);
      assert.deepEqual(m[0]!.meta, { ssh: 'deploy.op' });
      const x = await cli(maint, ['condo', 'listar', ...POR], 'a b;c');
      assert.equal(x.code, 0);
      const l = await q<{ meta: Record<string, unknown> }>(maint, "SELECT meta FROM audit_log WHERE condo_id IS NULL AND action = 'leitura' ORDER BY seq DESC LIMIT 1");
      assert.equal(l[0]!.meta.ssh, 'a?b?c');
    },
  ],
  [
    'sindico trocar recusa usuário inativo; ajuda, opção errada, usuário inválido e banco fora do ar',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo);
      const inativo = `ina${uniq()}`;
      await maint.query("INSERT INTO users (condo_id, username, name, role, password_hash, active) VALUES ($1, $2, 'Inativo', 'porteiro', 'x', false)", [condo, inativo]);
      assert.match((await cli(maint, ['sindico', 'trocar', '--condo', condo, '--usuario', inativo, ...POR])).err, /desativado/);
      assert.equal(await count(maint, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condo]), 1);

      for (const h of [['ajuda'], ['--help']]) {
        const r = await cli(maint, h);
        assert.equal(r.code, 0);
        assert.match(r.out, /--usuario: 3 a 24 caracteres/);
        assert.match(r.out, /\(--desde é opcional\)/);
        assert.equal(r.err, '');
      }
      const bad = await cli(maint, ['condo', 'criar', '--nome', 'X', ...POR, '--nada', '1']);
      assert.equal(bad.code, 2);
      assert.match(bad.err, /Unknown option '--nada'/);
      assert.equal((await cli(maint, ['usuario', 'desbloquear', '--usuario', 'A!', ...POR])).code, 1);
      const down: Db = {
        query: () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })),
        exec: () => Promise.resolve(),
        transaction: () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })),
        close: () => Promise.resolve(),
      };
      assert.match((await cli(down, ['condo', 'listar', ...POR])).err, /Banco inacessível/);
    },
  ],
  [
    'erro inesperado: só o código sai, nunca a mensagem do banco',
    async ({ maint }) => {
      if (!maint) return;
      const segredo = `Seg${uniq()}!`;
      const falha = () => Object.assign(new Error(`falhou com ${segredo}`), { code: '53300' });
      const boom: Db = {
        query: () => Promise.reject(falha()),
        exec: () => Promise.reject(falha()),
        transaction: () => Promise.reject(falha()),
        close: () => Promise.resolve(),
      };
      const r = await cli(boom, ['condo', 'criar', '--nome', 'X', ...POR]);
      assert.equal(r.code, 1);
      assert.equal(r.err, 'Falha inesperada (53300).');
      assert.ok(!`${r.out}${r.err}`.includes(segredo));
    },
  ],
];
