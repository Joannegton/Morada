import type { AuditEvent, PackageRecord } from './types';
import { MIN_SYNC_RETENTION_DAYS } from './types';
import { isExpired } from './packages';

const DAY_MS = 86_400_000;
export const AUDIT_RETENTION_DAYS = 365;
export const GRACE_DAYS = 7;
/** Tolerância de relógio para datas remotas. */
export const MAX_FUTURE_MS = 10 * 60_000;

export type SyncKind = 'pkg' | 'sig' | 'contact' | 'condo-settings' | 'audit';

/** Chave local de um item sincronizado (o rid HMAC é assunto da camada de cripto). */
export const syncKey = (kind: SyncKind, id: string): string => `${kind}:${id}`;

const timeOf = (iso: string | undefined): number => (iso === undefined ? NaN : Date.parse(iso));

/**
 * Instante que conta para expirar: o MAIOR entre a data gravada e quando ESTE aparelho viu o registro.
 * Data remota nunca decide sozinha (datas retroativas não apagam nada). Sem `seenAt` local: NaN = não apaga.
 */
const effectiveTime = (recorded: string | undefined, seenAt: string | undefined): number => {
  const a = timeOf(recorded);
  const b = timeOf(seenAt);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(a, b) : NaN;
};

/** Auditoria expira com MAIS de 365 dias (exatamente 365 ainda fica), contados de max(at, seenAt). */
export function isAuditExpired(at: string, seenAt: string | undefined, now: Date): boolean {
  const t = effectiveTime(at, seenAt);
  return Number.isFinite(t) && now.getTime() - t > AUDIT_RETENTION_DAYS * DAY_MS;
}

// ---------- retenção e carências ----------

/** Valor que este aparelho viu mudar para o lado arriscado, e quando. */
export interface GraceSeen {
  at: string;
  value: number;
}

export interface GraceResult {
  value: number;
  /** Persistir (undefined = limpar). */
  seen: GraceSeen | undefined;
  /** Há mudança remota aguardando a carência (avisar). */
  inGrace: boolean;
}

/**
 * Mudança arriscada (`risky(remote, local)`) só vale 7 dias depois de vista aqui. Se o remoto ficar ainda mais
 * arriscado que o valor visto (`worse`), a carência recomeça. Mudança segura vale na hora.
 */
function guarded(
  local: number,
  remote: number,
  seen: GraceSeen | undefined,
  now: Date,
  risky: (r: number, l: number) => boolean,
  worse: (r: number, s: number) => boolean,
): GraceResult {
  if (!risky(remote, local)) return { value: remote, seen: undefined, inGrace: false };
  const seenAt = seen === undefined ? NaN : Date.parse(seen.at);
  if (seen === undefined || !Number.isFinite(seenAt) || seenAt > now.getTime() || worse(remote, seen.value)) {
    return { value: local, seen: { at: now.toISOString(), value: remote }, inGrace: true };
  }
  if (now.getTime() - seenAt >= GRACE_DAYS * DAY_MS) return { value: remote, seen: undefined, inGrace: false };
  return { value: local, seen: { at: new Date(seenAt).toISOString(), value: seen.value }, inGrace: true };
}

/** Retenção efetiva: piso de 30 dias; aumento vale na hora; redução só após 7 dias vista neste aparelho. */
export function effectiveRetention(
  local: number,
  remote: number,
  reductionSeen: GraceSeen | undefined,
  now: Date,
): { days: number; reductionSeen: GraceSeen | undefined; inGrace: boolean } {
  const cur = Math.max(MIN_SYNC_RETENTION_DAYS, local);
  const rem = Math.max(MIN_SYNC_RETENTION_DAYS, remote);
  const r = guarded(cur, rem, reductionSeen, now, (x, l) => x < l, (x, s) => x < s);
  return { days: r.value, reductionSeen: r.seen, inGrace: r.inGrace };
}

/** Bloqueio automático: aumentar o tempo enfraquece a segurança e tem a mesma carência de 7 dias. */
export function effectiveAutoLock(
  local: number,
  remote: number,
  increaseSeen: GraceSeen | undefined,
  now: Date,
): { minutes: number; increaseSeen: GraceSeen | undefined; inGrace: boolean } {
  const r = guarded(local, remote, increaseSeen, now, (x, l) => x > l, (x, s) => x > s);
  return { minutes: r.value, increaseSeen: r.seen, inGrace: r.inGrace };
}

// ---------- datas no futuro ----------

/** Versão remota com data mais de 10 min à frente do relógio local é recusada. */
export function rejectsFuture(
  item:
    | { kind: 'pkg'; body: PackageRecord }
    | { kind: 'contact' | 'condo-settings'; body: { updatedAt: string } }
    | { kind: 'audit'; body: AuditEvent }
    | { kind: 'sig' },
  now: Date,
): boolean {
  const limit = now.getTime() + MAX_FUTURE_MS;
  const future = (d: string | undefined): boolean => d !== undefined && Date.parse(d) > limit;
  switch (item.kind) {
    case 'pkg':
      return (
        future(item.body.receivedAt) || future(item.body.deliveredAt) || item.body.events.some((e) => future(e.at))
      );
    case 'contact':
    case 'condo-settings':
      return future(item.body.updatedAt);
    case 'audit':
      return future(item.body.at);
    default:
      return false;
  }
}

// ---------- apagar: regra única de tombstone e reconcile ----------

/**
 * Itens locais. `seenAt` é quando ESTE aparelho viu o registro (pkg: a baixa) pela primeira vez; o
 * armazenamento é do ID-036. Ausente = desconhecido = nunca apaga.
 *
 * Contrato de `closedSeenAt`: é REINICIADO (= agora) sempre que os campos de baixa da encomenda mudam num
 * merge (veja `closureChanged`), para que uma baixa retroativa trocada pelo remoto não herde a idade antiga.
 * Assinatura: `seenAt` é quando este aparelho viu a própria assinatura; qualquer apagamento de assinatura
 * exige também que ela tenha sido vista há mais que a retenção efetiva.
 */
export type LocalItem =
  | { kind: 'pkg'; record: PackageRecord; closedSeenAt?: string }
  | { kind: 'sig'; id: string; seenAt?: string }
  | { kind: 'audit'; id: string; record: AuditEvent; seenAt?: string }
  | { kind: 'contact' | 'condo-settings'; id: string };

/** A baixa (status, data, quem, retirante, assinatura, motivo) mudou entre duas versões? Se sim, reinicie `closedSeenAt`. */
export function closureChanged(before: PackageRecord, after: PackageRecord): boolean {
  const f = (p: PackageRecord): unknown[] => [p.status, p.deliveredAt, p.deliveredBy, p.pickedUpBy, p.signatureId, p.closedReason];
  return JSON.stringify(f(before)) !== JSON.stringify(f(after));
}

const references = (p: PackageRecord, sigId: string): boolean =>
  p.signatureId === sigId || (p.extraSignatureIds?.includes(sigId) ?? false);

const validDays = (d: number): number => (Number.isFinite(d) ? Math.max(MIN_SYNC_RETENTION_DAYS, d) : NaN);

/** Expirou pela retenção, contando de max(deliveredAt, closedSeenAt). */
export function isPackageExpired(p: PackageRecord, closedSeenAt: string | undefined, retentionDays: number, now: Date): boolean {
  const days = validDays(retentionDays);
  if (!Number.isFinite(days) || p.status === 'aguardando' || !p.deliveredAt) return false;
  const t = effectiveTime(p.deliveredAt, closedSeenAt);
  if (!Number.isFinite(t)) return false;
  return isExpired({ ...p, deliveredAt: new Date(t).toISOString() }, days, now);
}

export interface LocalPackages {
  record: PackageRecord;
  closedSeenAt?: string;
}

/** A própria assinatura foi vista há mais que a retenção efetiva (mais `extraDays`). Sem seenAt: não. */
function sigSeenLongAgo(seenAt: string | undefined, days: number, now: Date, extraDays = 0): boolean {
  const t = timeOf(seenAt);
  return Number.isFinite(t) && now.getTime() - t > (days + extraDays) * DAY_MS;
}

/** Assinatura referenciada por encomendas locais, todas expiradas, e ela própria vista há mais que a retenção. */
function signatureReleasable(sig: { id: string; seenAt?: string }, packages: readonly LocalPackages[], days: number, now: Date): boolean {
  if (!sigSeenLongAgo(sig.seenAt, days, now)) return false;
  const refs = packages.filter((p) => references(p.record, sig.id));
  return refs.length > 0 && refs.every((p) => isPackageExpired(p.record, p.closedSeenAt, days, now));
}

/**
 * Pode apagar por tombstone ou reconcile? pkg: só se expirou; sig: referenciada, todas as encomendas que a
 * referenciam expiraram e a própria sig foi vista há mais que a retenção (órfã: nunca); audit: mais de
 * 365 dias; contatos e ajustes: nunca.
 */
export function canDeleteLocal(
  item: LocalItem,
  packages: readonly LocalPackages[],
  retentionDays: number,
  now: Date,
): boolean {
  switch (item.kind) {
    case 'pkg':
      return isPackageExpired(item.record, item.closedSeenAt, retentionDays, now);
    case 'sig': {
      const days = validDays(retentionDays);
      return Number.isFinite(days) && signatureReleasable(item, packages, days, now);
    }
    case 'audit':
      return isAuditExpired(item.record.at, item.seenAt, now);
    default:
      return false;
  }
}

/**
 * Limpeza só local (não vem de tombstone): sig referenciada por encomendas expiradas (e vista há mais que a
 * retenção), ou órfã há mais de retenção efetiva + carência de 7 dias desde que este aparelho a viu.
 */
export function canPurgeSignatureLocally(
  sig: { id: string; seenAt?: string },
  packages: readonly LocalPackages[],
  retentionDays: number,
  now: Date,
): boolean {
  const days = validDays(retentionDays);
  if (!Number.isFinite(days)) return false;
  if (packages.some((p) => references(p.record, sig.id))) return signatureReleasable(sig, packages, days, now);
  return sigSeenLongAgo(sig.seenAt, days, now, GRACE_DAYS);
}

/**
 * Ao apagar uma encomenda, saem junto as assinaturas que ficam sem outra encomenda E que este aparelho viu
 * há mais que a retenção efetiva (`sigSeenAt`: id -> quando viu; ausente = fica).
 */
export function signaturesLeftOrphan(
  deleted: PackageRecord,
  remaining: readonly PackageRecord[],
  sigSeenAt: Readonly<Record<string, string | undefined>>,
  retentionDays: number,
  now: Date,
): string[] {
  const days = validDays(retentionDays);
  if (!Number.isFinite(days)) return [];
  const ids = new Set<string>();
  if (deleted.signatureId) ids.add(deleted.signatureId);
  for (const s of deleted.extraSignatureIds ?? []) ids.add(s);
  return [...ids]
    .filter((s) => !remaining.some((p) => p.id !== deleted.id && references(p, s)) && sigSeenLongAgo(sigSeenAt[s], days, now))
    .sort();
}

/** Assinaturas referenciadas por mais de uma encomenda: suspeito. */
export function findSharedSignatures(packages: readonly PackageRecord[]): string[] {
  const count = new Map<string, number>();
  for (const p of packages) {
    const ids = new Set<string>();
    if (p.signatureId) ids.add(p.signatureId);
    for (const s of p.extraSignatureIds ?? []) ids.add(s);
    for (const s of ids) count.set(s, (count.get(s) ?? 0) + 1);
  }
  return [...count].filter(([, n]) => n > 1).map(([s]) => s).sort();
}

export interface TombstoneDecision {
  /** Aceitar o tombstone (apagar o local, se houver, e adotar a rev). */
  apply: boolean;
  /** Tombstone ignorado: conta como suspeito; o local fica e o rid recebe a rev do tombstone. */
  suspicious: boolean;
}

/** Mesma regra do reconcile. Sem registro local, não há o que proteger. */
export function applyTombstone(
  local: LocalItem | undefined,
  packages: readonly LocalPackages[],
  retentionDays: number,
  now: Date,
): TombstoneDecision {
  if (local === undefined) return { apply: true, suspicious: false };
  const ok = canDeleteLocal(local, packages, retentionDays, now);
  return { apply: ok, suspicious: !ok };
}

export interface ReconcileResult {
  /** Itens locais ausentes do servidor que já podem sair. */
  remove: string[];
  /** O resto: reenviar com baseRev=0. Telefones, ajustes e assinaturas órfãs nunca saem. */
  resend: string[];
}

/** C2 (`local` = todos os itens locais, inclusive os que vieram do servidor): ausência sozinha nunca apaga. */
export function reconcile(
  local: readonly LocalItem[],
  serverKeys: ReadonlySet<string>,
  retentionDays: number,
  now: Date,
): ReconcileResult {
  const packages: LocalPackages[] = local.flatMap((i) =>
    i.kind === 'pkg' ? [{ record: i.record, ...(i.closedSeenAt !== undefined && { closedSeenAt: i.closedSeenAt }) }] : [],
  );
  const remove: string[] = [];
  const resend: string[] = [];
  for (const item of local) {
    const key = syncKey(item.kind, item.kind === 'pkg' ? item.record.id : item.id);
    if (serverKeys.has(key)) continue;
    (canDeleteLocal(item, packages, retentionDays, now) ? remove : resend).push(key);
  }
  return { remove, resend };
}
