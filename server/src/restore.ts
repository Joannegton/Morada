import { constants } from 'node:fs';
import { copyFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { wipeCondoData } from './condo.ts';
import type { Db, Queryable } from './db.ts';
import { revokeDevice, type RevokeReason } from './devices.ts';
import { Journal, journaled, restorePendingPath, verifyJournalText, type JournalEntry } from './journal.ts';
import { lockCondo } from './limits.ts';
import { decodeB64, isUuid, safeEqual, toBuffer } from './util.ts';

/**
 * Restauração (docs/arquitetura-sync.md, 4.2 e 6.7): depois do `pg_restore`, reaplica o diário de segurança por cima do
 * banco restaurado e troca o `epoch`. Roda com a API parada (quem chama toma o advisory lock do escritor do diário).
 *
 *   modo `journal`: reaplica o diário vivo, condomínio a condomínio;
 *   modo `none`:    "modo sem diário": revoga tudo (`reason=restore`) e apaga o código de recuperação.
 *
 * Um condomínio com `intent` de `recovery-*`/`key-id` sem `commit` cai no modo sem diário sozinho.
 */
export type RestoreMode = 'journal' | 'none';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const REASONS: readonly RevokeReason[] = ['revoked', 'key-rotated', 'left', 'pairing-rejected', 'pairing-expired', 'restore'];

interface Revocation {
  hash: Buffer;
  reason: RevokeReason;
  on: string;
}
type RecoveryStep = { set: true; hash: string; blob: Buffer } | { set: false; hash: string };

export interface CondoPlan {
  /** `token-revoked`: vale já com o `intent` (revogar a mais é sempre seguro). */
  revocations: Revocation[];
  /** `recovery-set`/`recovery-retired` com `commit`, na ordem do `seq`. */
  recovery: RecoveryStep[];
  /** Último `key-id` com `commit`. */
  keyId: { keyId: Buffer; rotationId: string | null } | null;
  /** `intent` de `recovery-*`/`key-id` sem `commit` (ou evento que não deu para ler): estado incerto. */
  uncertain: boolean;
}

/** Agrupa os eventos por condomínio. Pura: sem banco nem arquivo. */
export function analyzeJournal(entries: readonly JournalEntry[]): Map<string, CondoPlan> {
  const committed = new Set(entries.filter((e) => e.phase === 'commit').map((e) => e.tx));
  const plans = new Map<string, CondoPlan>();
  for (const e of entries) {
    if (e.phase !== 'intent' || !isUuid(e.condo)) continue;
    let p = plans.get(e.condo);
    if (!p) plans.set(e.condo, (p = { revocations: [], recovery: [], keyId: null, uncertain: false }));
    const done = committed.has(e.tx);
    if (e.t === 'token-revoked') {
      if (typeof e.hash === 'string' && HEX64.test(e.hash) && REASONS.includes(e.reason as RevokeReason) && typeof e.on === 'string' && DATE.test(e.on)) {
        p.revocations.push({ hash: Buffer.from(e.hash, 'hex'), reason: e.reason as RevokeReason, on: e.on });
      } else p.uncertain = true;
    } else if (!done) {
      p.uncertain = true; // recovery-* / key-id (ou tipo desconhecido) sem commit
    } else if (e.t === 'recovery-set') {
      const blob = decodeB64(e.blob, { min: 1, max: 512 });
      if (typeof e.hash === 'string' && HEX64.test(e.hash) && blob) p.recovery.push({ set: true, hash: e.hash, blob });
      else p.uncertain = true;
    } else if (e.t === 'recovery-retired') {
      if (typeof e.hash === 'string' && HEX64.test(e.hash)) p.recovery.push({ set: false, hash: e.hash });
      else p.uncertain = true;
    } else if (e.t === 'key-id') {
      if (typeof e.keyId === 'string' && HEX32.test(e.keyId) && (e.rotationId === undefined || isUuid(e.rotationId))) {
        p.keyId = { keyId: Buffer.from(e.keyId, 'hex'), rotationId: (e.rotationId as string | undefined) ?? null };
      } else p.uncertain = true;
    } else p.uncertain = true;
  }
  return plans;
}

/** Estado final do código de recuperação: o último `recovery-set` que não foi aposentado depois; `null` se não sobrar nenhum. */
export function finalRecovery(steps: readonly RecoveryStep[]): { hash: string; blob: Buffer } | null {
  let active: { hash: string; blob: Buffer }[] = [];
  for (const s of steps) {
    if (s.set) active.push({ hash: s.hash, blob: s.blob });
    else active = active.filter((a) => a.hash !== s.hash);
  }
  return active.at(-1) ?? null;
}

export interface ChainReport {
  ok: boolean;
  lines: number;
  /** Último `seq` da parte íntegra (0 = diário vazio). */
  lastSeq: number;
  /** Data da última gravação do arquivo (as linhas não levam data; só `token-revoked` leva `on`). */
  fileDate: string | null;
  /** `on` do último `token-revoked` da parte íntegra. */
  lastRevokedOn: string | null;
  brokenLine?: number;
  error?: string;
  /** Bytes de uma última linha incompleta, ignorados (queda no meio da escrita ou cópia no meio de uma gravação). */
  incompleteTailBytes: number;
}

interface ReadJournal {
  report: ChainReport;
  entries: JournalEntry[];
  validBytes: number;
  exists: boolean;
}

async function readJournal(path: string): Promise<ReadJournal> {
  let raw = '';
  let exists = true;
  let fileDate: string | null = null;
  try {
    raw = await readFile(path, 'utf8');
    fileDate = (await stat(path)).mtime.toISOString().slice(0, 10);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    exists = false;
  }
  const keep = raw === '' || raw.endsWith('\n') ? raw.length : raw.lastIndexOf('\n') + 1;
  const text = raw.slice(0, keep);
  const check = verifyJournalText(text);
  const revoked = check.entries.filter((e) => e.t === 'token-revoked' && typeof e.on === 'string' && DATE.test(e.on));
  return {
    exists,
    entries: check.entries,
    validBytes: check.validBytes,
    report: {
      ok: check.ok,
      lines: check.lines,
      lastSeq: check.lastSeq,
      fileDate,
      lastRevokedOn: (revoked.at(-1)?.on as string | undefined) ?? null,
      ...(check.brokenLine !== undefined ? { brokenLine: check.brokenLine } : {}),
      ...(check.error !== undefined ? { error: check.error } : {}),
      incompleteTailBytes: Buffer.byteLength(raw.slice(keep), 'utf8'),
    },
  };
}

/** Só confere a cadeia (sem banco): `restore.sh` usa antes de mexer em qualquer coisa. */
export async function checkJournal(path: string): Promise<ChainReport & { exists: boolean }> {
  const j = await readJournal(path);
  return { ...j.report, exists: j.exists };
}

export interface CondoReport {
  condoId: string;
  mode: RestoreMode;
  /** Por que um condomínio em modo `journal` caiu no modo sem diário. */
  fellBack?: 'uncommitted';
  revoked: number;
  recovery: 'kept' | 'set' | 'cleared';
  keyIdApplied: boolean;
  recordsWiped: boolean;
}

export interface RestoreReport {
  status: 'ok' | 'chain-broken' | 'journal-missing' | 'journal-older';
  chain: ChainReport;
  mode: RestoreMode;
  /** Cadeia quebrada com `mode: 'none'`: o arquivo foi copiado para este caminho e cortado no último `seq` válido. */
  quarantine?: string;
  condos: CondoReport[];
  /** `journal-older`: o `seq` que o dump já conhecia (`journal_state`). */
  dumpSeq?: number;
}

async function applyRevocations(tx: Queryable, condoId: string, plan: CondoPlan): Promise<number> {
  let n = 0;
  for (const r of plan.revocations) {
    const { rows } = await tx.query<{ id: string }>(
      `UPDATE devices SET revoked_on = $3::date, revoked_reason = $4
        WHERE token_hash = $1 AND condo_id = $2 AND revoked_on IS NULL RETURNING id`,
      [r.hash, condoId, r.on, r.reason],
    );
    for (const d of rows) {
      await tx.query('DELETE FROM pairings WHERE created_by = $1', [d.id]);
      n += 1;
    }
  }
  return n;
}

async function finishCondo(tx: Queryable, condoId: string): Promise<void> {
  await tx.query('UPDATE sync_condos SET epoch = gen_random_uuid() WHERE id = $1', [condoId]);
  await tx.query(`INSERT INTO security_events (condo_id, type, via_recovery) VALUES ($1, 'restore-applied', false)`, [condoId]);
}

async function applyFromJournal(db: Db, journal: Journal, condoId: string, plan: CondoPlan): Promise<CondoReport> {
  return journaled(journal, db, async (tx, emit) => {
    await lockCondo(tx, condoId);
    const report: CondoReport = { condoId, mode: 'journal', revoked: 0, recovery: 'kept', keyIdApplied: false, recordsWiped: false };
    report.revoked = await applyRevocations(tx, condoId, plan);
    if (plan.recovery.length > 0) {
      const fin = finalRecovery(plan.recovery);
      await tx.query('UPDATE sync_condos SET recovery_auth_hash = $2, recovery_blob = $3, recovery_reset_device = NULL WHERE id = $1', [
        condoId,
        fin ? Buffer.from(fin.hash, 'hex') : null,
        fin ? fin.blob : null,
      ]);
      report.recovery = fin ? 'set' : 'cleared';
    }
    if (plan.keyId) {
      const cur = await tx.query<{ key_id: Uint8Array }>('SELECT key_id FROM sync_condos WHERE id = $1', [condoId]);
      if (!safeEqual(toBuffer(cur.rows[0]!.key_id), plan.keyId.keyId)) {
        await wipeCondoData(tx, condoId); // records e pareamentos cifrados com a chave antiga; os aparelhos reenviam
        report.recordsWiped = true;
      }
      await tx.query('UPDATE sync_condos SET key_id = $2, last_rotation_id = $3 WHERE id = $1', [condoId, plan.keyId.keyId, plan.keyId.rotationId]);
      report.keyIdApplied = true;
    }
    // Os pareamentos do dump podem ter sido criados, usados ou apagados depois dele e embrulham M: nenhum vale. Quem os
    // reivindicou e ainda não recebeu o resultado ficaria pendente para sempre (contando no limite de adição): sai.
    await tx.query('DELETE FROM pairings WHERE condo_id = $1', [condoId]);
    const orphans = await tx.query<{ id: string; token_hash: Uint8Array }>(
      'SELECT id, token_hash FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL ORDER BY id FOR UPDATE',
      [condoId],
    );
    for (const target of orphans.rows) await revokeDevice(tx, emit, { condoId, actor: null, target, reason: 'pairing-expired' }); // fica no diário
    await finishCondo(tx, condoId);
    return report;
  });
}

/**
 * Modo sem diário de um condomínio: revoga todos os aparelhos (ativos e pendentes) com `reason=restore`, registrando
 * `token-revoked` no diário (intent antes do COMMIT, commit depois); apaga o código de recuperação, o `last_rotation_id`
 * (uma rotação de resultado desconhecido vale como não aplicada: `GET /v1/rotation/:id` dá 404) e os pareamentos.
 * Mesmo o que o diário já dizia (outro motivo) vira `restore`: o aparelho só suspende e pede o recadastro.
 * Os `records` ficam: o recadastro (`reenroll`) apaga se o `keyId` apresentado for outro.
 */
async function applyWithoutJournal(db: Db, journal: Journal, condoId: string): Promise<CondoReport> {
  return journaled(journal, db, async (tx, emit) => {
    await lockCondo(tx, condoId);
    const report: CondoReport = { condoId, mode: 'none', revoked: 0, recovery: 'cleared', keyIdApplied: false, recordsWiped: false };
    // Sem pareamentos, a revogação não deixa órfãos com outro motivo: todos saem com `restore`.
    await tx.query('DELETE FROM pairings WHERE condo_id = $1', [condoId]);
    const active = await tx.query<{ id: string; token_hash: Uint8Array }>(
      'SELECT id, token_hash FROM devices WHERE condo_id = $1 AND revoked_on IS NULL ORDER BY id FOR UPDATE',
      [condoId],
    );
    for (const target of active.rows) {
      if (await revokeDevice(tx, emit, { condoId, actor: null, target, reason: 'restore' })) report.revoked += 1;
    }
    const c = await tx.query<{ recovery_auth_hash: Uint8Array | null }>('SELECT recovery_auth_hash FROM sync_condos WHERE id = $1', [condoId]);
    const old = c.rows[0]?.recovery_auth_hash;
    if (old) emit({ t: 'recovery-retired', condo: condoId, hash: toBuffer(old).toString('hex') });
    await tx.query('UPDATE sync_condos SET recovery_auth_hash = NULL, recovery_blob = NULL, recovery_reset_device = NULL, last_rotation_id = NULL WHERE id = $1', [condoId]);
    await finishCondo(tx, condoId);
    return report;
  });
}

export interface RestoreOptions {
  mode: RestoreMode;
  /** Recebe só contagens e ids de condomínio (nunca hashes, blobs ou tokens). */
  log?: (line: string) => void;
}

/**
 * Reaplica o diário em `journalPath` sobre `db` (já restaurado do dump). Quem chama garante que a API está parada
 * e segura o advisory lock do escritor (`acquireWriterLock`).
 *
 * - Cadeia quebrada em modo `journal`: não mexe em nada e devolve `chain-broken` com o último `seq` válido.
 * - Cadeia quebrada em modo `none`: copia o arquivo (0600) para `<diário>.corrompido-seq<N>` e corta o original no
 *   último `seq` válido, para o diário voltar a abrir e o `seq` nunca regredir.
 * - Modo `journal` sem arquivo de diário: `journal-missing` (um diário apagado não pode passar por "sem eventos").
 */
export async function runRestore(db: Db, journalPath: string, opts: RestoreOptions): Promise<RestoreReport> {
  const log = opts.log ?? (() => {});
  const j = await readJournal(journalPath);
  const base = { chain: j.report, mode: opts.mode, condos: [] as CondoReport[] };
  if (opts.mode === 'journal') {
    if (!j.exists) return { ...base, status: 'journal-missing' };
    if (!j.report.ok) return { ...base, status: 'chain-broken' };
    // O banco grava o `seq` do diário na transação do `intent`: dump com `seq` maior que o do diário = diário mais antigo
    // que o dump (backup antigo, ou arquivo trocado). Ele não cobre o dump, então não pode ser reaplicado.
    const st = await db.query<{ seq: string }>('SELECT seq::text AS seq FROM journal_state');
    const dumpSeq = Number(st.rows[0]?.seq ?? 0);
    if (dumpSeq > j.report.lastSeq) return { ...base, status: 'journal-older', dumpSeq };
  }
  let quarantine: string | undefined;
  if (!j.report.ok) {
    quarantine = `${journalPath}.corrompido-seq${j.report.lastSeq}`;
    await copyFile(journalPath, quarantine, constants.COPYFILE_EXCL); // : nunca sobrescreve uma quarentena anterior
    const q = await open(quarantine, 'r+');
    try {
      await q.chmod(0o600);
      await q.sync();
    } finally {
      await q.close();
    }
    const fh = await open(journalPath, 'r+');
    try {
      await fh.truncate(j.validBytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    log(`cadeia quebrada na linha ${j.report.brokenLine}: cópia em ${quarantine}, diário cortado no seq ${j.report.lastSeq}`);
  }

  // O código da CLI emitido antes do dump pode ter sido usado depois dele: invalida todos (R1).
  await db.query('UPDATE cli_codes SET used = true WHERE NOT used');

  const journal = await Journal.open(journalPath, { log });
  try {
    const plans = opts.mode === 'journal' ? analyzeJournal(j.entries) : new Map<string, CondoPlan>();
    const condos = (await db.query<{ id: string }>('SELECT id FROM sync_condos ORDER BY id')).rows;
    const reports: CondoReport[] = [];
    for (const { id } of condos) {
      const plan = plans.get(id) ?? null;
      if (opts.mode === 'journal' && !plan?.uncertain) {
        reports.push(await applyFromJournal(db, journal, id, plan ?? { revocations: [], recovery: [], keyId: null, uncertain: false }));
      } else {
        const r = await applyWithoutJournal(db, journal, id);
        reports.push(opts.mode === 'journal' ? { ...r, fellBack: 'uncommitted' } : r);
      }
    }
    log(`restauração aplicada em ${reports.length} condomínio(s); diário no seq ${journal.lastSeq}`);
    await rm(restorePendingPath(journalPath), { force: true }); // só um restore-journal que terminou libera a API
    return { ...base, status: 'ok', ...(quarantine ? { quarantine } : {}), condos: reports };
  } finally {
    await journal.close();
  }
}

/** Grava a marca `restore-pending` (0600) ao lado do diário: a API não sobe até um `restore-journal` bem-sucedido. */
export async function markRestorePending(journalPath: string): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 });
  const fh = await open(restorePendingPath(journalPath), 'w', 0o600);
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}
