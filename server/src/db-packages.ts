import { LIMITS, sameUnit, unitLabel } from '../../shared/domain/packages.ts';
import { RETURN_SUGGESTED_DAYS, STALE_DAYS } from '../../shared/domain/summary.ts';
import type { Carrier, EventAction, PackageStatus } from '../../shared/domain/types.ts';
import type { Queryable } from './db.ts';
import { appendAudit, type DbRole } from './db-central.ts';
import { HttpError } from './http-error.ts';
import { safeEqual, sha256 } from './util.ts';

/**
 * SQL das encomendas (PR 4). Tudo roda dentro de `withCondo` (RLS) e, por defesa em profundidade, também filtra por
 * `condo_id` (o da sessão). Nenhum id vindo do cliente chega ao SQL fora de parâmetro.
 */

/** Teto de pendentes por condomínio (S20). */
export const MAX_PENDING = 5000;
/** Janela do "Desfazer" (o app mostra 10 s; 5 s de folga para a rede). */
export const UNDO_WINDOW_SECONDS = 15;
export const HISTORY_PAGE = 200;
export const MAX_BATCH = 200;
export const MAX_DELIVERY = 50;
/** Prazo para a administração corrigir o nome de quem retirou. */
export const CORRECTION_DAYS = 30;
/** Um limite só para o motivo (coluna `closed_reason` e detalhe do evento). */
export const REASON_MAX = LIMITS.batchReason;

export interface Actor {
  userId: string;
  name: string;
  role: DbRole;
}

export interface PackageRow {
  id: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipient_name: string;
  status: PackageStatus;
  received_at: Date;
  delivered_at: Date | null;
  delivered_by: string | null;
  picked_up_by: string | null;
  signature_id: string | null;
  closed_reason: string | null;
  stale: boolean;
  received_by_name: string | null;
  closed_by_name: string | null;
}

export interface PackageView {
  id: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
  status: PackageStatus;
  receivedAt: string;
  receivedBy: string | null;
  deliveredAt: string | null;
  closedBy: string | null;
  pickedUpBy: string | null;
  closedReason: string | null;
  hasSignature: boolean;
  /** Quem pode abrir a assinatura (S12): administração, ou o porteiro que registrou a retirada. */
  signatureVisible: boolean;
  /** Pendente há mais de 1 ano: candidata a devolução (S20). */
  returnSuggested: boolean;
}

export const SELECT_PACKAGE = `
  p.id, p.code, p.carrier, p.block, p.unit, p.recipient_name, p.status, p.received_at, p.delivered_at, p.delivered_by,
  p.picked_up_by, p.signature_id, p.closed_reason,
  (p.status = 'aguardando' AND p.received_at < now() - make_interval(days => ${RETURN_SUGGESTED_DAYS})) AS stale,
  (SELECT e.user_name FROM package_events e WHERE e.condo_id = p.condo_id AND e.package_id = p.id AND e.action = 'recebido'
    ORDER BY e.id LIMIT 1) AS received_by_name,
  (SELECT e.user_name FROM package_events e WHERE e.condo_id = p.condo_id AND e.package_id = p.id
      AND e.action IN ('entregue', 'devolvido', 'cancelado') ORDER BY e.id DESC LIMIT 1) AS closed_by_name`;

export function toView(r: PackageRow, viewer: Pick<Actor, 'userId' | 'role'>): PackageView {
  const admin = viewer.role === 'sindico' || viewer.role === 'subsindico';
  return {
    id: r.id,
    code: r.code,
    carrier: r.carrier,
    block: r.block,
    unit: r.unit,
    recipientName: r.recipient_name,
    status: r.status,
    receivedAt: new Date(r.received_at).toISOString(),
    receivedBy: r.received_by_name,
    deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
    closedBy: r.closed_by_name,
    pickedUpBy: r.picked_up_by,
    closedReason: r.closed_reason,
    hasSignature: r.signature_id !== null,
    signatureVisible: r.signature_id !== null && (admin || r.delivered_by === viewer.userId),
    returnSuggested: r.stale,
  };
}

const notFound = (): HttpError => new HttpError(404, 'nao_encontrada');
const alreadyClosed = (): HttpError => new HttpError(409, 'ja_baixada', { message: 'Essa encomenda já foi baixada.' });
const divergent = (): HttpError => new HttpError(409, 'operacao_divergente', { message: 'Esse envio já foi feito com outros dados.' });

/** Serializa por condomínio e tipo (teto de pendentes; retirada com o mesmo clientOpId). Solta no fim da transação. */
export async function lock(q: Queryable, key: string): Promise<void> {
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 410586))', [key]);
}

export async function addEvent(q: Queryable, condoId: string, packageId: string, actor: Actor, action: EventAction, detail: string | null): Promise<void> {
  await q.query(
    'INSERT INTO package_events (condo_id, package_id, user_id, user_name, user_role, action, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [condoId, packageId, actor.userId, actor.name, actor.role, action, detail],
  );
}

async function viewOf(q: Queryable, condoId: string, id: string, viewer: Actor): Promise<PackageView> {
  const r = await q.query<PackageRow>(`SELECT ${SELECT_PACKAGE} FROM packages p WHERE p.condo_id = $1 AND p.id = $2`, [condoId, id]);
  const row = r.rows[0];
  if (!row) throw notFound();
  return toView(row, viewer);
}

async function viewsOf(q: Queryable, condoId: string, ids: readonly string[], viewer: Actor): Promise<PackageView[]> {
  const r = await q.query<PackageRow>(`SELECT ${SELECT_PACKAGE} FROM packages p WHERE p.condo_id = $1 AND p.id = ANY($2::uuid[]) ORDER BY p.received_at, p.id`, [condoId, ids]);
  return r.rows.map((x) => toView(x, viewer));
}

/** Com lista de aptos cadastrada, o apto precisa constar nela (sem lista, tudo vale). */
export async function assertInList(q: Queryable, condoId: string, block: string, unit: string): Promise<void> {
  const r = await q.query<{ total: number; hit: number }>(
    'SELECT count(*)::int AS total, (count(*) FILTER (WHERE block = $2 AND unit = $3))::int AS hit FROM units WHERE condo_id = $1',
    [condoId, block, unit],
  );
  const row = r.rows[0];
  if (row && row.total > 0 && row.hit === 0) {
    throw new HttpError(422, 'fora_da_lista', { message: 'Esse apartamento não está na lista do condomínio.' });
  }
}

// ---------- receber ----------

export interface NewPackage {
  clientOpId: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
}

export async function receivePackage(
  q: Queryable,
  condoId: string,
  actor: Actor,
  input: NewPackage,
  opHash: Buffer,
): Promise<{ created: boolean; pkg: PackageView }> {
  const replay = async (): Promise<PackageView | null> => {
    const r = await q.query<{ id: string; client_op_hash: Uint8Array | null }>('SELECT id, client_op_hash FROM packages WHERE condo_id = $1 AND client_op_id = $2', [condoId, input.clientOpId]);
    const row = r.rows[0];
    if (!row) return null;
    if (!row.client_op_hash || !safeEqual(row.client_op_hash, opHash)) throw divergent();
    return viewOf(q, condoId, row.id, actor);
  };
  const again = await replay();
  if (again) return { created: false, pkg: again };

  await assertInList(q, condoId, input.block, input.unit);
  // Teto atômico: duas recebidas ao mesmo tempo não passam juntas do limite.
  await lock(q, `${condoId}:pendentes`);
  const count = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM packages WHERE condo_id = $1 AND status = 'aguardando'", [condoId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_PENDING) {
    throw new HttpError(422, 'limite_de_pendentes', { message: 'Há encomendas demais na portaria. Dê baixa nas antigas.' });
  }

  // Sem alvo no ON CONFLICT: cobre a trava de duplicado pendente e a do clientOpId (corrida entre duas requisições iguais).
  const ins = await q.query<{ id: string }>(
    `INSERT INTO packages (condo_id, code, carrier, block, unit, recipient_name, received_by, client_op_id, client_op_hash, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp()) ON CONFLICT DO NOTHING RETURNING id`,
    [condoId, input.code, input.carrier, input.block, input.unit, input.recipientName, actor.userId, input.clientOpId, opHash],
  );
  const id = ins.rows[0]?.id;
  if (!id) {
    const raced = await replay();
    if (raced) return { created: false, pkg: raced };
    throw new HttpError(409, 'duplicado_pendente', { message: 'Essa encomenda já está na portaria.' });
  }
  await addEvent(q, condoId, id, actor, 'recebido', null);
  return { created: true, pkg: await viewOf(q, condoId, id, actor) };
}

// ---------- pendentes ----------

/** Escapa `\`, `%` e `_` para uso com `LIKE ... ESCAPE '\'` (S22). */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}

export interface Search {
  /** Texto livre já limpo (código ou apto). */
  text: string;
  /** `text` como apto normalizado ("0302" -> "302") e como bloco+apto sem separador ("A302"). */
  unit: string;
  blockUnit: string;
}

/** Código (LIKE escapado), apto ou bloco+apto; `extraLike` são colunas a mais que a busca também alcança. */
function searchSql(s: Search, params: unknown[], extraLike: readonly string[] = []): string {
  params.push(`%${escapeLike(s.text)}%`);
  const like = `$${params.length}`;
  params.push(s.unit);
  const unit = `$${params.length}`;
  params.push(s.blockUnit);
  const bu = `$${params.length}`;
  const likes = ['p.code', ...extraLike].map((c) => `${c} ILIKE ${like} ESCAPE '\\'`);
  return `(${likes.join(' OR ')} OR p.unit = ${unit} OR (p.block || p.unit) = ${bu})`;
}

/** Versão barata da lista de pendentes (para o ETag): quantidade e a última alteração. Toda mudança move um dos dois. */
export async function pendingVersion(q: Queryable, condoId: string): Promise<string> {
  const r = await q.query<{ n: number; old: number; last: Date | null }>(
    `SELECT count(*)::int AS n, (count(*) FILTER (WHERE received_at < now() - make_interval(days => ${RETURN_SUGGESTED_DAYS})))::int AS old,
            max(updated_at) AS last FROM packages WHERE condo_id = $1 AND status = 'aguardando'`,
    [condoId],
  );
  const row = r.rows[0];
  // `old` entra porque a bandeira "mais de 1 ano" muda com o tempo sem mexer em linha.
  return `${row?.n ?? 0}:${row?.old ?? 0}:${row?.last ? new Date(row.last).getTime() : 0}`;
}

export async function listPending(q: Queryable, condoId: string, viewer: Actor, search: Search | null): Promise<PackageView[]> {
  const params: unknown[] = [condoId];
  const where = search ? ` AND ${searchSql(search, params)}` : '';
  const r = await q.query<PackageRow>(
    `SELECT ${SELECT_PACKAGE} FROM packages p WHERE p.condo_id = $1 AND p.status = 'aguardando'${where}
     ORDER BY p.received_at DESC, p.id DESC LIMIT ${MAX_PENDING}`,
    params,
  );
  return r.rows.map((x) => toView(x, viewer));
}

// ---------- histórico ----------

export interface HistoryFilter {
  from: Date | null;
  to: Date | null;
  status: PackageStatus | null;
  block: string | null;
  search: Search | null;
  /** `at` é o texto com microssegundos que a própria API devolveu (o Date do JS pularia ou repetiria linhas). */
  cursor: { at: string; id: string } | null;
}

export async function history(q: Queryable, condoId: string, viewer: Actor, f: HistoryFilter): Promise<{ items: PackageView[]; next: { at: string; id: string } | null }> {
  const params: unknown[] = [condoId];
  const conds: string[] = ['p.condo_id = $1'];
  const add = (sql: (n: string) => string, v: unknown): void => {
    params.push(v);
    conds.push(sql(`$${params.length}`));
  };
  if (f.from) add((n) => `p.received_at >= ${n}::timestamptz`, f.from.toISOString());
  if (f.to) add((n) => `p.received_at < ${n}::timestamptz`, f.to.toISOString());
  if (f.status) add((n) => `p.status = ${n}`, f.status);
  if (f.block !== null) add((n) => `p.block = ${n}`, f.block);
  // No histórico a busca também alcança quem retirou e o destinatário.
  if (f.search) conds.push(searchSql(f.search, params, ['p.picked_up_by', 'p.recipient_name']));
  if (f.cursor) {
    params.push(f.cursor.at, f.cursor.id);
    conds.push(`(p.received_at, p.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  const r = await q.query<PackageRow & { received_at_us: string }>(
    `SELECT ${SELECT_PACKAGE}, to_char(p.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_us
       FROM packages p WHERE ${conds.join(' AND ')}
      ORDER BY p.received_at DESC, p.id DESC LIMIT ${HISTORY_PAGE + 1}`,
    params,
  );
  const page = r.rows.slice(0, HISTORY_PAGE);
  const last = page[HISTORY_PAGE - 1];
  const next = r.rows.length > HISTORY_PAGE && last ? { at: last.received_at_us, id: last.id } : null;
  return { items: page.map((x) => toView(x, viewer)), next };
}

// ---------- detalhe ----------

export interface EventView {
  at: string;
  by: string;
  role: DbRole;
  action: EventAction;
  detail: string | null;
}

export async function packageDetail(q: Queryable, condoId: string, id: string, viewer: Actor): Promise<{ pkg: PackageView; events: EventView[] }> {
  const pkg = await viewOf(q, condoId, id, viewer);
  const ev = await q.query<{ at: Date; user_name: string; user_role: DbRole; action: EventAction; detail: string | null }>(
    'SELECT at, user_name, user_role, action, detail FROM package_events WHERE condo_id = $1 AND package_id = $2 ORDER BY id',
    [condoId, id],
  );
  return { pkg, events: ev.rows.map((e) => ({ at: new Date(e.at).toISOString(), by: e.user_name, role: e.user_role, action: e.action, detail: e.detail })) };
}

// ---------- baixas ----------

interface LockedRow {
  id: string;
  status: PackageStatus;
  block: string;
  unit: string;
  received_by: string | null;
  received_at: Date;
  late: boolean;
}

async function lockRows(q: Queryable, condoId: string, ids: readonly string[]): Promise<LockedRow[]> {
  const r = await q.query<LockedRow>(
    `SELECT id, status, block, unit, received_by, received_at, (clock_timestamp() - received_at) > make_interval(secs => ${UNDO_WINDOW_SECONDS}) AS late
       FROM packages WHERE condo_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
    [condoId, ids],
  );
  return r.rows;
}

async function lockOne(q: Queryable, condoId: string, id: string): Promise<LockedRow> {
  const row = (await lockRows(q, condoId, [id]))[0];
  if (!row) throw notFound();
  return row;
}

/** Desfazer o recebimento: só quem recebeu, até 15 s depois. Sem DELETE para a API, a encomenda vira "cancelado" (com evento). */
export async function undoReceive(q: Queryable, condoId: string, actor: Actor, id: string): Promise<PackageView> {
  const row = await lockOne(q, condoId, id);
  if (row.status !== 'aguardando') throw alreadyClosed();
  if (row.received_by !== actor.userId) throw new HttpError(403, 'so_quem_recebeu', { message: 'Só quem recebeu pode desfazer.' });
  if (row.late) throw new HttpError(409, 'fora_do_prazo', { message: 'Passou do tempo de desfazer.' });
  const reason = 'Recebimento desfeito';
  await q.query("UPDATE packages SET status = 'cancelado', delivered_at = now(), delivered_by = $3, closed_reason = $4, updated_at = clock_timestamp() WHERE condo_id = $1 AND id = $2", [condoId, id, actor.userId, reason]);
  await addEvent(q, condoId, id, actor, 'cancelado', reason);
  return viewOf(q, condoId, id, actor);
}

export async function changeUnit(q: Queryable, condoId: string, actor: Actor, id: string, block: string, unit: string): Promise<PackageView> {
  const row = await lockOne(q, condoId, id);
  if (row.status !== 'aguardando') throw alreadyClosed();
  if (sameUnit(row, { block, unit })) return viewOf(q, condoId, id, actor);
  await assertInList(q, condoId, block, unit);
  await q.query('UPDATE packages SET block = $3, unit = $4, updated_at = clock_timestamp() WHERE condo_id = $1 AND id = $2', [condoId, id, block, unit]);
  await addEvent(q, condoId, id, actor, 'apto_alterado', `${unitLabel(row)} → ${unitLabel({ block, unit })}`);
  return viewOf(q, condoId, id, actor);
}

export async function closePackage(q: Queryable, condoId: string, actor: Actor, id: string, status: 'devolvido' | 'cancelado', reason: string): Promise<PackageView> {
  const row = await lockOne(q, condoId, id);
  if (row.status !== 'aguardando') throw alreadyClosed();
  await closeRows(q, condoId, actor, [id], status, reason);
  return viewOf(q, condoId, id, actor);
}

async function closeRows(q: Queryable, condoId: string, actor: Actor, ids: readonly string[], status: 'devolvido' | 'cancelado', reason: string): Promise<void> {
  await q.query(
    'UPDATE packages SET status = $3, delivered_at = now(), delivered_by = $4, closed_reason = $5, updated_at = clock_timestamp() WHERE condo_id = $1 AND id = ANY($2::uuid[])',
    [condoId, ids, status, actor.userId, reason],
  );
  for (const id of ids) await addEvent(q, condoId, id, actor, status, reason);
}

/** Devolução em lote (só administração): tudo ou nada. */
export async function closeMany(q: Queryable, condoId: string, actor: Actor, ids: readonly string[], reason: string): Promise<PackageView[]> {
  const rows = await lockRows(q, condoId, ids);
  if (rows.length !== ids.length) throw notFound();
  if (rows.some((r) => r.status !== 'aguardando')) throw alreadyClosed();
  const times = rows.map((r) => new Date(r.received_at).getTime());
  await closeRows(q, condoId, actor, ids, 'devolvido', reason);
  await q.query("INSERT INTO audit_log (condo_id, actor_kind, actor_user_id, action, meta) VALUES ($1, 'usuario', $2, 'devolucao-lote', $3)", [
    condoId,
    actor.userId,
    JSON.stringify({
      count: ids.length,
      reason,
      // Resumo das encomendas sem listar ids: hash da lista ordenada e a faixa de datas de recebimento.
      idsSha256: sha256([...ids].sort().join(',')).toString('hex'),
      receivedMin: new Date(Math.min(...times)).toISOString(),
      receivedMax: new Date(Math.max(...times)).toISOString(),
    }),
  ]);
  return viewsOf(q, condoId, ids, actor);
}

export interface Delivery {
  clientOpId: string;
  ids: readonly string[];
  pickedUpBy: string;
  png: Buffer;
}

/** Retirada com assinatura, tudo ou nada: todas pendentes e do mesmo apto. */
export async function deliver(q: Queryable, condoId: string, actor: Actor, d: Delivery, opHash: Buffer, pngHash: Buffer): Promise<{ created: boolean; packages: PackageView[] }> {
  const replay = async (): Promise<PackageView[] | null> => {
    const r = await q.query<{ id: string; client_op_hash: Uint8Array }>('SELECT id, client_op_hash FROM signatures WHERE condo_id = $1 AND client_op_id = $2', [condoId, d.clientOpId]);
    const row = r.rows[0];
    if (!row) return null;
    if (!safeEqual(row.client_op_hash, opHash)) throw divergent();
    const pk = await q.query<{ id: string }>('SELECT id FROM packages WHERE condo_id = $1 AND signature_id = $2', [condoId, row.id]);
    return viewsOf(q, condoId, pk.rows.map((x) => x.id), actor);
  };
  // Mesma retirada chegando duas vezes ao mesmo tempo: a segunda espera a primeira e cai no replay (não em 409).
  await lock(q, `${condoId}:retirada:${d.clientOpId}`);
  const again = await replay();
  if (again) return { created: false, packages: again };

  const rows = await lockRows(q, condoId, d.ids);
  if (rows.length !== d.ids.length) throw notFound();
  if (rows.some((r) => r.status !== 'aguardando')) {
    // Defesa extra: baixada por uma retirada igual que terminou entre o replay e o bloqueio das linhas.
    const raced = await replay();
    if (raced) return { created: false, packages: raced };
    throw alreadyClosed();
  }
  const first = rows[0]!;
  if (rows.some((r) => !sameUnit(r, first))) {
    throw new HttpError(422, 'aptos_diferentes', { message: 'A retirada é de um apartamento só.' });
  }

  const sig = await q.query<{ id: string }>(
    'INSERT INTO signatures (condo_id, delivery_id, png, sha256, client_op_id, client_op_hash) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING id',
    [condoId, first.id, d.png, pngHash, d.clientOpId, opHash],
  );
  const sigId = sig.rows[0]?.id;
  if (!sigId) {
    // Corrida entre duas requisições iguais: a outra gravou primeiro.
    const raced = await replay();
    if (raced) return { created: false, packages: raced };
    throw alreadyClosed();
  }
  await q.query(
    `UPDATE packages SET status = 'entregue', delivered_at = now(), delivered_by = $3, picked_up_by = $4, signature_id = $5, updated_at = clock_timestamp()
      WHERE condo_id = $1 AND id = ANY($2::uuid[])`,
    [condoId, d.ids, actor.userId, d.pickedUpBy, sigId],
  );
  for (const id of d.ids) await addEvent(q, condoId, id, actor, 'entregue', `Retirado por ${d.pickedUpBy}`);
  return { created: true, packages: await viewsOf(q, condoId, d.ids, actor) };
}

// ---------- assinatura ----------

/** PNG da encomenda e quem registrou a retirada. Nulo se não houver (ou se for de outro condomínio: a RLS esconde). */
export async function signatureOf(q: Queryable, condoId: string, id: string): Promise<{ png: Uint8Array; deliveredBy: string | null } | null> {
  const r = await q.query<{ png: Uint8Array; delivered_by: string | null }>(
    'SELECT s.png, p.delivered_by FROM packages p JOIN signatures s ON s.condo_id = p.condo_id AND s.id = p.signature_id WHERE p.condo_id = $1 AND p.id = $2',
    [condoId, id],
  );
  const row = r.rows[0];
  return row ? { png: row.png, deliveredBy: row.delivered_by } : null;
}

// ---------- resumo ----------

export interface SummaryView {
  since: string;
  received: number;
  delivered: number;
  returned: number;
  cancelled: number;
  waitingNow: number;
  staleNow: number;
  avgPickupMs: number | null;
}

/** Mesma regra de `summarize` (shared/domain/summary.ts): fluxo do período por data de recebimento; "agora" sem filtro. */
export async function summary(q: Queryable, condoId: string, since: Date): Promise<SummaryView> {
  const r = await q.query<Record<string, number | string | null>>(
    `SELECT
       (count(*) FILTER (WHERE received_at >= $2::timestamptz))::int AS received,
       (count(*) FILTER (WHERE received_at >= $2::timestamptz AND status = 'entregue'))::int AS delivered,
       (count(*) FILTER (WHERE received_at >= $2::timestamptz AND status = 'devolvido'))::int AS returned,
       (count(*) FILTER (WHERE received_at >= $2::timestamptz AND status = 'cancelado'))::int AS cancelled,
       (count(*) FILTER (WHERE status = 'aguardando'))::int AS waiting_now,
       (count(*) FILTER (WHERE status = 'aguardando' AND received_at <= now() - make_interval(days => ${STALE_DAYS})))::int AS stale_now,
       (avg(extract(epoch FROM (delivered_at - received_at)) * 1000) FILTER (WHERE received_at >= $2::timestamptz AND status = 'entregue' AND delivered_at >= received_at))::float8 AS avg_ms
     FROM packages WHERE condo_id = $1`,
    [condoId, since.toISOString()],
  );
  const x = r.rows[0] ?? {};
  return {
    since: since.toISOString(),
    received: Number(x.received ?? 0),
    delivered: Number(x.delivered ?? 0),
    returned: Number(x.returned ?? 0),
    cancelled: Number(x.cancelled ?? 0),
    waitingNow: Number(x.waiting_now ?? 0),
    staleNow: Number(x.stale_now ?? 0),
    avgPickupMs: x.avg_ms === null || x.avg_ms === undefined ? null : Number(x.avg_ms),
  };
}

// ---------- correção do nome de quem retirou (S20) ----------

/**
 * A administração corrige o nome de quem retirou numa encomenda entregue. Fica no histórico como evento `reparo`
 * (sem o nome antigo nem o novo no evento) e na auditoria do condomínio.
 */
export async function correctPickup(q: Queryable, condoId: string, actor: Actor, id: string, pickedUpBy: string): Promise<PackageView> {
  const row = await lockOne(q, condoId, id);
  if (row.status !== 'entregue') throw new HttpError(409, 'nao_entregue', { message: 'Só dá para corrigir uma encomenda entregue.' });
  const old = await q.query<{ picked_up_by: string | null; recent: boolean }>(
    `SELECT picked_up_by, (delivered_at >= now() - make_interval(days => ${CORRECTION_DAYS})) AS recent FROM packages WHERE condo_id = $1 AND id = $2`,
    [condoId, id],
  );
  if (!old.rows[0]?.recent) throw new HttpError(422, 'prazo_correcao', { message: `Só dá para corrigir até ${CORRECTION_DAYS} dias depois da retirada.` });
  const before = sha256(old.rows[0].picked_up_by ?? '').toString('hex');
  await q.query('UPDATE packages SET picked_up_by = $3, updated_at = clock_timestamp() WHERE condo_id = $1 AND id = $2', [condoId, id, pickedUpBy]);
  await addEvent(q, condoId, id, actor, 'reparo', 'nome de quem retirou corrigido');
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'retirada-corrigida', meta: { packageId: id, previousSha256: before } });
  return viewOf(q, condoId, id, actor);
}
