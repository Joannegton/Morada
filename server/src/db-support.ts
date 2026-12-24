import type { Db, Queryable } from './db.ts';

/**
 * Consultas da CLI de suporte e do expurgo. Roda como `portaria_maint` (BYPASSRLS): por isso fica na camada de banco
 * (`db*.ts`) e é a única via de SQL da CLI. Toda operação grava `audit_log` com `actor_kind = 'suporte'` na MESMA
 * transação do que fez (inclusive as leituras, S6): condomínio afetado ou, sem condomínio, a cadeia da instalação (nulo).
 * Nada aqui recebe nem grava senha em claro: só o hash scrypt calculado por quem chama.
 */

/** Falha prevista, com mensagem curta em pt-BR para o operador. */
export class SupportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupportError';
  }
}

/** Mesma chave do gatilho `audit_chain_trg`: serializa quem escreve na mesma cadeia. */
const CHAIN_LOCK_SEED = 727028;
export const TEMP_PASSWORD_HOURS = 72;
export const AUDIT_RETENTION_DAYS = 365;
/** S11: o IP dos logins fica 6 meses. */
export const ACCESS_LOG_RETENTION = '6 months';

export interface CondoRow {
  id: string;
  name: string;
  status: string;
  retention_days: number;
  has_sindico: boolean;
}

export interface AuditRow {
  seq: string;
  at: Date;
  actor_kind: string;
  actor_support: string | null;
  action: string;
  target_user_id: string | null;
  meta: Record<string, unknown>;
}

export interface AuditView {
  rows: AuditRow[];
  head: { seq: number; head: string } | null;
  /** Seq da primeira linha inconsistente, ou null se a cadeia está íntegra. */
  badSeq: number | null;
  /** Início da verificação: 1, ou o da última âncora de expurgo. */
  fromSeq: number;
}

export type FormerSindico = 'desativar' | 'rebaixar';

export interface ChainCheck {
  /** Id do condomínio ou `instalacao`. */
  chain: string;
  head: { seq: number; head: string } | null;
  badSeq: number | null;
  fromSeq: number;
}

export type AuditSince = { kind: 'seq'; value: number } | { kind: 'data'; value: string };

export interface PurgeResult {
  loginFailures: number;
  sessions: number;
  /** Convites usados, revogados ou vencidos há mais de 30 dias. */
  invites: number;
  packages: number;
  signatures: number;
  accessLog: number;
  auditLines: number;
  /** Cadeias não expurgadas por estarem inconsistentes (ficam como estão, para investigação). */
  auditSkipped: number;
  /** Cadeias não expurgadas (id do condomínio ou `instalacao`). */
  skippedChains: string[];
}

export interface Support {
  createCondo(por: string, name: string): Promise<string>;
  listCondos(por: string): Promise<CondoRow[]>;
  createSindico(por: string, condoId: string, username: string, name: string, hash: string): Promise<string>;
  /** `antigo`: o síndico anterior é desativado ou rebaixado a subsíndico (as sessões dele caem nos dois casos). */
  replaceSindico(por: string, condoId: string, username: string, name: string | null, hash: string, antigo?: FormerSindico): Promise<{ id: string; previousId: string }>;
  setCondoStatus(por: string, condoId: string, status: 'ativo' | 'suspenso'): Promise<void>;
  /** Derruba as sessões de uma pessoa (`usuario`) ou de todo o condomínio (`condo`); devolve quantas. */
  dropSessions(por: string, target: { usuario: string } | { condo: string }): Promise<number>;
  /** Verifica a cadeia de auditoria de um condomínio, da instalação ou de todas (a leitura também fica na cadeia). */
  verifyChains(por: string, scope: { condo: string } | 'instalacao' | 'todas'): Promise<ChainCheck[]>;
  resetPassword(por: string, username: string, hash: string): Promise<string>;
  unlock(por: string, username: string): Promise<number>;
  readAudit(por: string, condoId: string | null, since: AuditSince | null): Promise<AuditView>;
  purge(por: string): Promise<PurgeResult>;
  /** Recusa depois de consultar o banco: linha `recusado` na cadeia da instalação, em transação própria (sem usuário digitado). */
  recordRefusal(por: string, comando: string, condoId?: string): Promise<void>;
}

export interface SupportOptions {
  /** Usuário do host (SSH) que rodou a CLI, vindo de SUPPORT_OPERATOR. Entra em `meta.ssh` de toda linha; o --por é só declarado. */
  ssh?: string;
}

export const num = (v: string | number | undefined): number => Number(v ?? 0);

/** Linha de auditoria do suporte. `meta` sem dado pessoal e NUNCA com senha. */
export type Audit = (tx: Queryable, por: string, condoId: string | null, action: string, target?: string | null, meta?: Record<string, unknown>) => Promise<void>;

export function makeAudit(ssh: string | undefined): Audit {
  return async (tx, por, condoId, action, target = null, meta = {}) => {
    await tx.query(
      "INSERT INTO audit_log (condo_id, actor_kind, actor_support, action, target_user_id, meta) VALUES ($1::uuid, 'suporte', $2, $3, $4::uuid, $5::jsonb)",
      [condoId, por, action, target, JSON.stringify(ssh ? { ...meta, ssh } : meta)],
    );
  };
}

/** Usuário do host: só caracteres seguros, até 32 (o resto vira "?"). */
export const cleanSsh = (v: string | undefined): string | undefined => {
  const t = (v ?? '').trim().slice(0, 32).replace(/[^A-Za-z0-9._@-]/g, '?');
  return t === '' ? undefined : t;
};

export const lockChain = (tx: Queryable, condoId: string | null) =>
  tx.query("SELECT pg_advisory_xact_lock(hashtextextended(coalesce($1::text, 'instalacao'), $2::bigint))", [condoId, CHAIN_LOCK_SEED]);

/** Início da verificação: o `a_partir_de` da última âncora de expurgo da cadeia (só linhas do suporte), ou 1. */
export async function chainStart(tx: Queryable, condoId: string | null): Promise<number> {
  const r = await tx.query<{ s: string }>(
    "SELECT (meta->>'a_partir_de') AS s FROM audit_log WHERE condo_id IS NOT DISTINCT FROM $1::uuid AND actor_kind = 'suporte' AND action = 'expurgo-auditoria' ORDER BY seq DESC LIMIT 1",
    [condoId],
  );
  const n = Number(r.rows[0]?.s);
  return Number.isSafeInteger(n) && n >= 1 ? n : 1;
}

/** Mesma função do banco que a API usa (migration 0010): verifica a partir da última âncora de expurgo, se ela for válida. */
export async function verify(tx: Queryable, condoId: string | null): Promise<number | null> {
  const r = await tx.query<{ bad: string | null }>('SELECT audit_verify_anchored($1::uuid)::text AS bad', [condoId]);
  const bad = r.rows[0]?.bad;
  return bad == null ? null : Number(bad);
}

export async function requireCondo(tx: Queryable, condoId: string): Promise<void> {
  const r = await tx.query('SELECT 1 FROM condos WHERE id = $1', [condoId]);
  if (r.rows.length === 0) throw new SupportError('Condomínio não encontrado.');
}

const isDupe = (err: unknown): boolean => (err as { code?: string } | null)?.code === '23505';

/** Corrida entre dois operadores: a unicidade do banco ganha; a mensagem não revela qual índice. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isDupe(err)) throw new SupportError('Conflito ao gravar (usuário ou síndico já existe). Confira e tente de novo.');
    throw err;
  }
}

const TEMP_SET = `must_change_password = true, temp_password_expires_at = now() + interval '${TEMP_PASSWORD_HOURS} hours'`;

/** Único INSERT de síndico com provisória (criar e trocar). */
async function insertSindico(tx: Queryable, condoId: string, username: string, name: string, hash: string): Promise<string> {
  const r = await tx.query<{ id: string }>(
    `INSERT INTO users (condo_id, username, name, role, password_hash, must_change_password, temp_password_expires_at)
     VALUES ($1, $2, $3, 'sindico', $4, true, now() + interval '${TEMP_PASSWORD_HOURS} hours') RETURNING id`,
    [condoId, username, name, hash],
  );
  return r.rows[0]!.id;
}

export function createSupport(db: Db, options: SupportOptions = {}): Support {
  const audit = makeAudit(cleanSsh(options.ssh));
  return {
    async recordRefusal(por, comando, condoId) {
      await db.transaction(async (tx) => {
        await audit(tx, por, null, 'recusado', null, { comando });
        // Com um condomínio válido, a recusa também fica na cadeia dele (transparência para a administração).
        if (condoId && (await tx.query('SELECT 1 FROM condos WHERE id = $1', [condoId])).rows.length > 0) await audit(tx, por, condoId, 'recusado', null, { comando });
      });
    },

    createCondo: (por, name) =>
      db.transaction(async (tx) => {
        const r = await tx.query<{ id: string }>('INSERT INTO condos (name) VALUES ($1) RETURNING id', [name]);
        const id = r.rows[0]!.id;
        await audit(tx, por, id, 'condo-criar');
        return id;
      }),

    listCondos: (por) =>
      db.transaction(async (tx) => {
        await audit(tx, por, null, 'leitura', null, { comando: 'condo-listar' });
        const r = await tx.query<CondoRow>(
          `SELECT c.id, c.name, c.status, c.retention_days,
                  EXISTS (SELECT 1 FROM users u WHERE u.condo_id = c.id AND u.role = 'sindico' AND u.active) AS has_sindico
             FROM condos c ORDER BY c.created_at, c.id`,
        );
        return r.rows;
      }),

    createSindico: (por, condoId, username, name, hash) =>
      guarded(() =>
        db.transaction(async (tx) => {
          await requireCondo(tx, condoId);
          if ((await tx.query("SELECT 1 FROM users WHERE condo_id = $1 AND role = 'sindico' AND active", [condoId])).rows.length > 0) {
            throw new SupportError('Esse condomínio já tem síndico ativo. Para trocar, use "sindico trocar".');
          }
          if ((await tx.query('SELECT 1 FROM users WHERE username = $1', [username])).rows.length > 0) throw new SupportError('Esse usuário já existe.');
          const id = await insertSindico(tx, condoId, username, name, hash);
          await audit(tx, por, condoId, 'sindico-criar', id);
          return id;
        }),
      ),

    replaceSindico: (por, condoId, username, name, hash, antigo = 'desativar') =>
      guarded(() =>
        db.transaction(async (tx) => {
          await requireCondo(tx, condoId);
          const cur = await tx.query<{ id: string }>("SELECT id FROM users WHERE condo_id = $1 AND role = 'sindico' AND active FOR UPDATE", [condoId]);
          const previousId = cur.rows[0]?.id;
          if (!previousId) throw new SupportError('Esse condomínio não tem síndico ativo. Use "sindico criar".');
          const ex = await tx.query<{ id: string; condo_id: string; role: string; active: boolean }>('SELECT id, condo_id, role, active FROM users WHERE username = $1 FOR UPDATE', [username]);
          const found = ex.rows[0];
          if (found && found.condo_id !== condoId) throw new SupportError('Esse usuário já existe em outro condomínio.');
          if (found?.id === previousId) throw new SupportError('Essa pessoa já é o síndico.');
          if (found && !found.active) throw new SupportError('Usuário desativado. Reative-o antes ou escolha outro.');
          if (found?.role === 'morador') throw new SupportError('Morador não pode virar síndico.');
          // O índice de um síndico ativo por condomínio exige tirar o atual antes de pôr o novo.
          if (antigo === 'rebaixar') await tx.query("UPDATE users SET role = 'subsindico', block = NULL, unit = NULL WHERE id = $1", [previousId]);
          else await tx.query('UPDATE users SET active = false, deactivated_at = now() WHERE id = $1', [previousId]);
          await tx.query('DELETE FROM sessions WHERE user_id = $1', [previousId]);
          let id: string;
          if (found) {
            id = found.id;
            await tx.query(
              `UPDATE users SET role = 'sindico', block = NULL, unit = NULL,
                      name = coalesce($2, name), password_hash = $3, ${TEMP_SET} WHERE id = $1`,
              [id, name, hash],
            );
            await tx.query('DELETE FROM sessions WHERE user_id = $1', [id]);
          } else {
            if (!name) throw new SupportError('Informe --nome para criar o novo síndico.');
            id = await insertSindico(tx, condoId, username, name, hash);
          }
          await audit(tx, por, condoId, 'sindico-substituir', id, { anterior: previousId, promovido: Boolean(found), antigo });
          return { id, previousId };
        }),
      ),

    setCondoStatus: (por, condoId, status) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        const r = await tx.query('UPDATE condos SET status = $2 WHERE id = $1 AND status <> $2 RETURNING id', [condoId, status]);
        if (r.rows.length === 0) throw new SupportError(status === 'suspenso' ? 'O condomínio já está suspenso.' : 'O condomínio já está ativo.');
        await audit(tx, por, condoId, status === 'suspenso' ? 'condo-suspender' : 'condo-reativar');
      }),

    dropSessions: (por, target) =>
      db.transaction(async (tx) => {
        if ('usuario' in target) {
          const u = (await tx.query<{ id: string; condo_id: string }>('SELECT id, condo_id FROM users WHERE username = $1', [target.usuario])).rows[0];
          if (!u) throw new SupportError('Usuário não encontrado.');
          const d = await tx.query<{ n: string }>('WITH d AS (DELETE FROM sessions WHERE user_id = $1 RETURNING 1) SELECT count(*)::text AS n FROM d', [u.id]);
          const n = num(d.rows[0]?.n);
          await audit(tx, por, u.condo_id, 'sessoes-derrubar', u.id, { escopo: 'pessoa', sessoes: n });
          return n;
        }
        await requireCondo(tx, target.condo);
        const d = await tx.query<{ n: string }>('WITH d AS (DELETE FROM sessions WHERE condo_id = $1 RETURNING 1) SELECT count(*)::text AS n FROM d', [target.condo]);
        const n = num(d.rows[0]?.n);
        await audit(tx, por, target.condo, 'sessoes-derrubar', null, { escopo: 'condominio', sessoes: n });
        return n;
      }),

    verifyChains: (por, scope) =>
      db.transaction(async (tx) => {
        if (typeof scope === 'object') await requireCondo(tx, scope.condo);
        const ids: (string | null)[] =
          scope === 'todas' ? [null, ...(await tx.query<{ id: string }>('SELECT id FROM condos ORDER BY id')).rows.map((r) => r.id)] : scope === 'instalacao' ? [null] : [scope.condo];
        for (const id of ids) await lockChain(tx, id);
        await audit(tx, por, typeof scope === 'object' ? scope.condo : null, 'leitura', null, { comando: 'auditoria-verificar', cadeias: ids.length });
        const out: ChainCheck[] = [];
        for (const id of ids) {
          const h = await tx.query<{ seq: string; head: string }>('SELECT seq::text AS seq, head FROM audit_head($1::uuid)', [id]);
          out.push({
            chain: id ?? 'instalacao',
            head: h.rows[0] ? { seq: Number(h.rows[0].seq), head: h.rows[0].head } : null,
            badSeq: await verify(tx, id),
            fromSeq: await chainStart(tx, id),
          });
        }
        return out;
      }),

    resetPassword: (por, username, hash) =>
      db.transaction(async (tx) => {
        const r = await tx.query<{ id: string; condo_id: string; active: boolean }>('SELECT id, condo_id, active FROM users WHERE username = $1 FOR UPDATE', [username]);
        const u = r.rows[0];
        if (!u) throw new SupportError('Usuário não encontrado.');
        if (!u.active) throw new SupportError('Usuário desativado.');
        await tx.query(`UPDATE users SET password_hash = $2, ${TEMP_SET} WHERE id = $1`, [u.id, hash]);
        await tx.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
        await audit(tx, por, u.condo_id, 'senha-redefinir', u.id);
        return u.id;
      }),

    unlock: (por, username) =>
      db.transaction(async (tx) => {
        const r = await tx.query<{ id: string; condo_id: string }>('SELECT id, condo_id FROM users WHERE username = $1', [username]);
        const u = r.rows[0];
        if (!u) throw new SupportError('Usuário não encontrado.');
        const d = await tx.query<{ n: string }>('WITH d AS (DELETE FROM login_failures WHERE username = $1 RETURNING 1) SELECT count(*)::text AS n FROM d', [username]);
        const n = num(d.rows[0]?.n);
        await audit(tx, por, u.condo_id, 'usuario-desbloquear', u.id, { linhas: n });
        return n;
      }),

    readAudit: (por, condoId, since) =>
      db.transaction(async (tx) => {
        if (condoId) await requireCondo(tx, condoId);
        await lockChain(tx, condoId);
        await audit(tx, por, condoId, 'leitura', null, { comando: 'auditoria', ...(since ? { desde: String(since.value) } : {}) });
        const fromSeq = await chainStart(tx, condoId);
        const r = await tx.query<AuditRow>(
          `SELECT seq::text AS seq, at, actor_kind, actor_support, action, target_user_id, meta FROM audit_log
            WHERE condo_id IS NOT DISTINCT FROM $1::uuid AND seq >= $2::bigint
              AND ($3::bigint IS NULL OR seq >= $3::bigint) AND ($4::timestamptz IS NULL OR at >= $4::timestamptz)
            ORDER BY seq`,
          [condoId, fromSeq, since?.kind === 'seq' ? since.value : null, since?.kind === 'data' ? since.value : null],
        );
        const h = await tx.query<{ seq: string; head: string }>('SELECT seq::text AS seq, head FROM audit_head($1::uuid)', [condoId]);
        const head = h.rows[0] ? { seq: Number(h.rows[0].seq), head: h.rows[0].head } : null;
        return { rows: r.rows, head, badSeq: await verify(tx, condoId), fromSeq };
      }),

    purge: (por) =>
      db.transaction(async (tx) => {
        const count = async (sql: string): Promise<number> => num((await tx.query<{ n: string }>(sql)).rows[0]?.n);
        const loginFailures = await count('SELECT maint_purge_login_failures()::text AS n');
        const sessions = await count('WITH d AS (DELETE FROM sessions WHERE expires_at < now() RETURNING 1) SELECT count(*)::text AS n FROM d');
        // Convites encerrados (usado, revogado ou vencido) há mais de 30 dias: o código já não vale e o hash não tem mais utilidade.
        const invites = await count(
          "WITH d AS (DELETE FROM resident_invites WHERE coalesce(used_at, revoked_at, expires_at) < now() - interval '30 days' RETURNING 1) SELECT count(*)::text AS n FROM d",
        );
        // Baixadas (entregue, devolvido, cancelado) além de retention_days; pendentes nunca. Eventos e assinatura saem em cascata.
        const expired = `p.status <> 'aguardando' AND coalesce(p.delivered_at, p.updated_at) < now() - c.retention_days * interval '1 day'`;
        const signatures = await count(
          `SELECT count(*)::text AS n FROM signatures s JOIN packages p ON p.condo_id = s.condo_id AND p.id = s.delivery_id JOIN condos c ON c.id = p.condo_id WHERE ${expired}`,
        );
        const packages = await count(
          `WITH d AS (DELETE FROM packages p USING condos c WHERE c.id = p.condo_id AND ${expired} RETURNING 1) SELECT count(*)::text AS n FROM d`,
        );

        // Auditoria: só com mais de 365 dias. Antes de apagar, uma linha âncora (na própria cadeia) diz de onde a verificação
        // passa a valer e guarda o fim do trecho apagado; a cadeia que já está inconsistente não é tocada.
        const accessLog = await count(`WITH d AS (DELETE FROM access_log WHERE at < now() - interval '${ACCESS_LOG_RETENTION}' RETURNING 1) SELECT count(*)::text AS n FROM d`);
        let auditLines = 0;
        const skippedChains: string[] = [];
        const chains = await tx.query<{ condo_id: string | null }>(
          `SELECT DISTINCT condo_id FROM audit_log WHERE at < now() - interval '${AUDIT_RETENTION_DAYS} days'`,
        );
        for (const { condo_id } of chains.rows) {
          await lockChain(tx, condo_id);
          // Corte seguro: tudo antes da primeira linha recente (ou a cadeia inteira, se nenhuma é recente). Nunca apaga linha recente.
          const cut = await tx.query<{ cut: string | null; n: string; tail: string | null }>(
            `WITH c AS (
               SELECT coalesce(min(seq) FILTER (WHERE at >= now() - interval '${AUDIT_RETENTION_DAYS} days') - 1, max(seq)) AS cut
                 FROM audit_log WHERE condo_id IS NOT DISTINCT FROM $1::uuid)
             SELECT c.cut::text AS cut, (SELECT count(*) FROM audit_log a WHERE a.condo_id IS NOT DISTINCT FROM $1::uuid AND a.seq <= c.cut)::text AS n,
                    (SELECT right(encode(a.hash, 'hex'), 16) FROM audit_log a WHERE a.condo_id IS NOT DISTINCT FROM $1::uuid AND a.seq = c.cut) AS tail
               FROM c`,
            [condo_id],
          );
          const cutSeq = cut.rows[0]?.cut == null ? null : Number(cut.rows[0].cut);
          if (cutSeq === null || num(cut.rows[0]!.n) === 0) continue;
          if ((await verify(tx, condo_id)) !== null) {
            skippedChains.push(condo_id ?? 'instalacao');
            continue;
          }
          await audit(tx, por, condo_id, 'expurgo-auditoria', null, { a_partir_de: cutSeq + 1, apagadas_ate: cutSeq, hash_ate: cut.rows[0]!.tail, linhas: num(cut.rows[0]!.n) });
          const del = await tx.query<{ n: string }>(
            'WITH d AS (DELETE FROM audit_log WHERE condo_id IS NOT DISTINCT FROM $1::uuid AND seq <= $2::bigint RETURNING 1) SELECT count(*)::text AS n FROM d',
            [condo_id, cutSeq],
          );
          auditLines += num(del.rows[0]?.n);
        }

        const result: PurgeResult = { loginFailures, sessions, invites, packages, signatures, accessLog, auditLines, auditSkipped: skippedChains.length, skippedChains };
        await audit(tx, por, null, 'expurgo', null, {
          login_failures: loginFailures, sessoes: sessions, convites: invites, encomendas: packages, assinaturas: signatures, access_log: accessLog,
          auditoria: auditLines, cadeias_puladas: skippedChains,
        });
        return result;
      }),
  };
}
