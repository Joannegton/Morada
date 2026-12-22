import { fromHex } from '../crypto/keys';
import { openEnvelope } from '../crypto/envelope';
import {
  SyncAbortedError,
  SyncApiError,
  SyncAuthError,
  SyncKeyMismatchError,
  SyncPayloadTooLargeError,
  SyncRateLimitedError,
  SyncResyncRequiredError,
  SyncTransientError,
} from '../errors';
import { fromBase64, toBase64Url } from '../domain/base64url';
import type { SyncConfig, Suspension } from '../domain/sync-config';
import { settleGrace } from '../domain/sync-apply';
import type { SyncItem } from '../domain/sync-envelope';
import { backoffMs, decideAuth, planBatches, retriesAutomatically, type SyncStatus } from '../domain/sync-status';
import type { PullChange } from '../domain/sync-wire';
import { unitLabel } from '../domain/packages';
import { withSyncLock } from './coordination';
import type { Session } from './session';
import type { SyncHost } from './sync-host';
import { applyChanges, clearLocalSync, finishResync, loadEntries, prepareResync, pruneTombMemory, settleGraceLocal, type DecodedChange } from './sync-local';
import { ackPush, collectPush, type PendingPush } from './sync-push';
import { probeRotationRaw } from './sync-rotation';
import { hasPendingRotation, readPendingRotation, readSyncConfig, sealSyncConfig } from './sync-store';
import type { SyncTransport } from './sync-transport';

/**
 * Motor de sincronização (docs/arquitetura-sync.md, seção 4): puxa, aplica com merge, envia o que mudou aqui.
 * Nunca apaga dado por ausência, por 401/403, por 410 ou por `key_mismatch`; a única saída de dado é a regra
 * `reconcile`/tombstone do domínio. Uma aba por vez (trava `portaria-sync`).
 */

const MAX_ROUNDS = 5;
const MAX_RESYNCS = 2;
const PULL_LIMIT = 500;

export interface SyncEngineOptions {
  transport: SyncTransport;
  /** Origem do transporte; a config só vale se bater (nada vai para outra origem). */
  origin: string;
  now?: () => Date;
  /** Avisa as outras abas que os dados mudaram (elas só recarregam). */
  announce?: () => void;
  /** Tetos da prévia da entrada com dados (testes baixam os limites). Padrão: 200 mil encomendas e 10 mil páginas. */
  reviewLimits?: { packages?: number; pages?: number };
}

export interface SyncEngine {
  status(): SyncStatus;
  subscribe(cb: () => void): () => void;
  /** Roda um ciclo. `manual` ignora o recuo e tenta de novo suspensões que não são automáticas. */
  syncNow(opts?: { manual?: boolean }): Promise<'done' | 'busy'>;
  /** Atualiza o estado mostrado (config, pendentes) sem falar com a rede. */
  refreshStatus(): Promise<void>;
  /** Milissegundos até a próxima tentativa permitida (0 = já). */
  waitMs(): number;
  dispose(): void;
}

/** Sinais internos do ciclo. */
class ResyncSignal extends Error {}
class StopCycle extends Error {}
/** O servidor trocou de epoch repetidas vezes no mesmo ciclo: não é um servidor confiável agora. */
class ResyncLoopError extends SyncTransientError {
  constructor() {
    super('O servidor mudou várias vezes durante a sincronização.');
    this.name = 'ResyncLoopError';
  }
}
const MAX_EPOCH_SWAPS = 2;
const APPLY_CHUNK = 100;

/** A configuração em que a requisição foi feita ainda é a mesma? Senão a resposta é velha e não se aplica. */
const sameRequest = (a: SyncConfig, b: SyncConfig): boolean =>
  a.condoId === b.condoId && a.deviceId === b.deviceId && a.epoch === b.epoch && a.cursor === b.cursor && (a.resync === true) === (b.resync === true);
const assertSameRequest = (a: SyncConfig, b: SyncConfig): void => {
  if (!sameRequest(a, b)) throw new StopCycle();
};

export function createSyncEngine(session: Session, options: SyncEngineOptions): SyncEngine {
  const { transport, origin } = options;
  const now = options.now ?? (() => new Date());
  const listeners = new Set<() => void>();
  let status: SyncStatus = { state: 'idle', pending: 0, suspicious: 0 };
  let running: Promise<'done' | 'busy'> | null = null;
  let failures = 0;
  let nextAt = 0;
  let disposed = false;
  transport.resume();

  const emit = (): void => {
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // ouvinte quebrado não derruba o motor
      }
    }
  };
  const setStatus = (patch: Partial<SyncStatus>): void => {
    status = { ...status, ...patch };
    emit();
  };

  const step = <T>(fn: (h: SyncHost, cfg: SyncConfig) => Promise<T>): Promise<T> =>
    session.runSync(async (h) => {
      const cfg = await readSyncConfig(h.db, h.dataKey);
      if (!cfg) throw new StopCycle();
      return fn(h, cfg);
    });

  const alive = (): void => {
    if (disposed || session.isDisposed) throw new SyncAbortedError();
  };

  async function pendingCount(h: SyncHost): Promise<number> {
    let n = 0;
    for (const e of (await loadEntries(h)).values()) if (e.dirty && !e.rejected) n++;
    return n;
  }

  async function snapshot(): Promise<void> {
    const snap = await session.runSync(async (h) => {
      const cfg = await readSyncConfig(h.db, h.dataKey);
      if (!cfg) return null;
      const settings = await h.settings();
      const settled = settleGrace(settings, cfg.retentionReductionSeen, cfg.autoLockIncreaseSeen, now());
      return { cfg, pending: await pendingCount(h), inGrace: settled.inGrace, rotation: await hasPendingRotation(h.db) };
    });
    if (!snap) {
      status = { state: 'off', pending: 0, suspicious: 0 };
    } else {
      const { cfg } = snap;
      status = {
        ...status,
        state: cfg.suspension ? 'suspended' : status.state === 'suspended' || status.state === 'off' ? 'idle' : status.state,
        pending: snap.pending,
        suspicious: cfg.suspicious,
        refused: cfg.refused ?? 0,
        ...(cfg.lastSyncAt !== undefined && { lastSyncAt: cfg.lastSyncAt }),
        retentionInGrace: snap.inGrace,
      };
      if (cfg.suspension) status.suspension = cfg.suspension;
      else delete status.suspension;
      if (snap.rotation) status.rotationPending = true;
      else {
        delete status.rotationPending;
        delete status.rotationApplied;
      }
    }
    emit();
  }

  const writeCfg = (h: SyncHost, cfg: SyncConfig, patch: Partial<SyncConfig>, drop: (keyof SyncConfig)[] = []): Promise<SyncConfig> => {
    const next: SyncConfig = { ...cfg, ...patch };
    for (const k of drop) delete next[k];
    return sealSyncConfig(h.dataKey, next).then(async (sealed) => {
      await h.write(['meta'], (tx, add) => {
        add(tx.objectStore('meta').put(sealed, 'sync-config'));
      });
      return next;
    });
  };

  const credsOf = (cfg: SyncConfig) => ({ token: cfg.token, keyId: toBase64Url(session.syncKeys().keyId) });

  async function decode(cfg: SyncConfig, changes: readonly { rid: string; rev: number; blob: string }[]): Promise<DecodedChange[]> {
    const keys = session.syncKeys();
    const out: DecodedChange[] = [];
    for (const c of changes) {
      alive();
      const rid = fromHex(c.rid);
      const blob = fromBase64(c.blob);
      let item: SyncItem | null = null;
      if (rid && blob) {
        const r = await openEnvelope(keys.data, keys.rid, cfg.condoId, rid, blob);
        if (r.ok) item = r.item;
      }
      out.push({ rid: c.rid, rev: c.rev, item });
    }
    return out;
  }

  async function suspend(reason: Suspension['reason']): Promise<never> {
    await step(async (h, cfg) => {
      const since = cfg.suspension?.reason === reason ? cfg.suspension.since : now().toISOString();
      await writeCfg(h, cfg, { suspension: { reason, since } });
    });
    throw new StopCycle();
  }

  // ---------- pull ----------

  async function pullAll(state: { resyncRids: Set<string> | null; epoch: string | null; swaps: number }): Promise<boolean> {
    let changedLocal = false;
    for (let page = 0; page < 10_000; page++) {
      alive();
      let cfg = await step(async (_h, c) => c);
      if (cfg.resync && state.resyncRids === null) {
        if (cfg.cursor !== 0) cfg = await step((h, c) => prepareResync(h, c));
        state.resyncRids = new Set();
      }
      const resync = cfg.resync === true;
      const res = await transport.pull(credsOf(cfg), { since: cfg.cursor, limit: PULL_LIMIT, full: resync });
      alive();
      if (res.jseq !== null && res.jseq < cfg.jseq) return suspend('jseq');
      if (!resync && (res.epoch !== cfg.epoch || res.head < cfg.cursor)) throw new ResyncSignal();
      if (resync) {
        if (state.epoch !== null && state.epoch !== res.epoch) {
          if (++state.swaps > MAX_EPOCH_SWAPS) throw new ResyncLoopError();
          state.resyncRids = new Set();
          state.epoch = res.epoch;
          await step((h, c) => prepareResync(h, c));
          continue;
        }
        state.epoch = res.epoch;
      }
      const decoded = await decode(cfg, res.changes as PullChange[]);
      alive();
      if (resync) for (const c of res.changes) state.resyncRids!.add(c.rid);
      // Em lotes pequenos, para não segurar a trava de escrita por muito tempo; o cursor só avança no último.
      for (let at = 0; at < Math.max(decoded.length, 1); at += APPLY_CHUNK) {
        const last = at + APPLY_CHUNK >= decoded.length;
        const part = decoded.slice(at, at + APPLY_CHUNK);
        const out = await step(async (h, c) => {
          assertSameRequest(cfg, c); // página velha (recadastro, Sair ou outro ciclo no meio): descarta
          let cur = c;
          if (cur.suspension && cur.suspension.reason !== 'restore') cur = await writeCfg(h, cur, {}, ['suspension']);
          return applyChanges(h, cur, part, { now: now(), ...(last && { cursor: res.next }), jseq: last ? res.jseq : null });
        });
        changedLocal ||= out.changedLocal;
      }
      if (!res.hasMore) break;
    }
    return changedLocal;
  }

  async function finishIfResync(state: { resyncRids: Set<string> | null; epoch: string | null }): Promise<void> {
    if (state.resyncRids === null || state.epoch === null) return;
    const rids = state.resyncRids;
    const epoch = state.epoch;
    const r = await step(async (h, c) => {
      if (!c.resync) return null;
      return finishResync(h, c, { serverRids: rids, epoch, cursor: c.cursor, now: now() });
    });
    state.resyncRids = null;
    state.epoch = null;
    if (r && r.resent > 0) setStatus({ resending: r.resent });
    else setStatus({ resending: 0 });
  }

  // ---------- revisão da entrada com dados (ID-038) ----------

  /**
   * Pull SÓ para a prévia: decifra e valida cada página em memória, acumula as contagens e grava apenas o resumo (cifrado,
   * na configuração). Nada do condomínio entra no cofre e o cursor não avança: quem aprova refaz o pull completo.
   */
  async function reviewPull(): Promise<void> {
    const cfg = await step(async (_h, c) => c);
    if (!cfg.joinReview) return;
    const pkgs = new Set<string>();
    const units = new Set<string>();
    let retentionDays = 0;
    let hasUnitList = false;
    let since = 0;
    const maxPkgs = options.reviewLimits?.packages ?? 200_000;
    const maxPages = options.reviewLimits?.pages ?? 10_000;
    let complete = false;
    let capped = false;
    for (let page = 0; page < maxPages; page++) {
      alive();
      const res = await transport.pull(credsOf(cfg), { since, limit: PULL_LIMIT, full: true });
      alive();
      if (res.jseq !== null && res.jseq < cfg.jseq) return suspend('jseq');
      for (const d of await decode(cfg, res.changes as PullChange[])) {
        const it = d.item;
        if (it?.kind === 'pkg') {
          if (pkgs.size >= maxPkgs && !pkgs.has(it.id)) {
            capped = true;
            continue;
          }
          pkgs.add(it.id);
          units.add(unitLabel(it.body));
        } else if (it?.kind === 'condo-settings') {
          retentionDays = it.body.retentionDays;
          hasUnitList = (it.body.unitList?.length ?? 0) > 0;
        }
      }
      if (capped) break;
      if (!res.hasMore) {
        complete = true;
        break;
      }
      since = res.next;
    }
    const sorted = [...units].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
    const shown = sorted.slice(0, 12).concat(sorted.length > 12 ? [`e mais ${sorted.length - 12}`] : []);
    await step(async (h, c) => {
      assertSameRequest(cfg, c);
      if (!c.joinReview) return;
      await writeCfg(h, c, { joinReview: { retentionDays: c.joinReview.retentionDays, preview: { packages: pkgs.size, units: shown, retentionDays: retentionDays || c.joinReview.retentionDays, hasUnitList, ...(!complete && { incomplete: true as const }) } } });
    });
  }

  // ---------- push ----------

  async function pushBatch(batch: PendingPush[], flags: { conflicts: boolean; changedLocal: boolean }): Promise<void> {
    alive();
    const cfg = await step(async (_h, c) => c);
    let res;
    try {
      res = await transport.push(
        credsOf(cfg),
        batch.map((p) => ({ rid: p.rid, baseRev: p.baseRev, blob: p.blob, ...(p.deleted && { deleted: true }) })),
      );
    } catch (e) {
      if (!(e instanceof SyncPayloadTooLargeError)) throw e;
      if (batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        await pushBatch(batch.slice(0, mid), flags);
        await pushBatch(batch.slice(mid), flags);
        return;
      }
      // Um item sozinho grande demais: fica só neste aparelho (conta como recusado).
      await step((h, c) => ackPush(h, c, batch, [{ rid: batch[0]!.rid, status: 'rejected', reason: 'too_large' }], null));
      return;
    }
    alive();
    if (res.jseq !== null && res.jseq < cfg.jseq) return void (await suspend('jseq'));
    if (res.epoch !== cfg.epoch) throw new ResyncSignal();
    const ack = await step((h, c) => {
      assertSameRequest(cfg, c);
      return ackPush(h, c, batch, res.results, res.jseq);
    });
    if (ack.lostOnServer) throw new ResyncSignal();
    if (ack.conflicts.length > 0) {
      flags.conflicts = true;
      const decoded = await decode(
        cfg,
        ack.conflicts.map((c) => ({ rid: c.pending.rid, rev: c.current.rev, blob: c.current.blob })),
      );
      alive();
      const out = await step((h, c) => {
        assertSameRequest(cfg, c);
        return applyChanges(h, c, decoded, { now: now() });
      });
      flags.changedLocal ||= out.changedLocal;
    }
  }

  async function pushAll(): Promise<boolean> {
    const flags = { conflicts: false, changedLocal: false };
    for (let round = 0; round < MAX_ROUNDS; round++) {
      alive();
      flags.conflicts = false;
      const { items } = await step((h, c) => collectPush(h, c));
      if (items.length === 0) break;
      for (const batch of planBatches(items.map((i) => ({ rid: i.rid, baseRev: i.baseRev, blob: i.blob, deleted: i.deleted }))).map((b) => {
        const set = new Set(b.map((x) => x.rid));
        return items.filter((i) => set.has(i.rid));
      })) {
        await pushBatch(batch, flags);
      }
      if (!flags.conflicts) break;
    }
    return flags.changedLocal;
  }

  // ---------- 401/403 e outras falhas ----------

  async function onAuth(e: SyncAuthError): Promise<void> {
    await step(async (h, cfg) => {
      const d = decideAuth(cfg.suspension, { status: e.status, code: e.code as 'unauthorized' | 'revoked' | 'pending', reason: e.reason, on: e.on }, now());
      if (d.action === 'suspend') {
        await writeCfg(h, cfg, { suspension: d.suspension });
      } else {
        // Confirmado: a configuração sai, os dados ficam. O M novo vem no próximo desbloqueio (precisa do PIN).
        await clearLocalSync(h, { removed: { reason: e.reason, on: e.on, code: e.code as 'unauthorized' | 'revoked' | 'pending' }, renewMaster: true });
      }
    });
  }

  async function cycle(manual: boolean): Promise<void> {
    const cfg = await step(async (_h, c) => c).catch((e: unknown) => {
      if (e instanceof StopCycle) return null;
      throw e;
    });
    if (!cfg) {
      setStatus({ state: 'off' });
      return;
    }
    if (cfg.apiOrigin !== origin) {
      setStatus({ state: 'error' });
      return;
    }
    if (cfg.suspension) {
      if (cfg.suspension.reason === 'restore') {
        await snapshot();
        return;
      }
      if (!manual && !retriesAutomatically(cfg.suspension)) {
        await snapshot();
        return;
      }
    }
    // Troca de chave preparada (ID-040): nem pull nem push. Só a consulta ao servidor, que também deixa o 401/403 passar pelo
    // fluxo 3.8 (o aparelho removido nunca fica com M′ para sempre). Quem conclui é a tela, com o PIN.
    if (await step((h) => hasPendingRotation(h.db))) {
      const rotation = await step((h) => readPendingRotation(h.db));
      const applied = rotation ? (await probeRotationRaw(transport, cfg.token, rotation.rotationId)).kind === 'applied' : false;
      if (applied) status.rotationApplied = true;
      else delete status.rotationApplied;
      setStatus({ state: 'idle' });
      await snapshot();
      return;
    }
    setStatus({ state: 'syncing', resending: 0 });
    await step((h, c) => settleGraceLocal(h, c, now(), (l) => settleGrace(l, c.retentionReductionSeen, c.autoLockIncreaseSeen, now())));
    let changed = false;
    // Entrada com dados em revisão: só a prévia em memória; nada é aplicado, reconciliado nem enviado.
    for (let resyncs = 0; cfg.joinReview === undefined; resyncs++) {
      const state = { resyncRids: null as Set<string> | null, epoch: null as string | null, swaps: 0 };
      try {
        changed = (await pullAll(state)) || changed;
        await finishIfResync(state);
        changed = (await pushAll()) || changed;
        break;
      } catch (e) {
        if (e instanceof ResyncSignal || e instanceof SyncResyncRequiredError) {
          if (resyncs >= MAX_RESYNCS) throw new ResyncLoopError();
          await step((h, c) => prepareResync(h, c));
          continue;
        }
        throw e;
      }
    }
    if (cfg.joinReview) await reviewPull();
    await step(async (h, c) => {
      await pruneTombMemory(h, now());
      // A flag da aprovação só some depois de um ciclo que começou SEM revisão (que aplicou o pull de verdade).
      await writeCfg(h, c, { lastSyncAt: now().toISOString() }, cfg.joinReview ? [] : ['joinKeepUnitList']);
    });
    if (changed) options.announce?.();
  }

  async function run(manual: boolean): Promise<'done' | 'busy'> {
    if (disposed || session.isDisposed) return 'done';
    try {
      const done = await withSyncLock(() => cycle(manual));
      if (done === null) return 'busy'; // outra aba sincroniza; quem chamou tenta de novo daqui a pouco
      failures = 0;
      nextAt = 0;
      delete status.error;
      await snapshot();
      if (status.state === 'syncing') setStatus({ state: 'idle' });
      return 'done';
    } catch (e) {
      if (e instanceof StopCycle) {
        await snapshot().catch(() => undefined);
        return 'done';
      }
      if (e instanceof SyncAbortedError || disposed || session.isDisposed) return 'done';
      if (e instanceof SyncAuthError) {
        await onAuth(e).catch(() => undefined);
        await snapshot().catch(() => undefined);
        return 'done';
      }
      if (e instanceof SyncKeyMismatchError) {
        const epoch = await step(async (_h, c) => c.epoch).catch(() => null);
        await suspend(epoch !== null && epoch !== e.epoch ? 'key-mismatch-epoch' : 'key-mismatch').catch(() => undefined);
        await snapshot().catch(() => undefined);
        return 'done';
      }
      failures++;
      nextAt = now().getTime() + (e instanceof SyncRateLimitedError ? e.retryAfterSec * 1000 : backoffMs(failures));
      const loop = e instanceof ResyncLoopError;
      const offline = e instanceof SyncTransientError && !loop;
      await snapshot().catch(() => undefined);
      if (loop) status.error = 'resync-loop';
      else delete status.error;
      setStatus({ state: offline ? 'offline' : 'error' });
      return 'done';
    }
  }

  return {
    status: () => status,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    syncNow(opts = {}) {
      const manual = opts.manual === true;
      if (!manual && now().getTime() < nextAt) return Promise.resolve('done');
      if (running) return running;
      running = run(manual).finally(() => {
        running = null;
      });
      return running;
    },
    refreshStatus: snapshot,
    waitMs: () => Math.max(0, nextAt - now().getTime()),
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}

