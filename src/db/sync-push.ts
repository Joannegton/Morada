import { decryptBytes } from '../crypto/vault';
import { fromHex, sha256, toHex } from '../crypto/keys';
import { sealEnvelope, sealTombstone } from '../crypto/envelope';
import { toBase64, toBase64Url } from '../domain/base64url';
import { pickLatestPerUnit } from '../domain/contacts';
import { unitKey } from '../domain/packages';
import type { SyncConfig } from '../domain/sync-config';
import type { PushResult } from '../domain/sync-wire';
import type { SyncKind } from '../domain/sync-rules';
import type { SyncEntry } from './database';
import { sigContext } from './contexts';
import { condoView, loadEntries } from './sync-local';
import type { SyncHost } from './sync-host';
import { fingerprint, openInfo, sealSyncConfig } from './sync-store';

/**
 * Parte de envio do motor: monta os itens `dirty` já cifrados (dentro da seção crítica, com um retrato consistente)
 * e, depois da resposta, atualiza as entradas. Quem decide o conteúdo do que sobe é só o que está gravado aqui.
 */

export interface PendingPush {
  rid: string;
  kind: SyncKind;
  id: string;
  baseRev: number;
  /** base64 padrão. */
  blob: string;
  deleted: boolean;
  /** `gen` da entrada quando o retrato foi tirado. */
  gen: number;
  /** Impressão do conteúdo enviado (guarda contra laço). */
  fp: string;
}

const ORDER: Record<SyncKind, number> = { sig: 0, contact: 1, 'condo-settings': 2, audit: 3, pkg: 4 };

export interface CollectResult {
  items: PendingPush[];
  /** Itens locais que não dá para enviar (formato inválido): ficam locais, contam como suspeitos. */
  unsendable: number;
  /** Itens dirty sem nada a enviar (o conteúdo igual já subiu, ou o item sumiu): ficaram limpos. */
  cleaned: number;
}

/** Retrato dos itens a enviar, cifrados. Itens inviáveis viram `rejected` local (não voltam em laço). */
export async function collectPush(h: SyncHost, cfg: SyncConfig): Promise<CollectResult> {
  const own = cfg.deviceId;
  const entries = await loadEntries(h);
  const dirty = [...entries].filter(([, e]) => e.dirty && !e.rejected);
  if (dirty.length === 0) return { items: [], unsendable: 0, cleaned: 0 };
  const pkgs = new Map((await h.packages()).map((p) => [p.id, p]));
  const contacts = new Map(pickLatestPerUnit(await h.contacts()).map((c) => [unitKey(c.block, c.unit), c]));
  const settings = await h.settings();
  const audits = await h.audits();

  const items: PendingPush[] = [];
  const reject: [string, SyncEntry][] = [];
  const clean: [string, SyncEntry][] = [];

  for (const [rid, e] of dirty) {
    const info = await openInfo(h.dataKey, rid, e);
    if (!info) {
      reject.push([rid, e]);
      continue;
    }
    const ridBytes = fromHex(rid);
    if (!ridBytes) continue;
    const base = { rid, kind: info.k, id: info.id, baseRev: e.rev, gen: e.gen ?? 0 };
    try {
      if (e.tomb) {
        if (info.k !== 'pkg' && info.k !== 'sig' && info.k !== 'audit') {
          reject.push([rid, e]);
          continue;
        }
        const blob = await sealTombstone(h.dataKey, cfg.condoId, ridBytes, { kind: info.k, id: info.id, deviceId: own });
        items.push({ ...base, blob: toBase64(blob), deleted: true, fp: 'tomb' });
        continue;
      }
      let sealed: { body: unknown; deviceId: string; fp: string } | null = null;
      if (info.k === 'pkg') {
        const p = pkgs.get(info.id);
        if (p) sealed = { body: p, deviceId: own, fp: await fingerprint(h.ridKey, p) };
      } else if (info.k === 'sig') {
        const stored = await h.db.get('signatures', info.id);
        if (stored) {
          const bytes = await decryptBytes(h.dataKey, stored, sigContext(info.id));
          sealed = { body: { png: toBase64Url(bytes) }, deviceId: own, fp: await fingerprint(h.ridKey, toHex(await sha256(bytes))) };
        }
      } else if (info.k === 'contact') {
        const c = contacts.get(info.id);
        if (c) {
          const body = { block: c.block, unit: c.unit, entries: c.entries, updatedAt: c.updatedAt };
          sealed = { body, deviceId: c.deviceId ?? own, fp: await fingerprint(h.ridKey, { ...body, d: c.deviceId ?? own }) };
        } else if (info.deletedAt !== undefined) {
          const sep = info.id.indexOf('|');
          const body = { block: info.id.slice(0, sep), unit: info.id.slice(sep + 1), entries: [], updatedAt: info.deletedAt, deleted: true };
          sealed = { body, deviceId: info.deletedBy ?? own, fp: await fingerprint(h.ridKey, { ...body, d: info.deletedBy ?? own }) };
        }
      } else if (info.k === 'condo-settings') {
        const v = condoView(settings, own);
        const { deviceId, ...body } = v;
        sealed = { body, deviceId, fp: await fingerprint(h.ridKey, v) };
      } else if (info.k === 'audit') {
        const a = audits.get(info.id);
        if (a) sealed = { body: a, deviceId: own, fp: await fingerprint(h.ridKey, a) };
      }
      if (!sealed) {
        clean.push([rid, e]); // o item sumiu daqui (apagado por outro caminho): não há o que enviar
        continue;
      }
      if (e.sent === sealed.fp && e.sentRev === e.rev) {
        clean.push([rid, e]); // este mesmo conteúdo já subiu e o servidor segue naquela rev
        continue;
      }
      const blob = await sealEnvelope(h.dataKey, cfg.condoId, ridBytes, { kind: info.k, id: info.id, deviceId: sealed.deviceId, body: sealed.body });
      items.push({ ...base, blob: toBase64(blob), deleted: false, fp: sealed.fp });
    } catch {
      reject.push([rid, e]); // não passa na validação do envelope: continua só neste aparelho
    }
  }

  if (reject.length > 0 || clean.length > 0) {
    const next: SyncConfig = { ...cfg, suspicious: cfg.suspicious + reject.length };
    const sealedCfg = await sealSyncConfig(h.dataKey, next);
    await h.write(['meta', 'sync'], (tx, add) => {
      const sync = tx.objectStore('sync');
      for (const [rid, e] of reject) add(sync.put({ ...e, dirty: true, rejected: true }, rid));
      for (const [rid, e] of clean) add(sync.put({ ...e, dirty: false }, rid));
      if (reject.length > 0) add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
    });
  }
  items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.deleted ? 1 : 0) - (b.deleted ? 1 : 0));
  return { items, unsendable: reject.length, cleaned: clean.length };
}

export interface AckOutcome {
  cfg: SyncConfig;
  rejected: number;
  /** Conflitos com a versão do servidor: o motor decifra `current.blob` e aplica o merge. */
  conflicts: { pending: PendingPush; current: { rev: number; blob: string; deleted: boolean } }[];
  /** `current: null` num rid que já era sincronizado: o servidor perdeu o registro (resync). */
  lostOnServer: boolean;
}

/** Aplica as respostas `ok` e `rejected` do push e separa os conflitos. */
export async function ackPush(
  h: SyncHost,
  cfg: SyncConfig,
  batch: readonly PendingPush[],
  results: readonly PushResult[],
  jseq: number | null,
): Promise<AckOutcome> {
  const puts = new Map<string, SyncEntry>();
  const conflicts: AckOutcome['conflicts'] = [];
  let rejected = 0;
  let lostOnServer = false;
  for (const [i, p] of batch.entries()) {
    const res = results[i]!;
    const cur = await h.db.get('sync', p.rid);
    if (!cur) continue; // a entrada sumiu (limpeza): nada a atualizar
    if (res.status === 'ok') {
      const { rejected: _r, ...rest } = cur;
      void _r;
      puts.set(p.rid, { ...rest, rev: res.rev, dirty: (cur.gen ?? 0) !== p.gen, sent: p.fp, sentRev: res.rev });
    } else if (res.status === 'rejected') {
      if (!cur.rejected) rejected++; // já recusado antes (e mantido num resync): não conta de novo
      puts.set(p.rid, { ...cur, dirty: true, rejected: true });
    } else if (res.current === null) {
      if (p.baseRev > 0) lostOnServer = true;
      puts.set(p.rid, { ...cur, rev: 0 });
    } else if ('blob' in res.current) {
      conflicts.push({ pending: p, current: res.current });
    }
    // conflito truncado: a versão do servidor vem no próximo pull
  }
  const next: SyncConfig = {
    ...cfg,
    refused: (cfg.refused ?? 0) + rejected,
    ...(jseq !== null && jseq > cfg.jseq && { jseq }),
  };
  const sealedCfg = await sealSyncConfig(h.dataKey, next);
  await h.write(['meta', 'sync'], (tx, add) => {
    add(tx.objectStore('meta').put(sealedCfg, 'sync-config'));
    const sync = tx.objectStore('sync');
    for (const [rid, e] of puts) add(sync.put(e, rid));
  });
  return { cfg: next, rejected, conflicts, lostOnServer };
}
