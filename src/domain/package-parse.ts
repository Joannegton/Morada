import { UserError } from '../errors';
import { SIGNATURE_LOST_DETAIL, type Carrier, type EventAction, type PackageEvent, type PackageRecord, type PackageStatus } from './types';

const CARRIERS: readonly string[] = ['mercado_livre', 'correios', 'outra'];
const STATUSES: readonly string[] = ['aguardando', 'entregue', 'devolvido', 'cancelado'];
const ACTIONS: readonly string[] = ['recebido', 'apto_alterado', 'entregue', 'devolvido', 'cancelado', 'reparo'];

const bad = (field: string): UserError => new UserError(`Encomenda inválida: ${field}.`);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isOneOf = <T extends string>(v: unknown, list: readonly string[]): v is T =>
  typeof v === 'string' && list.includes(v);

function reqString(o: Record<string, unknown>, field: string): string {
  const v = o[field];
  if (typeof v !== 'string') throw bad(field);
  return v;
}

function reqNonEmpty(o: Record<string, unknown>, field: string): string {
  const v = reqString(o, field);
  if (v.length === 0) throw bad(field);
  return v;
}

function reqDate(o: Record<string, unknown>, field: string): string {
  const v = reqNonEmpty(o, field);
  if (Number.isNaN(Date.parse(v))) throw bad(field);
  return v;
}

function optString(o: Record<string, unknown>, field: string): string | undefined {
  const v = o[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw bad(field);
  return v;
}

function optDate(o: Record<string, unknown>, field: string): string | undefined {
  const v = optString(o, field);
  if (v !== undefined && Number.isNaN(Date.parse(v))) throw bad(field);
  return v;
}

function parseEvent(raw: unknown): PackageEvent {
  if (!isRecord(raw)) throw bad('events');
  const action = raw.action;
  if (!isOneOf<EventAction>(action, ACTIONS)) throw bad('events.action');
  const event: PackageEvent = { at: reqDate(raw, 'at'), by: reqString(raw, 'by'), action };
  const detail = optString(raw, 'detail');
  if (detail !== undefined) event.detail = detail;
  return event;
}

/**
 * Valida uma encomenda vinda de fora (backup). Confere tipos de todos os campos de PackageRecord;
 * campos desconhecidos são descartados. Lança UserError se algo estiver fora do formato.
 */
export function parsePackage(raw: unknown): PackageRecord {
  if (!isRecord(raw)) throw bad('formato');
  const carrier = raw.carrier;
  if (!isOneOf<Carrier>(carrier, CARRIERS)) throw bad('carrier');
  const status = raw.status;
  if (!isOneOf<PackageStatus>(status, STATUSES)) throw bad('status');
  if (!Array.isArray(raw.events)) throw bad('events');

  const p: PackageRecord = {
    id: reqNonEmpty(raw, 'id'),
    code: reqNonEmpty(raw, 'code'),
    carrier,
    block: reqString(raw, 'block'),
    unit: reqNonEmpty(raw, 'unit'),
    recipientName: reqString(raw, 'recipientName'),
    status,
    receivedAt: reqDate(raw, 'receivedAt'),
    receivedBy: reqString(raw, 'receivedBy'),
    events: raw.events.map(parseEvent),
  };

  const deliveredAt = optDate(raw, 'deliveredAt');
  const deliveredBy = optString(raw, 'deliveredBy');
  const pickedUpBy = optString(raw, 'pickedUpBy');
  const signatureId = optString(raw, 'signatureId');
  const closedReason = optString(raw, 'closedReason');
  if (deliveredAt !== undefined) p.deliveredAt = deliveredAt;
  if (deliveredBy !== undefined) p.deliveredBy = deliveredBy;
  if (pickedUpBy !== undefined) p.pickedUpBy = pickedUpBy;
  if (signatureId !== undefined) p.signatureId = signatureId;
  if (closedReason !== undefined) p.closedReason = closedReason;
  if (raw.extraSignatureIds !== undefined) {
    const extra = raw.extraSignatureIds;
    if (!Array.isArray(extra) || extra.length > 20 || extra.some((e) => typeof e !== 'string' || e.length === 0)) {
      throw bad('extraSignatureIds');
    }
    p.extraSignatureIds = [...new Set(extra as string[])].sort();
  }
  if (raw.signatureHashes !== undefined) {
    const h = raw.signatureHashes;
    if (!isRecord(h) || Object.keys(h).length > 21) throw bad('signatureHashes');
    const out: Record<string, string> = {};
    for (const k of Object.keys(h).sort()) {
      const v = h[k];
      if (k.length === 0 || k.length > 64 || typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw bad('signatureHashes');
      out[k] = v;
    }
    p.signatureHashes = out;
  }

  if (status === 'aguardando') {
    if (deliveredAt !== undefined || signatureId !== undefined || pickedUpBy !== undefined) throw bad('status');
  } else if (deliveredAt === undefined) {
    throw bad('deliveredAt');
  }
  if (status === 'entregue' && pickedUpBy === undefined) throw bad('pickedUpBy');
  // Entrega sem assinatura só é aceita quando o Reparar registrou que ela foi perdida.
  if (status === 'entregue' && signatureId === undefined && !p.events.some((e) => e.action === 'reparo' && e.detail === SIGNATURE_LOST_DETAIL)) {
    throw bad('signatureId');
  }
  return p;
}
