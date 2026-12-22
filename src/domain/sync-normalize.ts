import { canonicalJson } from './canonical';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit } from './packages';
import { validateSyncPackage } from './sync-envelope';
import { MIN_SYNC_RETENTION_DAYS, type PackageEvent, type PackageRecord, type Settings } from './types';

/**
 * Registros locais de antes da sincronização podem estar fora do formato estrito que o envelope exige.
 * Na ativação cada um é normalizado (mesmo conteúdo, texto limpo, datas ISO canônicas) e revalidado.
 * O que ainda assim não valer fica de fora da sincronização e é contado, nunca apagado.
 */

const iso = (v: string): string | null => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/**
 * @param hashes SHA-256 (hex) dos PNGs que este aparelho tem, por id de assinatura.
 * @returns a encomenda pronta para sincronizar, ou null se não há como (continua só no aparelho).
 */
export function normalizePackageForSync(p: PackageRecord, hashes: Readonly<Record<string, string>>): PackageRecord | null {
  const events: PackageEvent[] = [];
  for (const e of p.events) {
    const at = iso(e.at);
    if (at === null) return null;
    const detail = e.detail === undefined ? undefined : cleanText(e.detail, 300);
    events.push({ at, by: cleanText(e.by, LIMITS.operator), action: e.action, ...(detail !== undefined && detail !== '' && { detail }) });
  }
  const receivedAt = iso(p.receivedAt);
  const deliveredAt = p.deliveredAt === undefined ? undefined : iso(p.deliveredAt);
  if (receivedAt === null || deliveredAt === null) return null;

  const out: PackageRecord = {
    id: p.id,
    code: p.code,
    carrier: p.carrier,
    block: normalizeBlock(p.block),
    unit: normalizeUnit(p.unit),
    recipientName: cleanText(p.recipientName, LIMITS.name),
    status: p.status,
    receivedAt,
    receivedBy: cleanText(p.receivedBy, LIMITS.operator),
    events,
  };
  if (deliveredAt !== undefined) out.deliveredAt = deliveredAt;
  if (p.deliveredBy !== undefined) out.deliveredBy = cleanText(p.deliveredBy, LIMITS.operator);
  if (p.pickedUpBy !== undefined) out.pickedUpBy = cleanText(p.pickedUpBy, LIMITS.name);
  if (p.closedReason !== undefined) out.closedReason = cleanText(p.closedReason, LIMITS.reason);
  if (p.signatureId !== undefined) out.signatureId = p.signatureId;
  const extra = [...new Set(p.extraSignatureIds ?? [])].sort();
  if (extra.length > 0) out.extraSignatureIds = extra;

  const ids = [...(out.signatureId ? [out.signatureId] : []), ...extra];
  if (ids.length > 0) {
    const h: Record<string, string> = {};
    for (const id of ids) {
      const known = p.signatureHashes?.[id] ?? hashes[id];
      if (known === undefined) return null; // sem o PNG nem o hash: não dá para provar a assinatura aos outros
      h[id] = known;
    }
    out.signatureHashes = h;
  }
  return validateSyncPackage(out);
}

/** Ajustes do condomínio em forma aceita pelo envelope: piso de 30 dias, lista ordenada e omitida se vazia. */
export function normalizeCondoFields(s: Pick<Settings, 'retentionDays' | 'autoLockMinutes' | 'unitList'>): Pick<Settings, 'retentionDays' | 'autoLockMinutes' | 'unitList'> {
  const unitList = s.unitList && s.unitList.length > 0 ? [...new Set(s.unitList)].sort() : undefined;
  return {
    retentionDays: Math.max(MIN_SYNC_RETENTION_DAYS, s.retentionDays),
    autoLockMinutes: Math.min(60, Math.max(1, s.autoLockMinutes)),
    ...(unitList !== undefined && { unitList }),
  };
}

/** Os campos do condomínio mudaram entre duas versões dos ajustes? */
export const condoFieldsChanged = (a: Partial<Settings>, b: Partial<Settings>): boolean =>
  canonicalJson([a.retentionDays, a.autoLockMinutes, a.unitList ?? null]) !== canonicalJson([b.retentionDays, b.autoLockMinutes, b.unitList ?? null]);
