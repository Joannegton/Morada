import type http from 'node:http';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit } from '../../shared/domain/packages.ts';
import { normalizeManualCode } from '../../shared/domain/label.ts';
import { cleanPendingQuery } from '../../shared/domain/pending-view.ts';
import type { Carrier, PackageStatus } from '../../shared/domain/types.ts';
import { readJson, send, type Ctx, type RouteDef } from './app.ts';
import { API } from './auth-routes.ts';
import type { SessionRow } from './db-central.ts';
import {
  changeUnit,
  closeMany,
  closePackage,
  deliver,
  history,
  listPending,
  MAX_BATCH,
  MAX_DELIVERY,
  REASON_MAX,
  packageDetail,
  pendingVersion,
  receivePackage,
  signatureOf,
  summary,
  undoReceive,
  type Actor,
  type Search,
} from './db-packages.ts';
import { HttpError, tooMany } from './http-error.ts';
import { decodeBase64, inspectPng, PNG_MAX_BYTES } from './png.ts';
import { isUuid, sha256 } from './util.ts';

const CARRIERS: readonly Carrier[] = ['mercado_livre', 'correios', 'outra'];
const STATUSES: readonly PackageStatus[] = ['aguardando', 'entregue', 'devolvido', 'cancelado'];
/** Corpo da retirada: o PNG (até 128 KiB) em base64 (~171 KiB) e o JSON em volta. */
const MAX_DELIVERY_BODY = 256 * 1024;
/** Retiradas por pessoa por minuto (cada uma grava até 128 KiB). */
const DELIVERIES_PER_MINUTE = 30;
/** Até quantos dias para trás o resumo aceita `since`. */
const MAX_SUMMARY_DAYS = 400;
const MAX_SEARCH = 64;
const MAX_FIELD_INPUT = 100;
const HISTORY_CURSOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const bad = (): HttpError => new HttpError(400, 'bad_request');
const actorOf = (s: SessionRow): Actor => ({ userId: s.user_id, name: s.name, role: s.role });

function str(v: unknown, max = MAX_FIELD_INPUT): string {
  if (typeof v !== 'string' || v.length > max) throw bad();
  return v;
}
function optStr(v: unknown, max = MAX_FIELD_INPUT): string {
  return v === undefined || v === null ? '' : str(v, max);
}
function opId(v: unknown): string {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  if (!isUuid(s)) throw bad();
  return s;
}
function pathId(c: Ctx): string {
  const id = c.params.id;
  if (!id || !isUuid(id)) throw new HttpError(404, 'nao_encontrada');
  return id;
}
function idList(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw bad();
  const ids = v.map((x) => (typeof x === 'string' ? x.toLowerCase() : ''));
  if (ids.some((x) => !isUuid(x)) || new Set(ids).size !== ids.length) throw bad();
  return ids.sort();
}
function reasonOf(v: unknown): string {
  const reason = cleanText(str(v, 400), REASON_MAX);
  if (!reason) throw new HttpError(422, 'informe_o_motivo', { message: 'Informe o motivo.' });
  return reason;
}
function unitOf(blockRaw: unknown, unitRaw: unknown): { block: string; unit: string } {
  const unit = normalizeUnit(str(unitRaw, 40));
  if (!unit) throw new HttpError(422, 'informe_apto', { message: 'Informe o apartamento.' });
  return { block: normalizeBlock(optStr(blockRaw, 40)), unit };
}
const queryOf = (c: Ctx): URLSearchParams => new URL(c.req.url ?? '', 'http://x').searchParams;

function searchOf(raw: string | null): Search | null {
  if (raw === null) return null;
  const text = cleanText(raw, MAX_SEARCH + 1);
  if (text.length > MAX_SEARCH) throw bad();
  if (!text) return null;
  const compact = cleanPendingQuery(text);
  return { text, unit: normalizeUnit(compact), blockUnit: compact };
}

function dateOf(raw: string | null): Date | null {
  if (raw === null || raw === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(raw)) throw bad();
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw bad();
  return d;
}

function etagOf(parts: string[]): string {
  return `"${sha256(parts.join('|')).subarray(0, 12).toString('hex')}"`;
}
function matchesEtag(req: http.IncomingMessage, etag: string): boolean {
  const h = req.headers['if-none-match'];
  if (typeof h !== 'string') return false;
  // `*` não vale em lista: significa "existe algum" e devolveria 304 para qualquer estado.
  return h.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/** Cabeçalhos da assinatura (S12): sem sniffing, sem cache, sem scripts, só na mesma origem. */
const SIGNATURE_HEADERS = {
  'Content-Type': 'image/png',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
  'Content-Disposition': 'inline',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
} as const;

export function packageRoutes(): RouteDef[] {
  async function receive(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    const clientOpId = opId(body.clientOpId);
    const carrier = body.carrier;
    if (typeof carrier !== 'string' || !CARRIERS.includes(carrier as Carrier)) throw bad();
    const parsed = normalizeManualCode(str(body.code, 128));
    if (!parsed) throw new HttpError(422, 'etiqueta_invalida', { message: 'Etiqueta inválida.' });
    const { block, unit } = unitOf(body.block, body.unit);
    const recipientName = cleanText(optStr(body.recipientName, 400), LIMITS.name);
    const input = { clientOpId, code: parsed.code, carrier: carrier as Carrier, block, unit, recipientName };
    const opHash = sha256(JSON.stringify([input.code, input.carrier, block, unit, recipientName]));
    const r = await c.central.withCondo(s.condo_id, (q) => receivePackage(q, s.condo_id, actorOf(s), input, opHash));
    send(c.res, r.created ? 201 : 200, { package: r.pkg });
  }

  async function pending(c: Ctx): Promise<void> {
    const s = c.session!;
    const search = searchOf(queryOf(c).get('q'));
    const result = await c.central.withCondo(s.condo_id, async (q) => {
      const version = await pendingVersion(q, s.condo_id);
      const etag = etagOf([s.condo_id, version, search?.text ?? '']);
      if (matchesEtag(c.req, etag)) return { etag, items: null };
      return { etag, items: await listPending(q, s.condo_id, actorOf(s), search) };
    });
    const headers = { ETag: result.etag };
    if (result.items === null) return send(c.res, 304, null, { headers });
    send(c.res, 200, { items: result.items }, { headers });
  }

  async function historyList(c: Ctx): Promise<void> {
    const s = c.session!;
    const p = queryOf(c);
    const status = p.get('status');
    if (status !== null && !STATUSES.includes(status as PackageStatus)) throw bad();
    const block = p.get('block');
    const cursor = p.get('cursor');
    let cur: { at: string; id: string } | null = null;
    if (cursor) {
      const [at = '', id = ''] = cursor.split('_');
      if (!HISTORY_CURSOR_RE.test(at) || !isUuid(id)) throw bad();
      cur = { at, id };
    }
    const filter = {
      from: dateOf(p.get('from')),
      to: dateOf(p.get('to')),
      status: status as PackageStatus | null,
      block: block === null ? null : normalizeBlock(block),
      search: searchOf(p.get('q')),
      cursor: cur,
    };
    const r = await c.central.withCondo(s.condo_id, (q) => history(q, s.condo_id, actorOf(s), filter));
    send(c.res, 200, { items: r.items, nextCursor: r.next ? `${r.next.at}_${r.next.id}` : null });
  }

  async function detail(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    const r = await c.central.withCondo(s.condo_id, (q) => packageDetail(q, s.condo_id, id, actorOf(s)));
    send(c.res, 200, { package: r.pkg, events: r.events });
  }

  async function signature(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    const sig = await c.central.withCondo(s.condo_id, (q) => signatureOf(q, s.condo_id, id));
    if (!sig) throw new HttpError(404, 'nao_encontrada');
    // S12: o porteiro só vê as retiradas que ele mesmo registrou; a administração vê todas.
    const admin = s.role === 'sindico' || s.role === 'subsindico';
    if (!admin && sig.deliveredBy !== s.user_id) throw new HttpError(403, 'sem_permissao');
    c.res.writeHead(200, { ...SIGNATURE_HEADERS, 'Content-Length': String(sig.png.length) });
    c.res.end(Buffer.from(sig.png));
  }

  async function deliverRoute(c: Ctx): Promise<void> {
    const s = c.session!;
    const wait = c.limiter.hit(`entrega:${s.user_id}`, DELIVERIES_PER_MINUTE, 60_000);
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
    const body = await readJson(c, MAX_DELIVERY_BODY);
    const clientOpId = opId(body.clientOpId);
    const ids = idList(body.ids, MAX_DELIVERY);
    const pickedUpBy = cleanText(str(body.pickedUpBy, 400), LIMITS.operator);
    if (!pickedUpBy) throw new HttpError(422, 'informe_quem_retirou', { message: 'Informe quem retirou.' });
    const png = decodeBase64(str(body.signaturePng, MAX_DELIVERY_BODY), PNG_MAX_BYTES);
    const check = png ? inspectPng(png) : null;
    if (!png || !check?.ok) throw new HttpError(422, 'assinatura_invalida', { message: 'Assinatura inválida.' });
    const pngHash = sha256(png);
    const opHash = sha256(JSON.stringify([ids, pickedUpBy, pngHash.toString('hex')]));
    const r = await c.central.withCondo(s.condo_id, (q) => deliver(q, s.condo_id, actorOf(s), { clientOpId, ids, pickedUpBy, png }, opHash, pngHash));
    send(c.res, r.created ? 201 : 200, { packages: r.packages });
  }

  async function undo(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    const pkg = await c.central.withCondo(s.condo_id, (q) => undoReceive(q, s.condo_id, actorOf(s), id));
    send(c.res, 200, { package: pkg });
  }

  async function unit(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    const body = await readJson(c);
    const u = unitOf(body.block, body.unit);
    const pkg = await c.central.withCondo(s.condo_id, (q) => changeUnit(q, s.condo_id, actorOf(s), id, u.block, u.unit));
    send(c.res, 200, { package: pkg });
  }

  const closer = (status: 'devolvido' | 'cancelado') => async (c: Ctx): Promise<void> => {
    const s = c.session!;
    const id = pathId(c);
    const reason = reasonOf((await readJson(c)).reason);
    const pkg = await c.central.withCondo(s.condo_id, (q) => closePackage(q, s.condo_id, actorOf(s), id, status, reason));
    send(c.res, 200, { package: pkg });
  };

  async function returnMany(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    const ids = idList(body.ids, MAX_BATCH);
    const reason = reasonOf(body.reason);
    const items = await c.central.withCondo(s.condo_id, (q) => closeMany(q, s.condo_id, actorOf(s), ids, reason));
    send(c.res, 200, { items });
  }

  async function summaryRoute(c: Ctx): Promise<void> {
    const s = c.session!;
    const since = dateOf(queryOf(c).get('since')) ?? new Date(Date.now() - 86_400_000);
    if (since.getTime() < Date.now() - MAX_SUMMARY_DAYS * 86_400_000) throw bad();
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => summary(q, s.condo_id, since)));
  }

  const P = `${API}/packages`;
  return [
    { method: 'POST', path: P, action: 'receber', acceptsBody: true, handler: receive },
    { method: 'GET', path: `${P}/pending`, action: 'retirar', handler: pending },
    { method: 'GET', path: `${P}/history`, action: 'historico', handler: historyList },
    { method: 'POST', path: `${P}/close-many`, action: 'devolver-lote', acceptsBody: true, handler: returnMany },
    { method: 'GET', path: `${P}/:id`, action: 'historico', handler: detail },
    { method: 'GET', path: `${P}/:id/signature`, action: 'historico', handler: signature },
    { method: 'POST', path: `${P}/:id/undo`, action: 'desfazer', handler: undo },
    { method: 'POST', path: `${P}/:id/unit`, action: 'corrigir-apto', acceptsBody: true, handler: unit },
    { method: 'POST', path: `${P}/:id/return`, action: 'devolver', acceptsBody: true, handler: closer('devolvido') },
    { method: 'POST', path: `${P}/:id/cancel`, action: 'cancelar', acceptsBody: true, handler: closer('cancelado') },
    { method: 'POST', path: `${API}/deliveries`, action: 'retirar', acceptsBody: true, handler: deliverRoute },
    { method: 'GET', path: `${API}/summary`, action: 'resumo-turno', handler: summaryRoute },
  ];
}
