import { normalizeContactEntries, type ContactEntry } from '../../shared/domain/contacts.ts';
import { monthlyReport, type MonthlyReport } from '../../shared/domain/monthly-report.ts';
import { noticeText, whatsappUrl } from '../../shared/domain/phone.ts';
import { normalizeBlock, normalizeUnit } from '../../shared/domain/packages.ts';
import type { PackageRecord } from '../../shared/domain/types.ts';
import { UserError } from '../../shared/errors.ts';
import type { Queryable } from './db.ts';
import { appendAudit } from './db-central.ts';
import { addEvent, assertInList, SELECT_PACKAGE, type Actor, type PackageRow } from './db-packages.ts';
import { moveOutUnit } from './db-residents.ts';
import { HttpError } from './http-error.ts';

/**
 * SQL do condomínio (PR 7): ajustes, lista de aptos, telefones, aviso, planilha e relatório. Tudo dentro de `withCondo` (RLS)
 * e também filtrando por `condo_id` (o da sessão). Mudança de configuração grava `audit_log` na mesma transação, sem telefone.
 */

/** Fuso do condomínio. O Brasil não tem horário de verão desde 2019: o deslocamento é fixo (-03:00). */
export const TIME_ZONE = 'America/Sao_Paulo';
export const UTC_OFFSET_MINUTES = -180;

export const RETENTION_MIN = 30;
export const RETENTION_MAX = 3650;
export const AUTO_LOCK_MIN = 2;
export const AUTO_LOCK_MAX = 30;
export const MAX_EXPORT_DAYS = 366;
export const MAX_EXPORT_ROWS = 20_000;
const MAX_REPORT_ROWS = 100_000;
/** Aviso de retirada: só vale para entregas das últimas horas. */
const PICKUP_NOTICE_HOURS = 3;

// ---------- ajustes ----------

export interface CondoSettingsView {
  name: string;
  retentionDays: number;
  autoLockMinutes: number;
  unitCount: number;
}

export async function readSettings(q: Queryable, condoId: string): Promise<CondoSettingsView> {
  const r = await q.query<{ name: string; retention_days: number; auto_lock_minutes: number; n: number }>(
    'SELECT c.name, c.retention_days, c.auto_lock_minutes, (SELECT count(*)::int FROM units u WHERE u.condo_id = c.id) AS n FROM condos c WHERE c.id = $1',
    [condoId],
  );
  const row = r.rows[0];
  if (!row) throw new HttpError(404, 'nao_encontrada');
  return { name: row.name, retentionDays: row.retention_days, autoLockMinutes: row.auto_lock_minutes, unitCount: row.n };
}

export async function updateSettings(q: Queryable, condoId: string, actor: Actor, next: { retentionDays: number; autoLockMinutes: number }): Promise<CondoSettingsView> {
  const before = await readSettings(q, condoId);
  await q.query('UPDATE condos SET retention_days = $2, auto_lock_minutes = $3 WHERE id = $1', [condoId, next.retentionDays, next.autoLockMinutes]);
  await appendAudit(q, condoId, {
    actorKind: 'usuario',
    actorUserId: actor.userId,
    action: 'ajustes-alterados',
    meta: { retentionDays: [before.retentionDays, next.retentionDays], autoLockMinutes: [before.autoLockMinutes, next.autoLockMinutes] },
  });
  return readSettings(q, condoId);
}

// ---------- lista de aptos ----------

export interface UnitItem {
  block: string;
  unit: string;
}

export async function listUnits(q: Queryable, condoId: string): Promise<UnitItem[]> {
  const r = await q.query<UnitItem>('SELECT block, unit FROM units WHERE condo_id = $1 ORDER BY block, length(unit), unit', [condoId]);
  return r.rows;
}

/** Troca a lista inteira (vazia = sem exigência). `keys` já normalizadas "BLOCO|APTO". Tudo ou nada. */
export async function replaceUnits(q: Queryable, condoId: string, actor: Actor, keys: readonly string[]): Promise<{ count: number; added: number; removed: number; contactsRemoved: number; residentsDeactivated: number }> {
  const items = keys.map((k) => {
    const bar = k.indexOf('|');
    return { block: normalizeBlock(k.slice(0, bar)), unit: normalizeUnit(k.slice(bar + 1)) };
  });
  const blocks = items.map((i) => i.block);
  const units = items.map((i) => i.unit);
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 410587))', [`${condoId}:aptos`]);
  // Os telefones dos aptos que saem da lista saem juntos, na mesma transação (minimização: sem apto na lista, sem telefone dele).
  const del = await q.query<{ n: number; c: number; gone_blocks: string[]; gone_units: string[] }>(
    `WITH keep AS (SELECT * FROM unnest($2::text[], $3::text[]) AS t(block, unit)),
          gone AS (DELETE FROM units u WHERE u.condo_id = $1 AND NOT EXISTS (SELECT 1 FROM keep k WHERE k.block = u.block AND k.unit = u.unit) RETURNING u.block, u.unit),
          cdel AS (DELETE FROM contacts c USING gone g WHERE c.condo_id = $1 AND c.block = g.block AND c.unit = g.unit RETURNING 1)
     SELECT (SELECT count(*) FROM gone)::int AS n, (SELECT count(*) FROM cdel)::int AS c,
            (SELECT coalesce(array_agg(block ORDER BY block, unit), '{}') FROM gone) AS gone_blocks,
            (SELECT coalesce(array_agg(unit ORDER BY block, unit), '{}') FROM gone) AS gone_units`,
    [condoId, blocks, units],
  );
  const ins = await q.query<{ n: number }>(
    `WITH ins AS (INSERT INTO units (condo_id, block, unit) SELECT $1, t.block, t.unit FROM unnest($2::text[], $3::text[]) AS t(block, unit) ON CONFLICT DO NOTHING RETURNING 1)
     SELECT count(*)::int AS n FROM ins`,
    [condoId, blocks, units],
  );
  // Apto que sai da lista = mudança do apto (D5): moradores, convites e sessões saem na mesma transação.
  const goneBlocks = del.rows[0]?.gone_blocks ?? [];
  const goneUnits = del.rows[0]?.gone_units ?? [];
  // Lista vazia só desliga a exigência de lista: não é mudança de apto de ninguém.
  let residentsDeactivated = 0;
  if (items.length > 0) {
    for (let i = 0; i < goneUnits.length; i++) residentsDeactivated += (await moveOutUnit(q, condoId, actor.userId, goneBlocks[i]!, goneUnits[i]!, false)).residents;
  }
  const removed = del.rows[0]?.n ?? 0;
  const contactsRemoved = del.rows[0]?.c ?? 0;
  const added = ins.rows[0]?.n ?? 0;
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'lista-aptos-alterada', meta: { count: items.length, added, removed, contactsRemoved } });
  return { count: items.length, added, removed, contactsRemoved, residentsDeactivated };
}

// ---------- telefones ----------

export interface ContactView {
  block: string;
  unit: string;
  entries: ContactEntry[];
  updatedAt: string;
}

interface ContactRow {
  block: string;
  unit: string;
  entries: ContactEntry[];
  updated_at: Date;
}
const toContact = (r: ContactRow): ContactView => ({ block: r.block, unit: r.unit, entries: r.entries, updatedAt: new Date(r.updated_at).toISOString() });

export async function listContacts(q: Queryable, condoId: string): Promise<ContactView[]> {
  const r = await q.query<ContactRow>('SELECT block, unit, entries, updated_at FROM contacts WHERE condo_id = $1 ORDER BY block, length(unit), unit', [condoId]);
  return r.rows.map(toContact);
}

/** Entradas validadas pelo domínio (`UserError` vira 422). Com lista de aptos, o apto precisa constar nela. */
export function validEntries(raw: unknown): ContactEntry[] {
  let entries: ContactEntry[];
  try {
    entries = normalizeContactEntries(raw);
  } catch (e) {
    if (e instanceof UserError) throw new HttpError(422, 'telefone_invalido', { message: e.message });
    throw e;
  }
  if (entries.length === 0) throw new HttpError(422, 'telefone_invalido', { message: 'Informe ao menos um telefone.' });
  return entries;
}

export async function saveContact(q: Queryable, condoId: string, actor: Actor, block: string, unit: string, entries: ContactEntry[]): Promise<ContactView> {
  await assertInList(q, condoId, block, unit);
  const r = await q.query<ContactRow>(
    `INSERT INTO contacts (condo_id, block, unit, entries, updated_at, updated_by) VALUES ($1, $2, $3, $4::jsonb, now(), $5)
     ON CONFLICT (condo_id, block, unit) DO UPDATE SET entries = EXCLUDED.entries, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING block, unit, entries, updated_at`,
    [condoId, block, unit, JSON.stringify(entries), actor.userId],
  );
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'telefone-alterado', meta: { block, unit, count: entries.length } });
  return toContact(r.rows[0]!);
}

export async function deleteContact(q: Queryable, condoId: string, actor: Actor, block: string, unit: string): Promise<void> {
  const r = await q.query('DELETE FROM contacts WHERE condo_id = $1 AND block = $2 AND unit = $3 RETURNING 1', [condoId, block, unit]);
  if (r.rows.length === 0) throw new HttpError(404, 'nao_encontrada');
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'telefone-apagado', meta: { block, unit } });
}

// ---------- aviso (botão "Avisar") ----------

export interface NoticeView {
  text: string;
  links: { label: string; href: string }[];
}

/**
 * Texto do aviso e os links do WhatsApp de UM apto. O texto sai do que o servidor sabe (quantas encomendas aguardam, ou a retirada
 * recém-registrada), sem nome nem código. Quem avisa recebe só os links do apto pedido, nunca a lista de telefones.
 * Cada aviso deixa um evento `aviso` em cada encomenda envolvida e uma linha na auditoria (sem telefone): receber -> avisar -> desfazer
 * continua registrado.
 */
export async function buildNotice(q: Queryable, condoId: string, actor: Actor, block: string, unit: string, kind: 'arrival' | 'pickup'): Promise<NoticeView> {
  let text: string;
  let ids: string[];
  if (kind === 'arrival') {
    const r = await q.query<{ id: string }>(
      "SELECT id FROM packages WHERE condo_id = $1 AND block = $2 AND unit = $3 AND status = 'aguardando' ORDER BY received_at DESC, id LIMIT 50",
      [condoId, block, unit],
    );
    if (r.rows.length === 0) throw new HttpError(404, 'sem_encomenda', { message: 'Nenhuma encomenda aguardando neste apartamento.' });
    ids = r.rows.map((x) => x.id);
    text = noticeText(ids.length, block, unit);
  } else {
    // Só a retirada mais recente (as encomendas da mesma assinatura), não tudo o que saiu nas últimas horas.
    const last = await q.query<{ id: string; signature_id: string | null; delivered_at: Date }>(
      `SELECT id, signature_id, delivered_at FROM packages
        WHERE condo_id = $1 AND block = $2 AND unit = $3 AND status = 'entregue' AND delivered_at >= now() - make_interval(hours => ${PICKUP_NOTICE_HOURS})
        ORDER BY delivered_at DESC, id LIMIT 1`,
      [condoId, block, unit],
    );
    const head = last.rows[0];
    if (!head) throw new HttpError(404, 'sem_encomenda', { message: 'Nenhuma retirada recente neste apartamento.' });
    const same = head.signature_id
      ? await q.query<{ id: string }>("SELECT id FROM packages WHERE condo_id = $1 AND signature_id = $2 AND status = 'entregue' ORDER BY id LIMIT 50", [condoId, head.signature_id])
      : { rows: [{ id: head.id }] };
    ids = same.rows.map((x) => x.id);
    text = noticeText(ids.length, block, unit, { kind: 'pickup', when: new Date(head.delivered_at), timeZone: TIME_ZONE });
  }
  for (const id of ids) await addEvent(q, condoId, id, actor, 'aviso', null);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'aviso-consultado', meta: { packageId: ids[0], count: ids.length, kind } });
  const c = await q.query<{ entries: ContactEntry[] }>('SELECT entries FROM contacts WHERE condo_id = $1 AND block = $2 AND unit = $3', [condoId, block, unit]);
  const entries = c.rows[0]?.entries ?? [];
  const links = entries.map((e, i) => ({ label: e.label ? `Avisar ${e.label}` : entries.length > 1 ? `Avisar telefone ${i + 1}` : 'Avisar no WhatsApp', href: whatsappUrl(text, e.phone) }));
  if (links.length === 0) links.push({ label: 'Abrir WhatsApp', href: whatsappUrl(text) });
  return { text, links };
}

// ---------- planilha ----------

/** Encomendas recebidas nos últimos `days` dias, como registro do domínio (para `toCsv`). Sem telefone. */
export async function exportRows(q: Queryable, condoId: string, days: number): Promise<PackageRecord[]> {
  const r = await q.query<PackageRow>(
    `SELECT ${SELECT_PACKAGE} FROM packages p WHERE p.condo_id = $1 AND p.received_at >= now() - make_interval(days => $2::int)
      ORDER BY p.received_at, p.id LIMIT ${MAX_EXPORT_ROWS + 1}`,
    [condoId, days],
  );
  if (r.rows.length > MAX_EXPORT_ROWS) {
    throw new HttpError(422, 'periodo_grande', { message: 'Período com registros demais. Escolha um período menor.' });
  }
  return r.rows.map((x) => ({
    id: x.id,
    code: x.code,
    carrier: x.carrier,
    block: x.block,
    unit: x.unit,
    recipientName: x.recipient_name,
    status: x.status,
    receivedAt: new Date(x.received_at).toISOString(),
    receivedBy: x.received_by_name ?? '',
    ...(x.status !== 'aguardando' && x.delivered_at ? { deliveredAt: new Date(x.delivered_at).toISOString() } : {}),
    ...(x.closed_by_name ? { deliveredBy: x.closed_by_name } : {}),
    ...(x.picked_up_by ? { pickedUpBy: x.picked_up_by } : {}),
    ...(x.closed_reason ? { closedReason: x.closed_reason } : {}),
    events: [],
  }));
}

export async function auditExport(q: Queryable, condoId: string, actor: Actor, meta: { days: number; rows: number }): Promise<void> {
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actor.userId, action: 'planilha-exportada', meta });
}

// ---------- relatório mensal ----------

/** Relatório do mês (só contagens), calculado pelo domínio sobre o mínimo necessário: o que chegou até o fim do mês e ainda estava na portaria ou foi baixado a partir do dia 1º. */
export async function monthReport(q: Queryable, condoId: string, ano: number, mes: number): Promise<MonthlyReport> {
  const start = new Date(Date.UTC(ano, mes - 1, 1) - UTC_OFFSET_MINUTES * 60_000);
  const end = new Date(Date.UTC(ano, mes, 1) - UTC_OFFSET_MINUTES * 60_000);
  const r = await q.query<{ received_at: Date; status: PackageRecord['status']; block: string; delivered_at: Date | null; closed_at: Date | null }>(
    `SELECT * FROM (
       SELECT p.received_at, p.status, p.block, p.delivered_at,
              (SELECT max(e.at) FROM package_events e WHERE e.condo_id = p.condo_id AND e.package_id = p.id AND e.action = p.status) AS closed_at
         FROM packages p WHERE p.condo_id = $1 AND p.received_at < $3) x
      WHERE x.status = 'aguardando' OR coalesce(x.closed_at, x.delivered_at, x.received_at) >= $2
      LIMIT ${MAX_REPORT_ROWS}`,
    [condoId, start.toISOString(), end.toISOString()],
  );
  const records: PackageRecord[] = r.rows.map((x, i) => {
    const closed = x.closed_at ?? x.delivered_at;
    return {
      id: String(i),
      code: '',
      carrier: 'outra',
      block: x.block,
      unit: '',
      recipientName: '',
      status: x.status,
      receivedAt: new Date(x.received_at).toISOString(),
      receivedBy: '',
      ...(x.delivered_at ? { deliveredAt: new Date(x.delivered_at).toISOString() } : {}),
      events: x.status !== 'aguardando' && closed ? [{ at: new Date(closed).toISOString(), by: '', action: x.status as 'entregue' | 'devolvido' | 'cancelado' }] : [],
    };
  });
  return monthlyReport(records, ano, mes, Date.now(), UTC_OFFSET_MINUTES);
}
