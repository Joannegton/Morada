import { canonicalJson } from './canonical';
import {
  mergeCondoSettings,
  mergeContact,
  mergeImmutable,
  type SyncedCondoSettings,
  type SyncedContact,
} from './merge';
import { checkedMergePackage } from './merge-checked';
import {
  applyTombstone,
  closureChanged,
  effectiveAutoLock,
  isAuditExpired,
  isPackageExpired,
  effectiveRetention,
  rejectsFuture,
  type GraceSeen,
  type LocalPackages,
} from './sync-rules';
import type { AuditEvent, PackageRecord } from './types';

/**
 * Decisões puras ao receber uma versão do servidor (docs/arquitetura-sync.md, 4.6 e 4.8): o que gravar, apagar,
 * reenviar e contar como suspeito. Sem banco, sem cripto e sem relógio (`now` vem de fora). O banco só executa.
 * Regra geral: nunca se apaga nada por ausência; só tombstone que a regra do `reconcile` aceita.
 */

export interface ApplyEnv {
  now: Date;
  /** Retenção efetiva deste aparelho (piso de 30 dias dentro das regras). */
  retentionDays: number;
  ownDeviceId: string;
  /** Todas as encomendas locais, com o `closedSeenAt` de cada uma. */
  packages: readonly LocalPackages[];
}

export interface Decision {
  op: 'none' | 'put' | 'delete';
  /** Reenviar o que está aqui (o servidor ficou com algo diferente ou perigoso). */
  dirty: boolean;
  /** Quantos itens suspeitos esta decisão soma ao contador. */
  suspicious: number;
  /** O id vira "expurgado": lembrado até o GC dos tombstones. */
  purged?: boolean;
}

const KEEP: Decision = { op: 'none', dirty: false, suspicious: 0 };

// ---------- encomendas ----------

export interface PkgDecision extends Decision {
  record?: PackageRecord;
  /** Quando este aparelho viu a baixa vencedora (reiniciado quando a baixa muda). */
  closedSeenAt?: string;
  /** Mostrar "duas baixas em aparelhos diferentes". */
  conflictingClosures?: boolean;
}

/** `remote === null`: tombstone. `purged`: este aparelho já expurgou (ou aceitou o tombstone de) este id. */
export function decidePackage(a: { id: string; local?: LocalPackages; remote: PackageRecord | null; purged: boolean; env: ApplyEnv }): PkgDecision {
  const { env, local, remote } = a;
  if (remote === null) {
    const t = applyTombstone(local ? { kind: 'pkg', ...local } : undefined, env.packages, env.retentionDays, env.now);
    if (t.apply) return { op: local ? 'delete' : 'none', dirty: false, suspicious: 0, purged: true };
    return { op: 'none', dirty: true, suspicious: 1 }; // ignorado: o local volta ao servidor por cima do tombstone
  }
  // Versão viva de um id que já foi expurgado: nunca ressuscita; o tombstone volta ao servidor.
  if (a.purged && !local) return { op: 'none', dirty: true, suspicious: 1, purged: true };
  if (rejectsFuture({ kind: 'pkg', body: remote }, env.now)) return { op: 'none', dirty: local !== undefined, suspicious: 1 };
  const nowIso = env.now.toISOString();
  if (!local) {
    // Sem cópia local, uma baixa que já venceu pelas próprias datas não é adotada (não ressuscita): conta como suspeita.
    if (isPackageExpired(remote, remote.deliveredAt, env.retentionDays, env.now)) return { op: 'none', dirty: false, suspicious: 1 };
    return { op: 'put', record: remote, dirty: false, suspicious: 0, ...(remote.status !== 'aguardando' && { closedSeenAt: nowIso }) };
  }
  const m = checkedMergePackage(local.record, remote);
  const closed = m.value.status !== 'aguardando';
  const closedSeenAt = !closed ? undefined : closureChanged(local.record, m.value) || local.closedSeenAt === undefined ? nowIso : local.closedSeenAt;
  const recordChanged = canonicalJson(m.value) !== canonicalJson(local.record);
  return {
    op: recordChanged || closedSeenAt !== local.closedSeenAt ? 'put' : 'none',
    record: m.value,
    ...(closedSeenAt !== undefined && { closedSeenAt }),
    dirty: m.dirty,
    suspicious: m.suspicious ? 1 : 0,
    conflictingClosures: m.conflictingClosures,
  };
}

// ---------- assinaturas ----------

/** Assinatura como o banco a vê: PNG em base64url e o SHA-256 dele (hex), calculado antes de chamar. */
export interface SigVersion {
  png: string;
  sha256: string;
}

export interface SigDecision extends Decision {
  value?: SigVersion;
  /** Versão perdedora: vai para a quarentena local, nunca é descartada. */
  quarantine?: SigVersion;
  seenAt?: string;
}

export function decideSignature(a: {
  id: string;
  local?: SigVersion & { seenAt?: string };
  /** `null` = tombstone. */
  remote: SigVersion | null;
  /** SHA-256 que as encomendas locais declaram para esta assinatura, se alguma declara. */
  expectedHash?: string;
  purged: boolean;
  env: ApplyEnv;
}): SigDecision {
  const { env, local, remote } = a;
  if (remote === null) {
    const t = applyTombstone(local ? { kind: 'sig', id: a.id, ...(local.seenAt !== undefined && { seenAt: local.seenAt }) } : undefined, env.packages, env.retentionDays, env.now);
    if (t.apply) return { op: local ? 'delete' : 'none', dirty: false, suspicious: 0, purged: true };
    return { op: 'none', dirty: true, suspicious: 1 };
  }
  if (a.purged && !local) return { op: 'none', dirty: true, suspicious: 1, purged: true };
  const matches = (v: SigVersion): boolean => a.expectedHash !== undefined && v.sha256 === a.expectedHash;
  const adoptedSeenAt = sigAdoptionDate(a.id, env);
  if (!local) {
    // A encomenda já diz qual é o hash: um PNG diferente é descartado para a quarentena.
    if (a.expectedHash !== undefined && !matches(remote)) return { op: 'none', dirty: false, suspicious: 1, quarantine: remote };
    return { op: 'put', value: remote, seenAt: adoptedSeenAt, dirty: false, suspicious: 0 };
  }
  // Com o PNG local legível, o local sempre vence: o remoto divergente vai para a quarentena e o local volta ao servidor.
  if (local.sha256 === remote.sha256) return KEEP;
  return { op: 'none', dirty: true, suspicious: 1, quarantine: remote };
}

/**
 * `seenAt` de uma assinatura adotada: a data da encomenda local que a cita (a mais antiga), não "agora"; assim uma
 * assinatura velha não ganha vida nova ao voltar. Sem encomenda que a cite, vale o instante atual.
 */
function sigAdoptionDate(id: string, env: ApplyEnv): string {
  let best: number | undefined;
  for (const p of env.packages) {
    if (p.record.signatureId !== id && !p.record.extraSignatureIds?.includes(id)) continue;
    const t = Date.parse(p.record.deliveredAt ?? p.record.receivedAt);
    if (Number.isFinite(t) && (best === undefined || t < best)) best = t;
  }
  return new Date(best ?? env.now.getTime()).toISOString();
}

// ---------- auditoria ----------

export interface AuditDecision extends Decision {
  record?: AuditEvent;
  seenAt?: string;
}

export function decideAudit(a: {
  id: string;
  local?: { record: AuditEvent; seenAt?: string };
  remote: AuditEvent | null;
  purged: boolean;
  env: ApplyEnv;
}): AuditDecision {
  const { env, local, remote } = a;
  if (remote === null) {
    const t = applyTombstone(local ? { kind: 'audit', id: a.id, record: local.record, ...(local.seenAt !== undefined && { seenAt: local.seenAt }) } : undefined, env.packages, env.retentionDays, env.now);
    if (t.apply) return { op: local ? 'delete' : 'none', dirty: false, suspicious: 0, purged: true };
    return { op: 'none', dirty: true, suspicious: 1 };
  }
  if (a.purged && !local) return { op: 'none', dirty: true, suspicious: 1, purged: true };
  if (rejectsFuture({ kind: 'audit', body: remote }, env.now)) return { op: 'none', dirty: local !== undefined, suspicious: 1 };
  if (!local) {
    // Sem cópia local e já vencida pela própria data: não ressuscita (conta como suspeita).
    if (isAuditExpired(remote.at, remote.at, env.now)) return { op: 'none', dirty: false, suspicious: 1 };
    return { op: 'put', record: remote, seenAt: env.now.toISOString(), dirty: false, suspicious: 0 };
  }
  const m = mergeImmutable(local.record, remote);
  if (!m.divergent) return KEEP;
  return { op: 'none', dirty: true, suspicious: 1 }; // auditoria divergente: vale a local
}

// ---------- telefones ----------

export interface ContactDecision extends Decision {
  /** Versão a gravar (op 'put') ou a marca de exclusão lógica que passa a valer (op 'delete' ou 'none' sem local). */
  value?: SyncedContact;
  /** Versão local substituída, para desfazer. */
  prev?: SyncedContact;
}

const identityOf = (v: { updatedAt: string; deviceId: string }): string => `${v.updatedAt}|${v.deviceId}`;

/**
 * `local`: a versão local (viva) ou a marca de exclusão lógica (`deleted`, entries vazio). Sem nenhuma das duas,
 * `undefined`. Última escrita vence por (updatedAt, deviceId).
 */
export function decideContact(a: { local?: SyncedContact; remote: SyncedContact; env: ApplyEnv }): ContactDecision {
  const { local, remote, env } = a;
  if (rejectsFuture({ kind: 'contact', body: remote }, env.now)) return { op: 'none', dirty: local !== undefined, suspicious: 1 };
  if (!local) return remote.deleted ? { op: 'none', dirty: false, suspicious: 0, value: remote } : { op: 'put', value: remote, dirty: false, suspicious: 0 };
  if (identityOf(local) === identityOf(remote)) {
    // Mesma versão. Se o conteúdo difere (adulterado), vale a regra determinística de desempate.
    return canonicalJson(local) === canonicalJson(remote) ? KEEP : { op: 'none', dirty: true, suspicious: 1 };
  }
  const winner = mergeContact(local, remote);
  if (identityOf(winner) !== identityOf(remote)) return { op: 'none', dirty: true, suspicious: 0 }; // a local é mais nova: sobe
  const prev = local.deleted ? undefined : local;
  return remote.deleted
    ? { op: 'delete', value: remote, dirty: false, suspicious: 0, ...(prev && { prev }) }
    : { op: 'put', value: remote, dirty: false, suspicious: 0, ...(prev && { prev }) };
}

// ---------- ajustes do condomínio ----------

/** Ajustes do condomínio como este aparelho os tem (valores efetivos) e a identidade da versão. */
export interface CondoSettingsView {
  retentionDays: number;
  autoLockMinutes: number;
  unitList?: string[];
  updatedAt: string;
  deviceId: string;
}

export interface SettingsDecision extends Decision {
  value?: CondoSettingsView;
  prev?: CondoSettingsView;
  retentionSeen: GraceSeen | undefined;
  autoLockSeen: GraceSeen | undefined;
  /** Há redução de retenção ou aumento de trava aguardando a carência. */
  inGrace: boolean;
}

export function decideCondoSettings(a: {
  local: CondoSettingsView;
  remote: SyncedCondoSettings;
  retentionSeen: GraceSeen | undefined;
  autoLockSeen: GraceSeen | undefined;
  env: ApplyEnv;
}): SettingsDecision {
  const { local, remote, env } = a;
  const base = { retentionSeen: a.retentionSeen, autoLockSeen: a.autoLockSeen, inGrace: a.retentionSeen !== undefined || a.autoLockSeen !== undefined };
  if (rejectsFuture({ kind: 'condo-settings', body: remote }, env.now)) return { op: 'none', dirty: true, suspicious: 1, ...base };
  const remoteWins = identityOf(local) === identityOf(remote) || identityOf(mergeCondoSettings(local, remote)) === identityOf(remote);
  if (!remoteWins) return { op: 'none', dirty: true, suspicious: 0, ...base };
  const r = effectiveRetention(local.retentionDays, remote.retentionDays, a.retentionSeen, env.now);
  const l = effectiveAutoLock(local.autoLockMinutes, remote.autoLockMinutes, a.autoLockSeen, env.now);
  const value: CondoSettingsView = {
    retentionDays: r.days,
    autoLockMinutes: l.minutes,
    ...(remote.unitList !== undefined && { unitList: remote.unitList }),
    updatedAt: remote.updatedAt,
    deviceId: remote.deviceId,
  };
  const changed = canonicalJson(value) !== canonicalJson(local);
  return {
    op: changed ? 'put' : 'none',
    ...(changed && { value, prev: local }),
    dirty: false,
    suspicious: 0,
    retentionSeen: r.reductionSeen,
    autoLockSeen: l.increaseSeen,
    inGrace: r.inGrace || l.inGrace,
  };
}

/** Fim de carência: reavalia com o valor guardado em `GraceSeen` (sem nova versão remota). Devolve os valores efetivos. */
export function settleGrace(
  local: { retentionDays: number; autoLockMinutes: number },
  retentionSeen: GraceSeen | undefined,
  autoLockSeen: GraceSeen | undefined,
  now: Date,
): { retentionDays: number; autoLockMinutes: number; retentionSeen: GraceSeen | undefined; autoLockSeen: GraceSeen | undefined; inGrace: boolean } {
  const r = retentionSeen ? effectiveRetention(local.retentionDays, retentionSeen.value, retentionSeen, now) : undefined;
  const l = autoLockSeen ? effectiveAutoLock(local.autoLockMinutes, autoLockSeen.value, autoLockSeen, now) : undefined;
  return {
    retentionDays: r?.days ?? local.retentionDays,
    autoLockMinutes: l?.minutes ?? local.autoLockMinutes,
    retentionSeen: r?.reductionSeen,
    autoLockSeen: l?.increaseSeen,
    inGrace: (r?.inGrace ?? false) || (l?.inGrace ?? false),
  };
}
