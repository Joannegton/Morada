import type { Db, Queryable } from './db.ts';

/**
 * Acesso ao banco do servidor central. É a ÚNICA via das rotas autenticadas (S2):
 *   - `withCondo`: transação com `app.condo_id` fixo, e a RLS (FORCE) só deixa passar as linhas daquele condomínio;
 *   - `auth`: as funções SECURITY DEFINER (`auth_*`), para o que roda antes de saber o condomínio.
 * As rotas recebem `Central`, nunca o `Db` cru. `tests/central-lint.test.ts` recusa `.query(`/`.exec(`/`.transaction(`
 * fora dos arquivos `db*.ts`.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Condomínio inválido (não é uuid). Erro de programação da rota: o id vem da sessão, nunca do cliente. */
export class InvalidCondoError extends Error {
  constructor() {
    super('condomínio inválido');
    this.name = 'InvalidCondoError';
  }
}

export type DbRole = 'sindico' | 'subsindico' | 'porteiro' | 'morador';
export type CondoStatus = 'ativo' | 'suspenso';

/**
 * Roda `fn` numa transação em que só o condomínio informado é visível (e gravável). Qualquer erro faz ROLLBACK.
 * Sempre assíncrona: id inválido rejeita a promessa (nunca lança de forma síncrona).
 */
export async function withCondo<T>(db: Db, condoId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
  // O id vem da sessão, nunca do cliente; mesmo assim, só uuid: nada além disso chega ao set_config.
  if (!UUID_RE.test(condoId)) throw new InvalidCondoError();
  return db.transaction(async (tx) => {
    // Fixa o isolamento (o padrão do Postgres, sem depender da configuração do servidor ou do papel): tem de ser o 1º comando.
    await tx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    // is_local = true: vale só nesta transação (a conexão volta limpa para o pool).
    await tx.query("SELECT set_config('app.condo_id', $1, true)", [condoId]);
    return fn(tx);
  });
}

export interface LoginRow {
  user_id: string;
  condo_id: string;
  role: DbRole;
  name: string;
  /** Nulo se o par (conta, prefixo de IP) está travado: nem se compara a senha. */
  password_hash: string | null;
  must_change_password: boolean;
  temp_password_expires_at: Date | null;
  active: boolean;
  condo_status: CondoStatus;
  locked_until: Date | null;
}

export interface SessionRow {
  user_id: string;
  condo_id: string;
  username: string;
  name: string;
  role: DbRole;
  block: string | null;
  unit: string | null;
  must_change_password: boolean;
  active: boolean;
  condo_status: CondoStatus;
  auto_lock_minutes: number;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  /** Tela oculta há mais de 60 s sem interação (S21): a API derruba a sessão. */
  hidden_expired: boolean;
}

export interface AuditEntry {
  actorKind: 'usuario' | 'sistema';
  actorUserId?: string | null;
  action: string;
  targetUserId?: string | null;
  /** Sem dado pessoal. */
  meta?: Record<string, unknown>;
}

export interface FailResult {
  /** Até quando o par (usuário digitado, prefixo) fica travado (nulo = não travou). */
  lockedUntil: Date | null;
  /** A conta chegou a 100 erros na última hora (todos os prefixos): gravar `login-ataque`; não tranca ninguém. */
  accountCeiling: boolean;
}

/** Todos os parâmetros `ipPrefix` (/24 ou /64) são obrigatórios e não vazios: o banco recusa de outro jeito. */
export interface Central {
  withCondo<T>(condoId: string, fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** `SELECT 1`, para o /healthz. */
  ping(): Promise<void>;
  auth: {
    login(username: string, ipPrefix: string): Promise<LoginRow | null>;
    /** Trava do par (usuário digitado, prefixo), também para usuário que não existe. */
    lockState(username: string, ipPrefix: string): Promise<Date | null>;
    session(tokenHash: Uint8Array): Promise<SessionRow | null>;
    /** Erro de senha (conta existente ou não: mesmo caminho). */
    fail(username: string, ipPrefix: string, ip?: string | null): Promise<FailResult>;
    /** Login certo: cria a sessão (até 12 h para a equipe, 90 dias para o morador). Recusa par travado e provisória vencida. `ip` só é gravado com o access_log ligado. */
    ok(userId: string, tokenHash: Uint8Array, expiresAt: Date, ipPrefix: string, ip?: string | null): Promise<void>;
    /** Renova a inatividade. Falso se a sessão já venceu (a API responde 401). */
    touch(tokenHash: Uint8Array): Promise<boolean>;
    logout(tokenHash: Uint8Array): Promise<void>;
    /** Tela oculta: grava o início (sem renovar a inatividade). A próxima interação limpa; depois de 60 s a sessão cai. */
    hidden(tokenHash: Uint8Array): Promise<void>;
    /** Condomínio de um convite de morador pendente (não usado, não revogado, no prazo, condomínio ativo), só pelo hash do código. */
    inviteCondo(codeHash: Uint8Array): Promise<string | null>;
  };
}

export function createCentral(db: Db): Central {
  const bytes = (b: Uint8Array) => Buffer.from(b);
  return {
    withCondo: (condoId, fn) => withCondo(db, condoId, fn),
    async ping() {
      await db.query('SELECT 1');
    },
    auth: {
      async login(username, ipPrefix) {
        const r = await db.query<LoginRow>('SELECT * FROM auth_login($1, $2)', [username, ipPrefix]);
        return r.rows[0] ?? null;
      },
      async lockState(username, ipPrefix) {
        const r = await db.query<{ v: Date | null }>('SELECT auth_lock_state($1, $2) AS v', [username, ipPrefix]);
        return r.rows[0]?.v ?? null;
      },
      async session(tokenHash) {
        const r = await db.query<SessionRow>('SELECT * FROM auth_session($1)', [bytes(tokenHash)]);
        return r.rows[0] ?? null;
      },
      async fail(username, ipPrefix, ip = null) {
        const r = await db.query<{ locked_until: Date | null; account_ceiling: boolean }>('SELECT * FROM auth_fail($1, $2, $3)', [username, ipPrefix, ip]);
        const row = r.rows[0];
        return { lockedUntil: row?.locked_until ?? null, accountCeiling: row?.account_ceiling ?? false };
      },
      async ok(userId, tokenHash, expiresAt, ipPrefix, ip = null) {
        await db.query('SELECT auth_ok($1, $2, $3, $4, $5)', [userId, bytes(tokenHash), expiresAt, ipPrefix, ip]);
      },
      async touch(tokenHash) {
        const r = await db.query<{ v: boolean }>('SELECT auth_touch($1) AS v', [bytes(tokenHash)]);
        return r.rows[0]?.v === true;
      },
      async hidden(tokenHash) {
        await db.query('SELECT auth_hidden($1)', [bytes(tokenHash)]);
      },
      async logout(tokenHash) {
        await db.query('SELECT auth_logout($1)', [bytes(tokenHash)]);
      },
      async inviteCondo(codeHash) {
        const r = await db.query<{ v: string | null }>('SELECT auth_invite_condo($1) AS v', [bytes(codeHash)]);
        return r.rows[0]?.v ?? null;
      },
    },
  };
}

/**
 * Derruba as sessões de um usuário (troca de senha, papel, desativação), menos `keep`. Use o `q` de `withCondo`:
 * só age no condomínio da transação e, fora dela, o banco recusa (erro, não "zero linhas").
 */
export async function dropSessions(q: Queryable, userId: string, keep: Uint8Array | null = null): Promise<void> {
  await q.query('SELECT auth_drop_sessions($1, $2)', [userId, keep ? Buffer.from(keep) : null]);
}

/** Acrescenta uma linha à auditoria do condomínio (use dentro de `withCondo`). O gatilho calcula seq, at e o hash. */
export async function appendAudit(q: Queryable, condoId: string, e: AuditEntry): Promise<void> {
  await q.query(
    'INSERT INTO audit_log (condo_id, actor_kind, actor_user_id, action, target_user_id, meta) VALUES ($1, $2, $3, $4, $5, $6)',
    [condoId, e.actorKind, e.actorUserId ?? null, e.action, e.targetUserId ?? null, JSON.stringify(e.meta ?? {})],
  );
}

/** Seq da primeira linha inconsistente da cadeia (a partir da última âncora de expurgo, se houver), ou null se íntegra. Use dentro de `withCondo(condoId, ...)`. */
export async function verifyAuditChain(q: Queryable, condoId: string): Promise<number | null> {
  const r = await q.query<{ bad: string | null }>('SELECT audit_verify_anchored($1)::text AS bad', [condoId]);
  const bad = r.rows[0]?.bad;
  return bad == null ? null : Number(bad);
}

/** Cabeça da cadeia (número da última linha e 16 últimos caracteres do hash), para o síndico anotar. */
export async function auditHead(q: Queryable, condoId: string): Promise<{ seq: number; head: string } | null> {
  const r = await q.query<{ seq: string; head: string }>('SELECT seq::text AS seq, head FROM audit_head($1)', [condoId]);
  const row = r.rows[0];
  return row ? { seq: Number(row.seq), head: row.head } : null;
}
