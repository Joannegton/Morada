import { cleanText, LIMITS, normalizeBlock, normalizeUnit } from '../../shared/domain/packages.ts';
import { toCsv } from '../../shared/domain/csv.ts';
import { normalizeUnitKeys, parseUnitList } from '../../shared/domain/unit-list.ts';
import { UserError } from '../../shared/errors.ts';
import { readJson, send, type Ctx, type RouteDef } from './app.ts';
import { API } from './auth-routes.ts';
import type { SessionRow } from './db-central.ts';
import {
  auditExport,
  AUTO_LOCK_MAX,
  AUTO_LOCK_MIN,
  buildNotice,
  deleteContact,
  exportRows,
  listContacts,
  listUnits,
  MAX_EXPORT_DAYS,
  monthReport,
  readSettings,
  replaceUnits,
  RETENTION_MAX,
  RETENTION_MIN,
  saveContact,
  TIME_ZONE,
  updateSettings,
  validEntries,
} from './db-condo.ts';
import { correctPickup, type Actor } from './db-packages.ts';
import { HttpError, tooMany } from './http-error.ts';
import { isUuid } from './util.ts';

const bad = (): HttpError => new HttpError(400, 'bad_request');
const actorOf = (s: SessionRow): Actor => ({ userId: s.user_id, name: s.name, role: s.role });
const queryOf = (c: Ctx): URLSearchParams => new URL(c.req.url ?? '', 'http://x').searchParams;

/** Limites do botão "Avisar" (não serve para varrer os telefones do prédio): por pessoa por minuto e por hora, e por condomínio por hora. */
export interface CondoLimits {
  noticesPerMinute?: number;
  noticesPerHour?: number;
  noticesPerCondoHour?: number;
}
/** Planilhas por pessoa por hora. */
const EXPORTS_PER_HOUR = 10;

function intIn(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw bad();
  return v;
}

function unitFrom(block: unknown, unit: unknown): { block: string; unit: string } {
  if (typeof unit !== 'string' || unit.length > 40 || (block !== undefined && block !== null && (typeof block !== 'string' || block.length > 40))) throw bad();
  const u = normalizeUnit(unit);
  if (!u) throw new HttpError(422, 'informe_apto', { message: 'Informe o apartamento.' });
  return { block: normalizeBlock(typeof block === 'string' ? block : ''), unit: u };
}

export function condoRoutes({ noticesPerMinute = 30, noticesPerHour = 60, noticesPerCondoHour = 300 }: CondoLimits = {}): RouteDef[] {
  async function getSettings(c: Ctx): Promise<void> {
    const s = c.session!;
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => readSettings(q, s.condo_id)));
  }

  async function putSettings(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    const next = { retentionDays: intIn(body.retentionDays, RETENTION_MIN, RETENTION_MAX), autoLockMinutes: intIn(body.autoLockMinutes, AUTO_LOCK_MIN, AUTO_LOCK_MAX) };
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => updateSettings(q, s.condo_id, actorOf(s), next)));
  }

  async function getUnits(c: Ctx): Promise<void> {
    const s = c.session!;
    send(c.res, 200, { units: await c.central.withCondo(s.condo_id, (q) => listUnits(q, s.condo_id)) });
  }

  async function putUnits(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    let keys: string[] | null;
    let ignoredCount = 0;
    try {
      if (typeof body.text === 'string' && body.keys === undefined) {
        const parsed = parseUnitList(body.text);
        keys = parsed.keys;
        ignoredCount = parsed.ignoredCount;
      } else if (Array.isArray(body.keys) && body.text === undefined) {
        keys = normalizeUnitKeys(body.keys);
      } else {
        throw bad();
      }
    } catch (e) {
      if (e instanceof UserError) throw new HttpError(422, 'lista_invalida', { message: e.message });
      throw e;
    }
    if (keys === null) throw new HttpError(422, 'lista_invalida', { message: 'Lista de apartamentos inválida.' });
    const r = await c.central.withCondo(s.condo_id, (q) => replaceUnits(q, s.condo_id, actorOf(s), keys));
    send(c.res, 200, { ...r, ignoredCount });
  }

  async function getContacts(c: Ctx): Promise<void> {
    const s = c.session!;
    send(c.res, 200, { contacts: await c.central.withCondo(s.condo_id, (q) => listContacts(q, s.condo_id)) });
  }

  async function putContact(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    const { block, unit } = unitFrom(body.block, body.unit);
    const entries = validEntries(body.entries);
    const contact = await c.central.withCondo(s.condo_id, (q) => saveContact(q, s.condo_id, actorOf(s), block, unit, entries));
    send(c.res, 200, { contact });
  }

  async function removeContact(c: Ctx): Promise<void> {
    const s = c.session!;
    const p = queryOf(c);
    const { block, unit } = unitFrom(p.get('block') ?? '', p.get('unit') ?? '');
    await c.central.withCondo(s.condo_id, (q) => deleteContact(q, s.condo_id, actorOf(s), block, unit));
    send(c.res, 204, null);
  }

  async function notice(c: Ctx): Promise<void> {
    const s = c.session!;
    const p = queryOf(c);
    const kind = p.get('kind') ?? 'arrival';
    if (kind !== 'arrival' && kind !== 'pickup') throw bad();
    const { block, unit } = unitFrom(p.get('block') ?? '', p.get('unit') ?? '');
    // O teto do condomínio só é gasto por quem passou o da própria pessoa: um porteiro barrado não esgota o Avisar dos outros.
    const own = Math.max(c.limiter.hit(`aviso:${s.user_id}`, noticesPerMinute, 60_000), c.limiter.hit(`aviso-h:${s.user_id}`, noticesPerHour, 60 * 60_000));
    if (own > 0) throw tooMany('muitas_tentativas', own);
    const shared = c.limiter.hit(`aviso-h:condo:${s.condo_id}`, noticesPerCondoHour, 60 * 60_000);
    if (shared > 0) throw tooMany('muitas_tentativas', shared);
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => buildNotice(q, s.condo_id, actorOf(s), block, unit, kind)));
  }

  async function exportCsv(c: Ctx): Promise<void> {
    const s = c.session!;
    const raw = queryOf(c).get('days');
    if (raw === null || !/^\d{1,4}$/.test(raw)) throw bad();
    const days = Number(raw);
    if (days < 1 || days > MAX_EXPORT_DAYS) throw bad();
    const wait = c.limiter.hit(`planilha:${s.user_id}`, EXPORTS_PER_HOUR, 60 * 60_000);
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
    const csv = await c.central.withCondo(s.condo_id, async (q) => {
      const rows = await exportRows(q, s.condo_id, days);
      await auditExport(q, s.condo_id, actorOf(s), { days, rows: rows.length });
      return toCsv(rows, TIME_ZONE);
    });
    const body = Buffer.from(csv, 'utf8');
    c.res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="encomendas.csv"',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
    });
    c.res.end(body);
  }

  async function monthly(c: Ctx): Promise<void> {
    const s = c.session!;
    const p = queryOf(c);
    const ano = Number(p.get('year'));
    const mes = Number(p.get('month'));
    const now = new Date();
    if (!Number.isInteger(ano) || !Number.isInteger(mes) || mes < 1 || mes > 12 || ano < 2020 || ano > now.getUTCFullYear() + 1) throw bad();
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => monthReport(q, s.condo_id, ano, mes)));
  }

  async function fixPickup(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = c.params.id;
    if (!id || !isUuid(id)) throw new HttpError(404, 'nao_encontrada');
    const raw = (await readJson(c)).pickedUpBy;
    if (typeof raw !== 'string' || raw.length > 400) throw bad();
    const pickedUpBy = cleanText(raw, LIMITS.operator);
    if (!pickedUpBy) throw new HttpError(422, 'informe_quem_retirou', { message: 'Informe quem retirou.' });
    const pkg = await c.central.withCondo(s.condo_id, (q) => correctPickup(q, s.condo_id, actorOf(s), id, pickedUpBy));
    send(c.res, 200, { package: pkg });
  }

  const C = `${API}/condo`;
  return [
    { method: 'GET', path: `${C}/settings`, action: 'ajustes', handler: getSettings },
    { method: 'PUT', path: `${C}/settings`, action: 'ajustes', acceptsBody: true, handler: putSettings },
    { method: 'GET', path: `${API}/units`, action: 'receber', handler: getUnits },
    { method: 'PUT', path: `${API}/units`, action: 'lista-aptos', acceptsBody: true, handler: putUnits },
    { method: 'GET', path: `${API}/contacts`, action: 'telefones', handler: getContacts },
    { method: 'PUT', path: `${API}/contacts`, action: 'telefones', acceptsBody: true, handler: putContact },
    { method: 'DELETE', path: `${API}/contacts`, action: 'telefones', handler: removeContact },
    { method: 'POST', path: `${API}/contacts/notice`, action: 'avisar', handler: notice },
    { method: 'GET', path: `${API}/export/packages`, action: 'exportar-csv', handler: exportCsv },
    { method: 'GET', path: `${API}/reports/monthly`, action: 'relatorios', handler: monthly },
    { method: 'POST', path: `${API}/packages/:id/picked-up-by`, action: 'corrigir-retirada', acceptsBody: true, handler: fixPickup },
  ];
}
