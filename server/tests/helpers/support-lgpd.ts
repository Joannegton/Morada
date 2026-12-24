import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/run.ts';
import type { Db } from '../../src/db.ts';
import { createPasswordService } from '../../src/password.ts';
import type { CentralEnv } from './central.ts';
import { backdate, count, newCondo, newSindico, POR, q, seedSession, tempOf, uniq, userId, type Run } from './support.ts';

/**
 * Cenários da CLI completa (ID-091): troca de síndico, sessões, suspensão, exportação, pedidos de titulares, fim de contrato.
 * Mesmo esquema de support.ts: rodam no PGlite e no Postgres real, com a conexão do portaria_maint.
 */
const passwords = createPasswordService({ params: { logN: 10, r: 8, p: 3 } });
const PED = ['--pedido', 'INSTR-2026-001'];
const AGE = `age1${'q'.repeat(58)}`;

/** Como `cli` de support.ts, mas com a cifragem (age) injetada e a lista de chamadas dela. */
async function run(db: Db, args: string[], enc?: (r: string, p: string) => Promise<string>, probe?: () => Promise<boolean>): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { db, passwords, out: (l) => out.push(l), err: (l) => err.push(l), ...(enc ? { encrypt: enc } : {}), ...(probe ? { ageAvailable: probe } : {}) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const codeOf = (out: string): string => /--confirmar (\S+)/.exec(out)![1]!;

async function seedPackage(db: Db, condo: string, unit: string, status = 'entregue', block = '', name = 'Fulana de Tal'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO packages (id, condo_id, code, carrier, block, unit, recipient_name, status, picked_up_by, closed_reason, delivered_at)
     VALUES ($1, $2, $3, 'correios', $4, $5, $6, $7, 'Beltrano', 'obs', CASE WHEN $7 = 'aguardando' THEN NULL ELSE now() END)`,
    [id, condo, `C-${id.slice(0, 8)}`, block, unit, name, status],
  );
  await db.query("INSERT INTO package_events (condo_id, package_id, user_name, user_role, action, detail) VALUES ($1, $2, 'Porteiro', 'porteiro', 'reparo', 'nome corrigido')", [condo, id]);
  if (status !== 'aguardando') {
    const sid = randomUUID();
    await db.query("INSERT INTO signatures (id, condo_id, delivery_id, png, sha256) VALUES ($1, $2, $3, '\\x89504e470d0a1a0a00'::bytea, sha256('x'::bytea))", [sid, condo, id]);
    await db.query('UPDATE packages SET signature_id = $2 WHERE id = $1', [id, sid]);
  }
  return id;
}

async function lastRefusal(db: Db): Promise<number> {
  return count(db, "SELECT 1 FROM audit_log WHERE condo_id IS NULL AND action = 'recusado'");
}

type Scenario = [name: string, fn: (env: CentralEnv) => Promise<void>];

export const supportLgpdScenarios: Scenario[] = [
  [
    'sindico substituir: antigo rebaixado ou desativado à escolha; provisória só no stdout; auditado com o modo',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const old = await newSindico(maint, condo);
      const oldId = await userId(maint, old.user);
      await seedSession(maint, condo, oldId);
      const novo = `novo${uniq()}`;
      const r = await run(maint, ['sindico', 'substituir', '--condo', condo, '--usuario', novo, '--nome', 'Novo', '--antigo', 'rebaixar', ...POR]);
      assert.equal(r.code, 0, r.err);
      const temp = tempOf(r.out);
      const o = (await q<{ role: string; active: boolean }>(maint, 'SELECT role, active FROM users WHERE id = $1', [oldId]))[0]!;
      assert.deepEqual({ ...o }, { role: 'subsindico', active: true });
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [oldId]), 0);
      assert.equal(await count(maint, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condo]), 1);
      assert.ok(!r.err.includes(temp));
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${temp}%`]), 0);
      const a = (await q<{ meta: { antigo: string } }>(maint, "SELECT meta FROM audit_log WHERE condo_id = $1 AND action = 'sindico-substituir'", [condo]))[0]!;
      assert.equal(a.meta.antigo, 'rebaixar');

      // Padrão: desativar. O rebaixado agora é subsíndico ativo; o síndico novo cai e é desativado.
      const terceiro = `ter${uniq()}`;
      const r2 = await run(maint, ['sindico', 'substituir', '--condo', condo, '--usuario', terceiro, '--nome', 'Terceiro', ...POR]);
      assert.equal(r2.code, 0, r2.err);
      assert.equal((await q<{ active: boolean }>(maint, 'SELECT active FROM users WHERE username = $1', [novo]))[0]!.active, false);
      assert.equal((await run(maint, ['sindico', 'substituir', '--condo', condo, '--usuario', `x${uniq()}`, '--nome', 'N', '--antigo', 'apagar', ...POR])).code, 2);
    },
  ],
  [
    'sessoes derrubar: uma pessoa ou o condomínio inteiro; outro condomínio não é tocado; exige um alvo só',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const sa = await newSindico(maint, a);
      const sb = await newSindico(maint, b);
      const ia = await userId(maint, sa.user);
      const ib = await userId(maint, sb.user);
      await seedSession(maint, a, ia);
      await seedSession(maint, a, ia);
      await seedSession(maint, b, ib);
      const r = await run(maint, ['sessoes', 'derrubar', '--usuario', sa.user, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /^2 sessão/);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE user_id = $1', [ib]), 1);
      await seedSession(maint, a, ia);
      assert.equal((await run(maint, ['sessoes', 'derrubar', '--condo', a, ...POR])).code, 0);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE condo_id = $1', [a]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM sessions WHERE condo_id = $1', [b]), 1);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'sessoes-derrubar'", [a]), 2);
      assert.equal((await run(maint, ['sessoes', 'derrubar', ...POR])).code, 2);
      assert.equal((await run(maint, ['sessoes', 'derrubar', '--condo', a, '--usuario', sa.user, ...POR])).code, 2);
    },
  ],
  [
    'condo suspender e reativar: mudam o status, auditam e recusam repetição (recusa também auditada)',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      const antes = await lastRefusal(maint);
      assert.equal((await run(maint, ['condo', 'suspender', '--condo', condo, ...POR])).code, 0);
      assert.equal((await q<{ status: string }>(maint, 'SELECT status FROM condos WHERE id = $1', [condo]))[0]!.status, 'suspenso');
      const dup = await run(maint, ['condo', 'suspender', '--condo', condo, ...POR]);
      assert.equal(dup.code, 1);
      assert.match(dup.err, /já está suspenso/);
      assert.equal(await lastRefusal(maint), antes + 1);
      assert.equal((await run(maint, ['condo', 'reativar', '--condo', condo, ...POR])).code, 0);
      assert.equal((await q<{ status: string }>(maint, 'SELECT status FROM condos WHERE id = $1', [condo]))[0]!.status, 'ativo');
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action IN ('condo-suspender', 'condo-reativar') AND actor_kind = 'suporte'", [condo]), 2);
      assert.equal((await run(maint, ['condo', 'suspender', '--condo', randomUUID(), ...POR])).code, 1);
    },
  ],
  [
    'auditoria verificar: íntegra, leitura auditada e adulteração acusada com código ≠ 0',
    async ({ maint }) => {
      if (!maint) return;
      const condo = await newCondo(maint);
      await newSindico(maint, condo);
      const r = await run(maint, ['auditoria', 'verificar', '--condo', condo, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /íntegra/);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura' AND meta->>'comando' = 'auditoria-verificar'", [condo]), 1);
      const todas = await run(maint, ['auditoria', 'verificar', '--condo', 'todas', ...POR]);
      assert.match(todas.out, new RegExp(`${condo} {2}íntegra`)); // o código de saída depende de outros cenários, que adulteram cadeias de propósito
      assert.match(todas.out, /instalacao {2}íntegra/);
      await maint.query("UPDATE audit_log SET action = 'outra' WHERE condo_id = $1 AND seq = 2", [condo]);
      const bad = await run(maint, ['auditoria', 'verificar', '--condo', condo, ...POR]);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /inconsistente/);
      assert.equal((await run(maint, ['auditoria', 'verificar', '--condo', 'todas', ...POR])).code, 1);
    },
  ],
  [
    'condo exportar: stdout em claro só do condomínio pedido (sem hash de senha); com --para só cifrado; nunca arquivo',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint, 'Condo A');
      const b = await newCondo(maint, 'Condo B');
      const sa = await newSindico(maint, a);
      await newSindico(maint, b);
      const pa = await seedPackage(maint, a, '101', 'entregue', '', 'Moradora A Unica');
      await seedPackage(maint, b, '101', 'entregue', '', 'Moradora B Unica');
      const r = await run(maint, ['condo', 'exportar', '--condo', a, ...POR]);
      assert.equal(r.code, 0, r.err);
      const data = JSON.parse(r.out) as { usuarios: { username: string }[]; encomendas: { id: string }[]; assinaturas: unknown[] };
      assert.deepEqual(data.usuarios.map((u) => u.username), [sa.user]);
      assert.deepEqual(data.encomendas.map((e) => e.id), [pa]);
      assert.equal(data.assinaturas.length, 1);
      assert.ok(!r.out.includes('Moradora B Unica') && !r.out.includes('password_hash') && !r.out.includes('scrypt'));
      assert.ok(!r.err.includes('Moradora A') && !r.err.includes(sa.user), 'dados nunca na saída de erro');
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura' AND meta->>'comando' = 'condo-exportar'", [a]), 1);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'exportacao-entregue' AND meta->>'cifrado' = 'false'", [a]), 1);

      // Com --para: o texto em claro nunca chega ao stdout; a cifragem recebe a chave e o JSON.
      const seen: { recipient: string; plain: string }[] = [];
      const enc = async (recipient: string, plain: string) => {
        seen.push({ recipient, plain });
        return '-----BEGIN AGE ENCRYPTED FILE-----\nXXXX\n-----END AGE ENCRYPTED FILE-----';
      };
      const c = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], enc);
      assert.equal(c.code, 0, c.err);
      assert.match(c.out, /BEGIN AGE ENCRYPTED FILE/);
      assert.ok(!c.out.includes('Moradora A') && !c.err.includes('Moradora A'));
      assert.equal(c.err, '');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.recipient, AGE);
      assert.ok(seen[0]!.plain.includes('Moradora A Unica'));
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'exportacao-entregue' AND meta->>'cifrado' = 'true'", [a]), 1);

      // Chave inválida (caminho, opção do age) e cifragem indisponível: recusa antes de ler o banco (nenhuma linha nova).
      const antes = await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura'", [a]);
      for (const bad of ['/tmp/saida.txt', '-o', 'age1curta', `${AGE};ls`]) {
        assert.equal((await run(maint, ['condo', 'exportar', '--condo', a, '--para', bad, ...POR], enc)).code, 2, bad);
      }
      const sem = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR]);
      assert.equal(sem.code, 2);
      assert.match(sem.err, /binário age não foi encontrado/);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura'", [a]), antes);

      // Falha do age: nada sai e a exportação NÃO conta como entregue.
      const falha = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], () => Promise.reject(new Error(`falhou ${sa.user}`)));
      assert.equal(falha.code, 1);
      assert.ok(!`${falha.out}${falha.err}`.includes(sa.user));
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'exportacao-entregue'", [a]), 2);
    },
  ],
  [
    'a CLI e as consultas de suporte nunca gravam em arquivo (exportar só stdout ou age)',
    async () => {
      const dirs = [fileURLToPath(new URL('../../src/cli/', import.meta.url))];
      const files = [
        ...dirs.flatMap((d) => readdirSync(d).map((f) => d + f)),
        fileURLToPath(new URL('../../src/db-support.ts', import.meta.url)),
        fileURLToPath(new URL('../../src/db-titular.ts', import.meta.url)),
      ];
      for (const f of files) {
        const src = readFileSync(f, 'utf8');
        assert.doesNotMatch(src, /node:fs|writeFile|createWriteStream|appendFile/, f);
        assert.doesNotMatch(src, /\bCOPY\b[^;]*\bTO\b/i, f);
      }
    },
  ],
  [
    'titular consultar e exportar: pessoa e apto, só do condomínio informado; leitura auditada; consultar dá só contagens',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const sa = await newSindico(maint, a);
      const sb = await newSindico(maint, b);
      const p1 = await seedPackage(maint, a, '101', 'entregue', 'B', 'Moradora Alvo');
      await seedPackage(maint, a, '102', 'entregue', 'B', 'Outra Moradora');
      await seedPackage(maint, b, '101', 'entregue', 'B', 'Moradora de B');
      await maint.query("INSERT INTO contacts (condo_id, block, unit, entries) VALUES ($1, 'B', '101', '[{\"phone\":\"11999990000\"}]'::jsonb)", [a]);
      await maint.query('UPDATE packages SET received_by = $2 WHERE id = $1', [p1, await userId(maint, sa.user)]);
      await maint.query("INSERT INTO package_events (condo_id, package_id, user_id, user_name, user_role, action, detail) VALUES ($1, $2, $3, 'Sind', 'sindico', 'reparo', 'segredo-do-detalhe')", [a, p1, await userId(maint, sa.user)]);
      await maint.query("INSERT INTO users (condo_id, username, name, role, password_hash, block, unit) VALUES ($1, 'vizinhoum', 'Vizinho Terceiro', 'morador', 'x', 'B', '101')", [a]);
      await maint.query("INSERT INTO audit_log (condo_id, actor_kind, actor_user_id, action) VALUES ($1, 'usuario', $2, 'login')", [a, await userId(maint, sa.user)]);

      const cons = await run(maint, ['titular', 'consultar', '--condo', a, '--apto', '101', '--bloco', 'B', ...PED, ...POR]);
      assert.equal(cons.code, 0, cons.err);
      assert.match(cons.out, /encomendas: 1/);
      assert.ok(!cons.out.includes('Moradora') && !cons.out.includes('11999990000'));
      const ex = await run(maint, ['titular', 'exportar', '--condo', a, '--apto', '101', '--bloco', 'B', ...PED, ...POR]);
      assert.equal(ex.code, 0, ex.err);
      assert.ok(ex.out.includes('Moradora Alvo') && ex.out.includes('11999990000'));
      assert.ok(!ex.out.includes('Outra Moradora') && !ex.out.includes('Moradora de B'));
      assert.ok(!ex.out.includes('vizinhoum') && !ex.out.includes('Vizinho Terceiro') && ex.out.includes('"moradores_quantidade":1'), 'moradores de terceiros: só a contagem');

      const pe = await run(maint, ['titular', 'exportar', '--condo', a, '--usuario', sa.user, ...PED, ...POR]);
      assert.equal(pe.code, 0, pe.err);
      assert.ok(pe.out.includes(sa.user) && !pe.out.includes('password_hash') && !pe.out.includes('Moradora Alvo'), 'dado de outra pessoa fica de fora');
      assert.ok(!pe.out.includes('segredo-do-detalhe'), 'detail dos eventos fica de fora');
      assert.match(pe.out, /"acoes_na_auditoria":\[\{[^\]]*"action":"login"/);
      // Isolamento: usuário de B pedido com o condomínio A.
      const x = await run(maint, ['titular', 'exportar', '--condo', a, '--usuario', sb.user, ...PED, ...POR]);
      assert.equal(x.code, 1);
      assert.ok(!`${x.out}${x.err}`.includes(sb.user));
      // Sem --pedido: recusa (código 2).
      assert.equal((await run(maint, ['titular', 'exportar', '--condo', a, '--usuario', sa.user, ...POR])).code, 2);
      assert.equal((await run(maint, ['titular', 'exportar', '--condo', a, ...PED, ...POR])).code, 2);
      assert.equal((await run(maint, ['titular', 'exportar', '--condo', a, '--usuario', sa.user, '--apto', '1', ...PED, ...POR])).code, 2);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura' AND meta->>'comando' IN ('titular-consultar', 'titular-exportar')", [a]), 3);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura'", [b]), 0);

      // Com --para: cifrado, nada em claro no stdout.
      const enc = async () => 'AGE-CIFRADO';
      const c = await run(maint, ['titular', 'exportar', '--condo', a, '--apto', '101', '--bloco', 'B', '--para', AGE, ...PED, ...POR], enc);
      assert.equal(c.out, 'AGE-CIFRADO');
    },
  ],
  [
    'titular anonimizar: confirmação dupla; só baixadas; apaga nome, retirada, observação, detalhe e assinatura; outros aptos e condomínios intactos',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const dev = await seedPackage(maint, a, '101');
      const pend = await seedPackage(maint, a, '101', 'aguardando');
      const outroApto = await seedPackage(maint, a, '102');
      const deB = await seedPackage(maint, b, '101');
      await maint.query("INSERT INTO contacts (condo_id, block, unit, entries) VALUES ($1, '', '101', '[{\"phone\":\"11999990000\"}]'::jsonb)", [a]);
      const args = ['titular', 'anonimizar', '--condo', a, '--apto', '101', ...PED];

      const p1 = await run(maint, [...args, ...POR]);
      assert.equal(p1.code, 0, p1.err);
      assert.match(p1.out, /Nada foi alterado/);
      assert.match(p1.out, /encomendas: 1/);
      assert.match(p1.out, /pendentes_mantidas: 1/);
      assert.equal((await q<{ recipient_name: string }>(maint, 'SELECT recipient_name FROM packages WHERE id = $1', [dev]))[0]!.recipient_name, 'Fulana de Tal');
      const code = codeOf(p1.out);
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log WHERE audit_log::text LIKE $1', [`%${code}%`]), 0, 'o código nunca é gravado, só o hash');

      // Código errado, de outro operador ou de outra opção: recusa auditada, nada muda.
      const antes = await lastRefusal(maint);
      assert.equal((await run(maint, [...args, '--confirmar', 'ZZZZZZZZ', ...POR])).code, 1);
      assert.equal((await run(maint, [...args, '--contatos', '--confirmar', code, ...POR])).code, 1);
      assert.equal((await run(maint, [...args, '--confirmar', code, '--por', 'Outro Operador'])).code, 1);
      assert.equal((await run(maint, ['titular', 'anonimizar', '--condo', a, '--apto', '102', '--confirmar', code, ...PED, ...POR])).code, 1);
      assert.equal(await lastRefusal(maint), antes + 4);
      assert.equal((await q<{ recipient_name: string }>(maint, 'SELECT recipient_name FROM packages WHERE id = $1', [dev]))[0]!.recipient_name, 'Fulana de Tal');

      const ok = await run(maint, [...args, '--confirmar', code.toLowerCase(), ...POR]);
      assert.equal(ok.code, 0, ok.err);
      assert.match(ok.out, /Pseudonimizado/);
      const d = (await q<{ recipient_name: string; picked_up_by: string | null; closed_reason: string | null; signature_id: string | null }>(maint, 'SELECT recipient_name, picked_up_by, closed_reason, signature_id FROM packages WHERE id = $1', [dev]))[0]!;
      assert.deepEqual({ ...d }, { recipient_name: '', picked_up_by: null, closed_reason: null, signature_id: null });
      assert.equal(await count(maint, 'SELECT 1 FROM signatures WHERE delivery_id = $1', [dev]), 0);
      assert.equal((await q<{ detail: string | null }>(maint, 'SELECT detail FROM package_events WHERE package_id = $1', [dev]))[0]!.detail, null);
      for (const id of [pend, outroApto, deB]) {
        assert.equal((await q<{ recipient_name: string }>(maint, 'SELECT recipient_name FROM packages WHERE id = $1', [id]))[0]!.recipient_name, 'Fulana de Tal', 'intacto');
      }
      assert.equal(await count(maint, 'SELECT 1 FROM contacts WHERE condo_id = $1', [a]), 1, 'contatos só com --contatos');
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'titular-anonimizar'", [a]), 1);
      // Uso único: o mesmo código não vale de novo.
      assert.equal((await run(maint, [...args, '--confirmar', code, ...POR])).code, 1);

      // Com --incluir-pendentes e --contatos.
      const p2 = await run(maint, [...args, '--incluir-pendentes', '--contatos', ...POR]);
      assert.equal(p2.code, 0, p2.err);
      const ok2 = await run(maint, [...args, '--incluir-pendentes', '--contatos', '--confirmar', codeOf(p2.out), ...POR]);
      assert.equal(ok2.code, 0, ok2.err);
      assert.equal((await q<{ recipient_name: string }>(maint, 'SELECT recipient_name FROM packages WHERE id = $1', [pend]))[0]!.recipient_name, '');
      assert.equal(await count(maint, 'SELECT 1 FROM contacts WHERE condo_id = $1', [a]), 0);

      // Código vencido (mais de 15 min) é recusado.
      const p3 = await run(maint, ['titular', 'anonimizar', '--condo', a, '--apto', '102', ...PED, ...POR]);
      await backdate(maint, a, 10_000, 1);
      assert.equal((await run(maint, ['titular', 'anonimizar', '--condo', a, '--apto', '102', '--confirmar', codeOf(p3.out), ...PED, ...POR])).code, 1);
      // Apto sem nada a tratar: recusa.
      assert.match((await run(maint, ['titular', 'anonimizar', '--condo', a, '--apto', '999', ...PED, ...POR])).err, /Nenhum registro/);
    },
  ],
  [
    'titular excluir e excluir-registro: apagam com eventos e assinatura; nunca de outro condomínio; pendentes só com a opção',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const dev = await seedPackage(maint, a, '201');
      const pend = await seedPackage(maint, a, '201', 'aguardando');
      const deB = await seedPackage(maint, b, '201');
      const r1 = await run(maint, ['titular', 'excluir', '--condo', a, '--apto', '201', ...PED, ...POR]);
      const ok = await run(maint, ['titular', 'excluir', '--condo', a, '--apto', '201', '--confirmar', codeOf(r1.out), ...PED, ...POR]);
      assert.equal(ok.code, 0, ok.err);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = ANY($1::uuid[])', [[dev]]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM package_events WHERE package_id = $1', [dev]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM signatures WHERE delivery_id = $1', [dev]), 0);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = $1', [pend]), 1, 'pendente fica');
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = $1', [deB]), 1);

      // excluir-registro: id de outro condomínio não é achado.
      const x = await run(maint, ['excluir-registro', '--condo', a, '--encomenda', deB, ...PED, ...POR]);
      assert.equal(x.code, 1);
      assert.match(x.err, /não encontrado/);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = $1', [deB]), 1);
      const e1 = await run(maint, ['excluir-registro', '--condo', a, '--encomenda', pend, ...PED, ...POR]);
      assert.equal(e1.code, 0, e1.err);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = $1', [pend]), 1, 'sem confirmação nada muda');
      assert.equal((await run(maint, ['excluir-registro', '--condo', a, '--encomenda', pend, '--confirmar', codeOf(e1.out), ...PED, ...POR])).code, 0);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE id = $1', [pend]), 0);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'excluir-registro'", [a]), 1);
      assert.equal((await run(maint, ['excluir-registro', '--condo', a, '--encomenda', 'abc', ...PED, ...POR])).code, 1);
    },
  ],
  [
    'condo apagar: exige suspensão de 30 dias, exportação entregue e confirmação dupla; o registro fica na cadeia da instalação',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const sa = await newSindico(maint, a);
      const sb = await newSindico(maint, b);
      await seedPackage(maint, a, '101');
      await seedPackage(maint, b, '101');
      await maint.query("INSERT INTO login_failures (username, ip_prefix, failures) VALUES ($1, 'p', 1)", [sa.user]);
      const apagar = ['condo', 'apagar', '--condo', a];
      assert.match((await run(maint, [...apagar, ...POR])).err, /Suspenda/);
      assert.equal((await run(maint, ['condo', 'suspender', '--condo', a, ...POR])).code, 0);
      assert.match((await run(maint, [...apagar, ...POR])).err, /30 dias/);
      await backdate(maint, a, 10_000, 31);
      assert.match((await run(maint, [...apagar, ...POR])).err, /Exporte/);
      const enc = async () => 'AGE-CIFRADO';
      assert.equal((await run(maint, ['condo', 'exportar', '--condo', a, ...POR])).code, 0, 'exportação em claro');
      assert.match((await run(maint, [...apagar, ...POR])).err, /CIFRADO/, 'em claro não libera o apagamento');
      assert.equal((await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], enc)).code, 0);

      const p1 = await run(maint, [...apagar, ...POR]);
      assert.equal(p1.code, 0, p1.err);
      assert.match(p1.out, /Nada foi alterado/);
      assert.equal(await count(maint, 'SELECT 1 FROM condos WHERE id = $1', [a]), 1);
      assert.equal((await run(maint, [...apagar, '--confirmar', 'ZZZZZZZZ', ...POR])).code, 1);
      assert.equal(await count(maint, 'SELECT 1 FROM condos WHERE id = $1', [a]), 1);
      const ok = await run(maint, [...apagar, '--confirmar', codeOf(p1.out), ...POR]);
      assert.equal(ok.code, 0, ok.err);
      assert.equal(await count(maint, 'SELECT 1 FROM condos WHERE id = $1', [a]), 0);
      for (const t of ['users', 'packages', 'package_events', 'signatures', 'audit_log', 'sessions']) {
        assert.equal(await count(maint, `SELECT 1 FROM ${t} WHERE condo_id = $1`, [a]), 0, t);
      }
      assert.equal(await count(maint, 'SELECT 1 FROM login_failures WHERE username = $1', [sa.user]), 0);
      // O outro condomínio segue inteiro, com a cadeia íntegra.
      assert.equal(await count(maint, 'SELECT 1 FROM users WHERE condo_id = $1', [b]), 1);
      assert.equal(await count(maint, 'SELECT 1 FROM packages WHERE condo_id = $1', [b]), 1);
      assert.equal(await count(maint, 'SELECT 1 FROM users WHERE username = $1', [sb.user]), 1);
      const log = (await q<{ meta: { condo: string } }>(maint, "SELECT meta FROM audit_log WHERE condo_id IS NULL AND action = 'condo-apagar' ORDER BY seq DESC LIMIT 1"))[0]!;
      assert.equal(log.meta.condo, a);
      assert.match((await run(maint, ['auditoria', 'verificar', '--condo', 'instalacao', ...POR])).out, /instalacao {2}íntegra/);
      assert.match((await run(maint, ['auditoria', 'verificar', '--condo', b, ...POR])).out, /íntegra/);

      // --sem-exportacao dispensa a exportação (e fica registrado), mas não o prazo nem o código.
      const c = await newCondo(maint);
      await run(maint, ['condo', 'suspender', '--condo', c, ...POR]);
      await backdate(maint, c, 10_000, 31);
      const q1 = await run(maint, ['condo', 'apagar', '--condo', c, '--sem-exportacao', ...POR]);
      assert.equal(q1.code, 0, q1.err);
      assert.equal((await run(maint, ['condo', 'apagar', '--condo', c, '--sem-exportacao', '--confirmar', codeOf(q1.out), ...POR])).code, 0);
      const l2 = (await q<{ meta: { sem_exportacao: boolean } }>(maint, "SELECT meta FROM audit_log WHERE condo_id IS NULL AND action = 'condo-apagar' ORDER BY seq DESC LIMIT 1"))[0]!;
      assert.equal(l2.meta.sem_exportacao, true);
    },
  ],
  [
    'access-log: leitura auditada, só do condomínio pedido, avisa se a gravação está desligada',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const b = await newCondo(maint);
      const sa = await newSindico(maint, a);
      const sb = await newSindico(maint, b);
      await maint.query("INSERT INTO access_log (condo_id, user_id, ok, ip) VALUES ($1, $2, true, '203.0.113.7:5000')", [a, await userId(maint, sa.user)]);
      await maint.query("INSERT INTO access_log (condo_id, user_id, ok, ip) VALUES ($1, $2, false, '198.51.100.9:6000')", [b, await userId(maint, sb.user)]);
      const r = await run(maint, ['access-log', '--condo', a, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes('203.0.113.7:5000') && !r.out.includes('198.51.100.9'));
      assert.match(r.out, /1 registro/);
      assert.ok(!r.err.includes('203.0.113.7'));
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura' AND meta->>'comando' = 'access-log'", [a]), 1);
      assert.match((await run(maint, ['access-log', '--condo', a, '--desde', '2999-01-01', ...POR])).out, /0 registro/);
      assert.equal((await run(maint, ['access-log', '--condo', a, '--desde', 'ontem', ...POR])).code, 2);
    },
  ],
  [
    'comandos novos: sem --por recusam (código 2) e não gravam nada; ajuda lista todos',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const antes = await count(maint, 'SELECT 1 FROM audit_log');
      const cmds = [
        ['sindico', 'substituir', '--condo', a, '--usuario', 'abc'],
        ['sessoes', 'derrubar', '--condo', a],
        ['condo', 'suspender', '--condo', a],
        ['condo', 'reativar', '--condo', a],
        ['condo', 'exportar', '--condo', a],
        ['condo', 'apagar', '--condo', a],
        ['titular', 'consultar', '--condo', a, '--apto', '1'],
        ['titular', 'exportar', '--condo', a, '--apto', '1'],
        ['titular', 'anonimizar', '--condo', a, '--apto', '1'],
        ['titular', 'excluir', '--condo', a, '--apto', '1'],
        ['excluir-registro', '--condo', a, '--encomenda', randomUUID()],
        ['access-log', '--condo', a],
        ['auditoria', 'verificar', '--condo', a],
      ];
      for (const c of cmds) {
        const r = await run(maint, c);
        assert.equal(r.code, 2, c.join(' '));
        assert.equal(r.out, '');
      }
      assert.equal(await count(maint, 'SELECT 1 FROM audit_log'), antes);
      const h = await run(maint, ['ajuda']);
      for (const k of ['sindico substituir', 'sessoes derrubar', 'condo suspender', 'condo exportar', 'condo apagar', 'titular anonimizar', 'excluir-registro', 'access-log', 'auditoria verificar']) {
        assert.ok(h.out.includes(k), k);
      }
    },
  ],
  [
    'titular: apto normalizado como no app ("0302" = "302", bloco em maiúsculas); vazio é recusado; --pedido obrigatório',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      await seedPackage(maint, a, '302', 'entregue', 'B');
      const r = await run(maint, ['titular', 'consultar', '--condo', a, '--apto', '0302', '--bloco', 'b', ...PED, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /encomendas: 1/);
      assert.equal((await run(maint, ['titular', 'consultar', '--condo', a, '--apto', '!!', ...PED, ...POR])).code, 2);
      assert.equal((await run(maint, ['titular', 'consultar', '--condo', a, '--apto', '1', '--bloco', '!!', ...PED, ...POR])).code, 2);
      for (const bad of ['x', 'a'.repeat(81), 'ref;rm', 'com espaco', 'a@b.com']) assert.equal((await run(maint, ['titular', 'consultar', '--condo', a, '--apto', '302', '--pedido', bad, ...POR])).code, 2, bad);
    },
  ],
  [
    'titular anonimizar: código ANON-n, datas só com o dia; --sem-apto apaga bloco e apto',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const id = await seedPackage(maint, a, '401', 'entregue', 'C');
      const args = ['titular', 'anonimizar', '--condo', a, '--apto', '401', '--bloco', 'C', '--sem-apto', ...PED];
      const p1 = await run(maint, [...args, ...POR]);
      assert.equal((await run(maint, [...args, '--confirmar', codeOf(p1.out), ...POR])).code, 0);
      const r = (await q<{ code: string; block: string; unit: string; day: boolean; ev: boolean }>(maint,
        "SELECT code, block, unit, received_at = date_trunc('day', received_at) AS day, (SELECT at = date_trunc('day', at) FROM package_events WHERE package_id = $1) AS ev FROM packages WHERE id = $1", [id]))[0]!;
      assert.match(r.code, /^ANON-[0-9a-f]{8}$/);
      assert.deepEqual([r.block, r.unit, r.day, r.ev], ['', 'ANON', true, true]);
      assert.equal((await run(maint, ['titular', 'anonimizar', '--condo', a, '--apto', '401', '--sem-apto', '--incluir-pendentes', ...PED, ...POR])).code, 2);
      const id2 = await seedPackage(maint, a, '402');
      const a2 = ['titular', 'anonimizar', '--condo', a, '--apto', '402', ...PED];
      const p2 = await run(maint, [...a2, ...POR]);
      assert.equal((await run(maint, [...a2, '--confirmar', codeOf(p2.out), ...POR])).code, 0);
      const k = (await q<{ code: string; unit: string }>(maint, 'SELECT code, unit FROM packages WHERE id = $1', [id2]))[0]!;
      assert.ok(/^ANON-[0-9a-f]{8}$/.test(k.code) && k.unit === '402' && k.code !== r.code);
    },
  ],
  [
    'recusa com --condo válido também fica na cadeia do condomínio; confirmação amarra o efeito',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      await seedPackage(maint, a, '501');
      const antes = await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'recusado'", [a]);
      assert.equal((await run(maint, ['condo', 'reativar', '--condo', a, ...POR])).code, 1);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'recusado'", [a]), antes + 1);
      const args = ['titular', 'excluir', '--condo', a, '--apto', '501', ...PED];
      const p1 = await run(maint, [...args, ...POR]);
      await seedPackage(maint, a, '501');
      const bad = await run(maint, [...args, '--confirmar', codeOf(p1.out), ...POR]);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /efeito mudou/);
      assert.equal(await count(maint, "SELECT 1 FROM packages WHERE condo_id = $1 AND unit = '501'", [a]), 2);
      const p2 = await run(maint, [...args, ...POR]);
      assert.equal((await run(maint, [...args, '--confirmar', codeOf(p2.out), ...POR])).code, 0);
    },
  ],
  [
    'access-log: mais de 5000 registros avisa e corta; age ausente (sonda) recusa antes de ler; age_indisponivel x age_falhou',
    async ({ maint }) => {
      if (!maint) return;
      const a = await newCondo(maint);
      const s = await newSindico(maint, a);
      await maint.query("INSERT INTO access_log (condo_id, user_id, ok, ip) SELECT $1, $2, true, '203.0.113.7:1' FROM generate_series(1, 5001)", [a, await userId(maint, s.user)]);
      const r = await run(maint, ['access-log', '--condo', a, ...POR]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /mais de 5000.*--desde/);
      assert.match(r.out, /5000 registro/);
      const antes = await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura'", [a]);
      const enc = async () => 'X';
      const sem = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], enc, () => Promise.resolve(false));
      assert.equal(sem.code, 2);
      assert.match(sem.err, /binário age não foi encontrado/);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'leitura'", [a]), antes, 'nada foi lido');
      const ind = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], () => Promise.reject(new Error('age_indisponivel')), () => Promise.resolve(true));
      assert.match(ind.err, /binário age não foi encontrado/);
      const fal = await run(maint, ['condo', 'exportar', '--condo', a, '--para', AGE, ...POR], () => Promise.reject(new Error('age_falhou')), () => Promise.resolve(true));
      assert.match(fal.err, /age falhou/);
      assert.equal(await count(maint, "SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'exportacao-entregue'", [a]), 0, 'só conta depois do age sair 0');
    },
  ],
];
