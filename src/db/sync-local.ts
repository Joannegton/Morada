import { decryptBytes, encryptBytes, encryptJson } from '../crypto/vault';
import { sha256, toHex } from '../crypto/keys';
import { canonicalJson } from '../domain/canonical';
import { fromBase64Url, toBase64Url } from '../domain/base64url';
import { normalizeBlock, normalizeUnit, unitKey } from '../domain/packages';
import { pickLatestPerUnit, type ContactRecord } from '../domain/contacts';
import type { SyncedContact } from '../domain/merge';
import {
  decideAudit,
  decideCondoSettings,
  decideContact,
  decidePackage,
  decideSignature,
  type ApplyEnv,
  type CondoSettingsView,
  type Decision,
  type SigVersion,
} from '../domain/sync-apply';
import type { RemovedNotice, SyncConfig } from '../domain/sync-config';
import { parseContactId, type SyncItem } from '../domain/sync-envelope';
import { condoFieldsChanged, normalizeCondoFields, normalizePackageForSync } from '../domain/sync-normalize';
import { reconcile, signaturesLeftOrphan, syncKey, type LocalItem, type LocalPackages, type SyncKind } from '../domain/sync-rules';
import type { AuditEvent, PackageRecord, Settings } from '../domain/types';
import { MIN_SYNC_RETENTION_DAYS } from '../domain/types';
import { auditContext, contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from './contexts';
import type { Db, MetaKey, StoredRecord, SyncEntry } from './database';
import type { VaultKeys } from '../crypto/vault';
import { SyncAbortedError } from '../errors';
import type { SyncHost } from './sync-host';
import {
  auditKey,
  clearSyncData,
  clearSyncMarkers,
  fingerprint,
  openInfo,
  prevKey,
  quarantineKey,
  ridHexOf,
  sealInfo,
  sealSyncConfig,
  type SyncInfo,
} from './sync-store';

/**
 * Parte local do motor: aplica o que veio do servidor (decisões em domain/sync-apply), ativa, limpa e reconcilia.
 * Tudo aqui roda DENTRO de `session.runSync` (seção crítica) e grava numa única transação por chamada.
 */

const MIN_DATE = '2020-01-01T00:00:00.000Z';
const DAY_MS = 86_400_000;
/** Tombstones saem do servidor em 90 dias: a memória de ids expurgados acompanha. */
export const PURGE_MEMORY_DAYS = 90;

export interface DecodedChange {
  /** rid em hex. */
  rid: string;
  rev: number;
  /** `null`: não decifrou ou não validou (conta como suspeito, o local fica). */
  item: SyncItem | null;
}

export interface ApplyOutcome {
  cfg: SyncConfig;
  /** Algo mudou nos dados locais (avisar as outras abas). */
  changedLocal: boolean;
  suspicious: number;
  /** Itens que ficaram marcados para reenviar nesta aplicação. */
  dirty: number;
}

async function sealRecord(key: CryptoKey, id: string, context: string, value: unknown): Promise<StoredRecord> {
  return { id, ...(await encryptJson(key, value, context)) };
}

const isoOrNull = (v: string): string | null => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** Ajustes do condomínio como este aparelho os tem (identidade ausente = nunca editado aqui). */
export function condoView(s: Settings, own: string): CondoSettingsView {
  return {
    retentionDays: Math.max(MIN_SYNC_RETENTION_DAYS, s.retentionDays),
    autoLockMinutes: s.autoLockMinutes,
    ...(s.unitList && s.unitList.length > 0 && { unitList: [...s.unitList].sort() }),
    updatedAt: s.condoUpdatedAt ?? MIN_DATE,
    deviceId: s.condoDeviceId ?? own,
  };
}

/** Todas as entradas de sincronização (rid -> entrada). */
export async function loadEntries(h: SyncHost): Promise<Map<string, SyncEntry>> {
  const [keys, values] = await Promise.all([h.db.getAllKeys('sync'), h.db.getAll('sync')]);
  return new Map(keys.map((k, i) => [k, values[i]!]));
}

// ---------- aplicar o que veio do servidor ----------

export async function applyChanges(
  h: SyncHost,
  cfg0: SyncConfig,
  changes: readonly DecodedChange[],
  opts: { now: Date; cursor?: number; jseq?: number | null },
): Promise<ApplyOutcome> {
  const { now } = opts;
  const own = cfg0.deviceId;
  const nowIso = now.toISOString();
  const pkgs = new Map((await h.packages()).map((p) => [p.id, p]));
  const contactRecords = await h.contacts();
  const settingsUnreadable = h.settingsUnreadable();
  let settings = await h.settings();
  const sigIds = new Set(await h.db.getAllKeys('signatures'));
  let audits: Map<string, AuditEvent> | undefined;
  let retentionSeen = cfg0.retentionReductionSeen;
  let autoLockSeen = cfg0.autoLockIncreaseSeen;

  const putRecords: { store: 'packages' | 'signatures' | 'contacts'; rec: StoredRecord }[] = [];
  const delRecords: { store: 'packages' | 'signatures' | 'contacts'; id: string }[] = [];
  const metaPuts: { key: MetaKey; rec: StoredRecord }[] = [];
  const metaDels: MetaKey[] = [];
  const entries = new Map<string, SyncEntry>();
  let settingsRec: StoredRecord | undefined;
  let changedLocal = false;
  let suspicious = 0;
  let dirtyCount = 0;

  const closedSeen = async (pid: string): Promise<string | undefined> => {
    const rid = await ridHexOf(h.ridKey, 'pkg', pid);
    return (await openInfo(h.dataKey, rid, await h.db.get('sync', rid)))?.closedSeenAt;
  };
  const refsWithSeen = async (sid: string): Promise<LocalPackages[]> => {
    const out: LocalPackages[] = [];
    for (const p of pkgs.values()) {
      if (p.signatureId !== sid && !p.extraSignatureIds?.includes(sid)) continue;
      const c = await closedSeen(p.id);
      out.push({ record: p, ...(c !== undefined && { closedSeenAt: c }) });
    }
    return out;
  };
  const envFor = (packages: readonly LocalPackages[]): ApplyEnv => ({ now, retentionDays: settings.retentionDays, ownDeviceId: own, packages });

  /** Item expurgado junto com a encomenda (assinatura que ficou órfã): lembrado, sem reenviar. */
  const rememberPurgedSig = async (sid: string): Promise<void> => {
    const rid = await ridHexOf(h.ridKey, 'sig', sid);
    const cur = (await h.db.get('sync', rid)) ?? entries.get(rid);
    const info: SyncInfo = { k: 'sig', id: sid, purgedAt: nowIso };
    entries.set(rid, { rev: cur?.rev ?? 0, dirty: false, gen: cur?.gen ?? 0, tomb: true, info: await sealInfo(h.dataKey, rid, info) });
  };

  for (const ch of changes) {
    const it = ch.item;
    if (!it) {
      suspicious++;
      continue;
    }
    const entry = await h.db.get('sync', ch.rid);
    const kind: SyncKind = it.kind === 'tombstone' ? it.tombstoneOf : it.kind;
    const id = it.id;
    const info: SyncInfo = (await openInfo(h.dataKey, ch.rid, entry)) ?? { k: kind, id };
    const before = canonicalJson(info);
    const purged = entry?.tomb === true;
    let dec: Decision = { op: 'none', dirty: false, suspicious: 0 };
    /** Impressão do que seria reenviado (guarda contra laço): 'tomb' = o tombstone. */
    let localFp: (() => Promise<string>) | undefined;

    if (kind === 'pkg') {
      const local = pkgs.get(id);
      const closedSeenAt = info.closedSeenAt;
      const lp: LocalPackages | undefined = local ? { record: local, ...(closedSeenAt !== undefined && { closedSeenAt }) } : undefined;
      const d = decidePackage({ id, ...(lp && { local: lp }), remote: it.kind === 'tombstone' ? null : it.kind === 'pkg' ? it.body : null, purged, env: envFor([]) });
      dec = d;
      if (d.op === 'put' && d.record) {
        putRecords.push({ store: 'packages', rec: await sealRecord(h.dataKey, id, pkgContext(id), d.record) });
        pkgs.set(id, d.record);
        changedLocal = true;
      } else if (d.op === 'delete' && local) {
        delRecords.push({ store: 'packages', id });
        pkgs.delete(id);
        changedLocal = true;
        const sigSeen: Record<string, string | undefined> = {};
        for (const s of [local.signatureId, ...(local.extraSignatureIds ?? [])]) {
          if (s) sigSeen[s] = (await openInfo(h.dataKey, await ridHexOf(h.ridKey, 'sig', s), await h.db.get('sync', await ridHexOf(h.ridKey, 'sig', s))))?.seenAt;
        }
        for (const s of signaturesLeftOrphan(local, [...pkgs.values()], sigSeen, settings.retentionDays, now)) {
          if (!sigIds.has(s)) continue;
          delRecords.push({ store: 'signatures', id: s });
          sigIds.delete(s);
          await rememberPurgedSig(s);
        }
      }
      if (d.op === 'put' && d.record) {
        if (d.closedSeenAt !== undefined) info.closedSeenAt = d.closedSeenAt;
        else delete info.closedSeenAt;
      }
      if (d.purged) info.purgedAt ??= nowIso;
      localFp = async () => (d.purged || d.op === 'delete' ? 'tomb' : await fingerprint(h.ridKey, d.record ?? local));
    } else if (kind === 'sig') {
      let remoteV: SigVersion | null = null;
      if (it.kind === 'sig') {
        const bytes = fromBase64Url(it.body.png);
        if (!bytes) {
          suspicious++;
          continue;
        }
        remoteV = { png: it.body.png, sha256: toHex(await sha256(bytes)) };
      }
      let localV: (SigVersion & { seenAt?: string }) | undefined;
      if (sigIds.has(id)) {
        localV = { png: '', sha256: '', ...(info.seenAt !== undefined && { seenAt: info.seenAt }) };
        if (remoteV) {
          const stored = await h.db.get('signatures', id);
          try {
            const bytes = stored ? await decryptBytes(h.dataKey, stored, sigContext(id)) : null;
            localV = bytes ? { png: toBase64Url(bytes), sha256: toHex(await sha256(bytes)), ...(info.seenAt !== undefined && { seenAt: info.seenAt }) } : undefined;
          } catch {
            localV = undefined; // ilegível: o que veio do servidor o substitui
          }
        }
      }
      const refs = await refsWithSeen(id);
      const expectedHash = refs.map((r) => r.record.signatureHashes?.[id]).find((x) => x !== undefined);
      const d = decideSignature({ id, ...(localV && { local: localV }), remote: remoteV, ...(expectedHash !== undefined && { expectedHash }), purged, env: envFor(refs) });
      dec = d;
      if (d.op === 'put' && d.value) {
        const bytes = fromBase64Url(d.value.png)!;
        putRecords.push({ store: 'signatures', rec: { id, ...(await encryptBytes(h.dataKey, bytes, sigContext(id))) } });
        sigIds.add(id);
        changedLocal = true;
      } else if (d.op === 'delete') {
        delRecords.push({ store: 'signatures', id });
        sigIds.delete(id);
        changedLocal = true;
      }
      if (d.quarantine) {
        metaPuts.push({ key: quarantineKey('sig', id), rec: await sealRecord(h.dataKey, id, `quarantine:sig:${id}`, { ...d.quarantine, at: nowIso }) });
      }
      if (d.seenAt !== undefined) info.seenAt = d.seenAt;
      if (d.purged) info.purgedAt ??= nowIso;
      localFp = async () => (d.purged || d.op === 'delete' ? 'tomb' : fingerprint(h.ridKey, localV?.sha256 ?? 'sig'));
    } else if (kind === 'audit') {
      audits ??= await h.audits();
      const local = audits.get(id);
      const d = decideAudit({
        id,
        ...(local && { local: { record: local, ...(info.seenAt !== undefined && { seenAt: info.seenAt }) } }),
        remote: it.kind === 'audit' ? it.body : null,
        purged,
        env: envFor([]),
      });
      dec = d;
      if (d.op === 'put' && d.record) {
        metaPuts.push({ key: auditKey(id), rec: await sealRecord(h.dataKey, id, auditContext(id), d.record) });
        audits.set(id, d.record);
        changedLocal = true;
      } else if (d.op === 'delete') {
        metaDels.push(auditKey(id));
        audits.delete(id);
      }
      if (d.seenAt !== undefined) info.seenAt = d.seenAt;
      if (d.purged) info.purgedAt ??= nowIso;
      localFp = async () => (d.purged || d.op === 'delete' ? 'tomb' : await fingerprint(h.ridKey, local ?? it.kind));
    } else if (kind === 'contact' && it.kind === 'contact') {
      const key = id;
      const unit = parseContactId(key);
      if (!unit) {
        suspicious++;
        continue;
      }
      const recs = contactRecords.filter((c) => unitKey(c.block, c.unit) === key);
      const latest = pickLatestPerUnit(recs)[0];
      const localView: SyncedContact | undefined = latest
        ? { block: latest.block, unit: latest.unit, entries: latest.entries, updatedAt: isoOrNull(latest.updatedAt) ?? MIN_DATE, deviceId: latest.deviceId ?? own }
        : info.deletedAt !== undefined
          ? { block: unit.block, unit: unit.unit, entries: [], updatedAt: info.deletedAt, deleted: true, deviceId: info.deletedBy ?? own }
          : undefined;
      const d = decideContact({ ...(localView && { local: localView }), remote: it.body, env: envFor([]) });
      dec = d;
      if (d.op === 'put' && d.value) {
        const rid = latest?.id ?? crypto.randomUUID();
        const rec: ContactRecord = {
          id: rid,
          block: d.value.block,
          unit: d.value.unit,
          entries: d.value.entries,
          updatedAt: d.value.updatedAt,
          ...(d.value.deviceId !== own && { deviceId: d.value.deviceId }),
        };
        putRecords.push({ store: 'contacts', rec: await sealRecord(h.dataKey, rid, contactContext(rid), rec) });
        for (const extra of recs.filter((c) => c.id !== rid)) delRecords.push({ store: 'contacts', id: extra.id });
        delete info.deletedAt;
        delete info.deletedBy;
        changedLocal = true;
      } else if (d.op === 'delete') {
        for (const c of recs) delRecords.push({ store: 'contacts', id: c.id });
        changedLocal = true;
      }
      if (d.value?.deleted) {
        info.deletedAt = d.value.updatedAt;
        info.deletedBy = d.value.deviceId;
      }
      if (d.prev) metaPuts.push({ key: prevKey('contact', key), rec: await sealRecord(h.dataKey, key, `prev:contact:${key}`, d.prev) });
      localFp = () => fingerprint(h.ridKey, localView);
    } else if (kind === 'condo-settings' && it.kind === 'condo-settings') {
      if (settingsUnreadable) continue; // não sobrescreve ajustes que não decifram
      const view = condoView(settings, own);
      const d = decideCondoSettings({ local: view, remote: it.body, retentionSeen, autoLockSeen, env: envFor([]) });
      dec = d;
      retentionSeen = d.retentionSeen;
      autoLockSeen = d.autoLockSeen;
      if (d.op === 'put' && d.value) {
        const { unitList: localList, ...rest } = settings;
        // Na entrada com dados, condomínio sem lista de aptos não apaga a lista deste aparelho.
        const unitList = d.value.unitList ?? (cfg0.joinKeepUnitList ? localList : undefined);
        const next: Settings = {
          ...rest,
          retentionDays: d.value.retentionDays,
          autoLockMinutes: d.value.autoLockMinutes,
          ...(unitList && { unitList }),
          condoUpdatedAt: d.value.updatedAt,
          ...(d.value.deviceId !== own && { condoDeviceId: d.value.deviceId }),
        };
        if (next.condoDeviceId === undefined) delete next.condoDeviceId;
        settings = next;
        settingsRec = await sealRecord(h.dataKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, next);
        changedLocal = true;
        if (d.prev) metaPuts.push({ key: prevKey('condo-settings', 'condo-settings'), rec: await sealRecord(h.dataKey, 'condo-settings', 'prev:condo-settings:condo-settings', d.prev) });
      }
      localFp = () => fingerprint(h.ridKey, view);
    } else {
      suspicious++;
      continue;
    }

    const counted = entry?.susRev === ch.rev;
    if (!counted) suspicious += dec.suspicious;
    let dirty = dec.dirty;
    // Só dispensa o reenvio se a versão que chegou é exatamente a que este aparelho enviou (mesma rev do servidor).
    if (dirty && localFp && entry?.sent !== undefined && entry.sentRev === ch.rev && entry.sent === (await localFp())) dirty = false;
    if (dirty) dirtyCount++;
    const infoChanged = canonicalJson(info) !== before;
    const next: SyncEntry = {
      rev: ch.rev,
      dirty,
      gen: (entry?.gen ?? 0) + (dirty ? 1 : 0),
      ...(entry?.sent !== undefined && { sent: entry.sent }),
      ...(entry?.sentRev !== undefined && { sentRev: entry.sentRev }),
      ...(dec.suspicious > 0 ? { susRev: ch.rev } : counted && { susRev: ch.rev }),
      ...(dec.purged && { tomb: true as const }),
      info: infoChanged || !entry?.info ? await sealInfo(h.dataKey, ch.rid, info) : entry.info,
    };
    entries.set(ch.rid, next);
  }

  const cfg: SyncConfig = {
    ...cfg0,
    suspicious: cfg0.suspicious + suspicious,
    ...(opts.cursor !== undefined && { cursor: opts.cursor }),
    ...(opts.jseq != null && opts.jseq > cfg0.jseq && { jseq: opts.jseq }),
  };
  delete cfg.retentionReductionSeen;
  delete cfg.autoLockIncreaseSeen;
  if (retentionSeen) cfg.retentionReductionSeen = retentionSeen;
  if (autoLockSeen) cfg.autoLockIncreaseSeen = autoLockSeen;
  const sealedCfg = await sealSyncConfig(h.dataKey, cfg);

  if (h.isDisposed()) throw new SyncAbortedError(); // bloqueou no meio: nada é gravado
  await h.write(['meta', 'sync', 'packages', 'signatures', 'contacts'], (tx, add) => {
    for (const p of putRecords) add(tx.objectStore(p.store).put(p.rec));
    for (const d of delRecords) add(tx.objectStore(d.store).delete(d.id));
    const meta = tx.objectStore('meta');
    for (const m of metaPuts) add(meta.put(m.rec, m.key));
    for (const k of metaDels) add(meta.delete(k));
    if (settingsRec) add(meta.put(settingsRec, 'settings'));
    add(meta.put(sealedCfg, 'sync-config'));
    const sync = tx.objectStore('sync');
    for (const [rid, e] of entries) add(sync.put(e, rid));
  });
  if (changedLocal) await h.afterApply();
  return { cfg, changedLocal, suspicious, dirty: dirtyCount };
}

// ---------- fim de carência ----------

/** Aplica a carência vencida (retenção reduzida ou trava aumentada por outro aparelho) e devolve a config nova. */
export async function settleGraceLocal(h: SyncHost, cfg: SyncConfig, now: Date, settle: (local: { retentionDays: number; autoLockMinutes: number }) => { retentionDays: number; autoLockMinutes: number; retentionSeen: SyncConfig['retentionReductionSeen']; autoLockSeen: SyncConfig['autoLockIncreaseSeen'] }): Promise<SyncConfig> {
  if (!cfg.retentionReductionSeen && !cfg.autoLockIncreaseSeen) return cfg;
  if (h.settingsUnreadable()) return cfg;
  const settings = await h.settings();
  const r = settle(settings);
  const next: SyncConfig = { ...cfg };
  delete next.retentionReductionSeen;
  delete next.autoLockIncreaseSeen;
  if (r.retentionSeen) next.retentionReductionSeen = r.retentionSeen;
  if (r.autoLockSeen) next.autoLockIncreaseSeen = r.autoLockSeen;
  const changed = r.retentionDays !== settings.retentionDays || r.autoLockMinutes !== settings.autoLockMinutes;
  if (!changed && canonicalJson(next) === canonicalJson(cfg)) return cfg;
  const sealedCfg = await sealSyncConfig(h.dataKey, next);
  const sealedSettings = changed
    ? await sealRecord(h.dataKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, { ...settings, retentionDays: r.retentionDays, autoLockMinutes: r.autoLockMinutes })
    : undefined;
  await h.write(['meta'], (tx, add) => {
    add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
    if (sealedSettings) add(tx.objectStore('meta').put(sealedSettings, 'settings'));
  });
  if (changed) await h.afterApply();
  return next;
}

// ---------- ativação ----------

export interface ActivationReport {
  /** Encomendas que entram na sincronização. */
  packages: number;
  /** Encomendas que não puderam ser normalizadas e continuam só neste aparelho. */
  skipped: number;
}

/**
 * Liga a sincronização: normaliza o que já existe (formato estrito, `signatureHashes`), marca tudo como `dirty`
 * (rev 0) com `seenAt`/`closedSeenAt` dos registros que já existiam, e grava a configuração. Uma transação só.
 */
export async function activateLocal(h: SyncHost, cfg: SyncConfig, now: Date): Promise<ActivationReport> {
  if (h.settingsUnreadable()) throw new Error('settings');
  const nowIso = now.toISOString();
  const own = cfg.deviceId;
  const packages = await h.packages();
  const sigRecords = await h.db.getAll('signatures');
  const hashes: Record<string, string> = {};
  for (const r of sigRecords) {
    try {
      hashes[r.id] = toHex(await sha256(await decryptBytes(h.dataKey, r, sigContext(r.id))));
    } catch {
      // ilegível: a encomenda que a cita fica de fora
    }
  }
  const putPkgs: StoredRecord[] = [];
  const entries = new Map<string, SyncEntry>();
  const sigSeen = new Map<string, string>();
  let skipped = 0;
  let count = 0;
  const addEntry = async (kind: SyncKind, id: string, extra: Omit<SyncInfo, 'k' | 'id'> = {}): Promise<void> => {
    const rid = await ridHexOf(h.ridKey, kind, id);
    entries.set(rid, { rev: 0, dirty: true, gen: 1, info: await sealInfo(h.dataKey, rid, { k: kind, id, ...extra }) });
  };
  for (const p of packages) {
    const n = normalizePackageForSync(p, hashes);
    if (!n) {
      skipped++;
      continue;
    }
    count++;
    if (canonicalJson(n) !== canonicalJson(p)) putPkgs.push(await sealRecord(h.dataKey, n.id, pkgContext(n.id), n));
    await addEntry('pkg', n.id, n.status !== 'aguardando' && n.deliveredAt ? { closedSeenAt: n.deliveredAt } : {});
    for (const s of [n.signatureId, ...(n.extraSignatureIds ?? [])]) if (s && n.deliveredAt && !sigSeen.has(s)) sigSeen.set(s, n.deliveredAt);
  }
  for (const r of sigRecords) {
    if (hashes[r.id] === undefined) continue;
    await addEntry('sig', r.id, { seenAt: sigSeen.get(r.id) ?? nowIso });
  }
  const putContacts: StoredRecord[] = [];
  for (const c of pickLatestPerUnit(await h.contacts())) {
    const at = isoOrNull(c.updatedAt);
    if (at === null) continue;
    if (at !== c.updatedAt) putContacts.push(await sealRecord(h.dataKey, c.id, contactContext(c.id), { ...c, updatedAt: at }));
    await addEntry('contact', unitKey(normalizeBlock(c.block), normalizeUnit(c.unit)));
  }
  for (const [id, a] of await h.audits()) await addEntry('audit', id, { seenAt: a.at });

  // Ajustes do condomínio: formato estrito e uma identidade de versão (agora, deste aparelho).
  const s = await h.settings();
  const { unitList: _u, ...rest } = s;
  void _u;
  const norm = normalizeCondoFields(s);
  const nextSettings: Settings = { ...rest, ...norm, condoUpdatedAt: s.condoUpdatedAt ?? nowIso };
  if (nextSettings.unitList === undefined) delete nextSettings.unitList;
  const settingsChanged = condoFieldsChanged(s, nextSettings) || s.condoUpdatedAt === undefined;
  await addEntry('condo-settings', 'condo-settings');
  const sealedSettings = settingsChanged ? await sealRecord(h.dataKey, SETTINGS_CONTEXT, SETTINGS_CONTEXT, nextSettings) : undefined;
  const sealedCfg = await sealSyncConfig(h.dataKey, cfg);

  await h.write(['meta', 'sync', 'packages', 'contacts'], (tx, add) => {
    for (const r of putPkgs) add(tx.objectStore('packages').put(r));
    for (const r of putContacts) add(tx.objectStore('contacts').put(r));
    const meta = tx.objectStore('meta');
    if (sealedSettings) add(meta.put(sealedSettings, 'settings'));
    clearSyncMarkers(tx, add);
    add(meta.put(sealedCfg, 'sync-config'));
    const sync = tx.objectStore('sync');
    add(sync.clear());
    for (const [rid, e] of entries) add(sync.put(e, rid));
  });
  h.setSyncEnabled(true);
  await h.afterApply();
  return { packages: count, skipped };
}

// ---------- revisão da entrada com dados (ID-038) ----------

export interface JoinOutgoing {
  packages: number;
  signatures: number;
  phones: number;
}

/** O que este aparelho enviaria na aprovação (tudo o que há aqui agora). Só lê. */
export async function previewOutgoing(h: SyncHost): Promise<JoinOutgoing> {
  let phones = 0;
  for (const c of pickLatestPerUnit(await h.contacts())) phones += c.entries.length;
  return { packages: (await h.packages()).length, signatures: (await h.db.getAllKeys('signatures')).length, phones };
}

// ---------- limpeza ----------

/** Apaga a sincronização (entradas, config, auditoria, quarentenas). Os dados do aparelho ficam. */
export async function clearLocalSync(h: SyncHost, opts: { removed?: RemovedNotice; renewMaster?: boolean } = {}): Promise<void> {
  await h.write(['meta', 'sync'], (tx, add) => {
    clearSyncData(tx, add);
    const meta = tx.objectStore('meta');
    if (opts.removed) add(meta.put(opts.removed, 'sync-removed'));
    else add(meta.delete('sync-removed'));
    if (opts.renewMaster) add(meta.put({ pending: true }, 'master-renewal'));
    // Saída ou remoção confirmada: M′ de uma troca de chave pendente não serve a mais nada (ID-040).
    if (opts.removed || opts.renewMaster) add(meta.delete('pending-rotation'));
  });
  h.setSyncEnabled(false);
}

// ---------- rotação da chave (ID-040) ----------

/**
 * Entradas do store `sync` para a chave nova: o rid é um HMAC com a chave de ids, então muda com M′. Abre a `info` com a
 * chave antiga, calcula o rid novo e regrava a `info` com a chave de dados nova. Mantém `tomb` e `rejected` e o que a `info`
 * guarda (`seenAt`, `closedSeenAt`, `purgedAt`, exclusão de telefone). Tudo volta a ser enviado: `rev: 0`, `dirty`, `gen` + 1, sem
 * `sent`/`sentRev`. Entrada cuja `info` não abre não tem como ser remapeada e fica de fora (o resync a recria pelos dados locais).
 */
export async function remapSyncEntries(db: Db, oldDataKey: CryptoKey, next: Required<VaultKeys>): Promise<Map<string, SyncEntry>> {
  const [keys, values] = await Promise.all([db.getAllKeys('sync'), db.getAll('sync')]);
  const out = new Map<string, SyncEntry>();
  for (const [i, oldRid] of keys.entries()) {
    const e = values[i]!;
    const info = await openInfo(oldDataKey, oldRid, e);
    if (!info) continue;
    const rid = await ridHexOf(next.rid, info.k, info.id);
    out.set(rid, {
      rev: 0,
      dirty: true,
      gen: (e.gen ?? 0) + 1,
      ...(e.rejected && { rejected: true as const }),
      ...(e.tomb && { tomb: true as const }),
      info: await sealInfo(next.data, rid, info),
    });
  }
  return out;
}

// ---------- resync ----------

/**
 * Prepara o resync completo (4.7, passo 1): zera as revs mantendo `dirty`, `info` e `tomb`; o conteúdo já
 * enviado deixa de contar como enviado; cursor 0. Nada é apagado.
 */
export async function prepareResync(h: SyncHost, cfg: SyncConfig, patch: Partial<SyncConfig> = {}): Promise<SyncConfig> {
  const next: SyncConfig = { ...cfg, ...patch, cursor: 0, resync: true };
  const sealedCfg = await sealSyncConfig(h.dataKey, next);
  const entries = await loadEntries(h);
  await h.write(['meta', 'sync'], (tx, add) => {
    add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
    const sync = tx.objectStore('sync');
    for (const [rid, e] of entries) {
      const { sent: _s, sentRev: _sr, ...rest } = e;
      void _s;
      void _sr;
      add(sync.put({ ...rest, rev: 0 }, rid)); // `rejected` fica: só uma edição local volta a enviar
    }
  });
  return next;
}

/**
 * Reconciliação (4.7, passo 2): depois de baixar tudo com `full=1`, o que existe aqui e não veio do servidor só
 * sai se já expirou pela retenção efetiva; o resto volta ao servidor (dirty, rev 0). Ausência sozinha nunca apaga.
 * Fecha o resync gravando epoch e cursor novos.
 */
export async function finishResync(
  h: SyncHost,
  cfg: SyncConfig,
  args: { serverRids: ReadonlySet<string>; epoch: string; cursor: number; now: Date },
): Promise<{ cfg: SyncConfig; removed: number; resent: number }> {
  const { now } = args;
  const settings = await h.settings();
  const entries = await loadEntries(h);
  const pkgs = await h.packages();
  const items: { item: LocalItem; kind: SyncKind; id: string }[] = [];
  const seenOf = async (kind: SyncKind, id: string): Promise<SyncInfo | null> => {
    const rid = await ridHexOf(h.ridKey, kind, id);
    return openInfo(h.dataKey, rid, entries.get(rid));
  };
  for (const p of pkgs) {
    const c = (await seenOf('pkg', p.id))?.closedSeenAt;
    items.push({ kind: 'pkg', id: p.id, item: { kind: 'pkg', record: p, ...(c !== undefined && { closedSeenAt: c }) } });
  }
  for (const id of await h.db.getAllKeys('signatures')) {
    const s = (await seenOf('sig', id))?.seenAt;
    items.push({ kind: 'sig', id, item: { kind: 'sig', id, ...(s !== undefined && { seenAt: s }) } });
  }
  for (const [id, record] of await h.audits()) {
    const s = (await seenOf('audit', id))?.seenAt;
    items.push({ kind: 'audit', id, item: { kind: 'audit', id, record, ...(s !== undefined && { seenAt: s }) } });
  }
  for (const c of pickLatestPerUnit(await h.contacts())) {
    const id = unitKey(c.block, c.unit);
    items.push({ kind: 'contact', id, item: { kind: 'contact', id } });
  }
  items.push({ kind: 'condo-settings', id: 'condo-settings', item: { kind: 'condo-settings', id: 'condo-settings' } });

  const serverKeys = new Set<string>();
  const ridByKey = new Map<string, string>();
  for (const it of items) {
    const rid = await ridHexOf(h.ridKey, it.kind, it.id);
    ridByKey.set(syncKey(it.kind, it.id), rid);
    if (args.serverRids.has(rid)) serverKeys.add(syncKey(it.kind, it.id));
  }
  const r = reconcile(items.map((i) => i.item), serverKeys, settings.retentionDays, now);

  const delRecords: { store: 'packages' | 'signatures'; id: string }[] = [];
  const delAudits: string[] = [];
  const entryPuts = new Map<string, SyncEntry>();
  for (const key of r.remove) {
    const it = items.find((i) => syncKey(i.kind, i.id) === key)!;
    if (it.kind === 'pkg') delRecords.push({ store: 'packages', id: it.id });
    else if (it.kind === 'sig') delRecords.push({ store: 'signatures', id: it.id });
    else if (it.kind === 'audit') delAudits.push(it.id);
  }
  for (const key of r.resend) {
    const it = items.find((i) => syncKey(i.kind, i.id) === key)!;
    const rid = ridByKey.get(key)!;
    const cur = entries.get(rid);
    entryPuts.set(rid, {
      rev: 0,
      dirty: true,
      gen: (cur?.gen ?? 0) + 1,
      ...(cur?.rejected && { rejected: true as const }),
      ...(cur?.susRev !== undefined && { susRev: cur.susRev }),
      info: cur?.info ?? (await sealInfo(h.dataKey, rid, { k: it.kind, id: it.id })),
    });
  }
  const next: SyncConfig = { ...cfg, epoch: args.epoch, cursor: args.cursor };
  delete next.resync;
  const sealedCfg = await sealSyncConfig(h.dataKey, next);
  await h.write(['meta', 'sync', 'packages', 'signatures'], (tx, add) => {
    for (const d of delRecords) add(tx.objectStore(d.store).delete(d.id));
    for (const a of delAudits) add(tx.objectStore('meta').delete(auditKey(a)));
    add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
    const sync = tx.objectStore('sync');
    for (const [rid, e] of entryPuts) add(sync.put(e, rid));
  });
  if (delRecords.length > 0) await h.afterApply();
  return { cfg: next, removed: r.remove.length, resent: r.resend.length };
}

/**
 * Esquece ids expurgados há mais que a retenção + 90 dias: o servidor apaga o tombstone em 90 dias, e uma cópia viva
 * velha ainda pode voltar de um aparelho atrasado enquanto a retenção dele não acabou.
 */
export async function pruneTombMemory(h: SyncHost, now: Date): Promise<number> {
  const retention = Math.max(MIN_SYNC_RETENTION_DAYS, (await h.settings()).retentionDays);
  const entries = await loadEntries(h);
  const drop: string[] = [];
  for (const [rid, e] of entries) {
    if (!e.tomb || e.dirty) continue;
    const info = await openInfo(h.dataKey, rid, e);
    const t = info?.purgedAt ? Date.parse(info.purgedAt) : NaN;
    if (Number.isFinite(t) && now.getTime() - t > (retention + PURGE_MEMORY_DAYS) * DAY_MS) drop.push(rid);
  }
  if (drop.length === 0) return 0;
  await h.write(['meta', 'sync'], (tx, add) => {
    for (const rid of drop) add(tx.objectStore('sync').delete(rid));
  });
  return drop.length;
}

