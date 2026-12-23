import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openEnvelope } from '../src/crypto/envelope';
import { deriveRecoveryKeys, fromHex } from '../src/crypto/keys';
import { openRecoveryBlob } from '../src/crypto/recovery';
import { keyIdOfMaster, openVault, randomBytes, WrongPinError } from '../src/crypto/vault';
import { RotationAppliedError, RotationUnreadableError, UserError } from '../src/errors';
import { fromBase64, toBase64Url } from '../src/domain/base64url';
import { parsePairingPayload } from '../src/domain/pairing-wire';
import { formatRecoveryCode, parseRecoveryCode } from '../src/domain/recovery-code';
import { ROTATION_PENDING_TEXT } from '../src/domain/rotation';
import { statusText } from '../src/domain/sync-status';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { readLockout } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { UnreadableRecordsError } from '../src/db/rekey';
import { Session } from '../src/db/session';
import { loadSecurity } from '../src/db/sync-devices';
import { approveJoin } from '../src/db/sync-join-review';
import { planRecoveryJoin, prepareRecovery } from '../src/db/sync-recovery';
import { startPairing } from '../src/db/sync-pair-host';

import { checkBeforeDiscard, discardUnreadableRotation, prepareRotation, resumeRotation, RotationNeedCodeError, RotationRefusedError, ROTATION_REFUSED_TEXT, type RotationRun } from '../src/db/sync-rotation';
import { leaveSync, leaveSyncLocalOnly } from '../src/db/sync-setup';
import { readRemovedNotice, readSyncConfig } from '../src/db/sync-store';
import { exportV3 } from './helpers/backup-fixtures';
import { createFakeSyncServer, type FakeSyncServer } from './helpers/fake-sync-server';
import { readAllMeta } from './helpers/raw-db';
import { activeDeviceV2, C, pairDevice, pkgInput, SYNC_PIN, sync, tinyPng, type TestDevice } from './helpers/sync-harness';

/**
 * ID-040: rotação da chave do condomínio em duas fases. Fase 1 local (pendente com M′ e R′), POST idempotente, ativação só
 * depois do 200, retomada e cancelamento. Servidor falso em tests/helpers/fake-sync-server.ts (mesma semântica do real).
 */

afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
const codes = (d: TestDevice): string[] => d.session.list().map((p) => p.code).sort();
const noBackup = async (): Promise<void> => undefined;
const CODE_RE = /^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/;

/** `auth` (base64url) de um código, como o app o calcula. */
async function authOf(code: string): Promise<string> {
  const keys = await deriveRecoveryKeys(parseRecoveryCode(code)!, 'decrypt');
  return toBase64Url(keys.auth);
}

async function setCode(d: TestDevice, currentCode?: string): Promise<string> {
  const draft = await prepareRecovery(d.session, d.deps, { pin: SYNC_PIN, ...(currentCode !== undefined && { currentCode }) });
  await draft.commit();
  return draft.code;
}

/** A, sincronizado, com dados (encomenda baixada com assinatura, telefone) e código de recuperação. */
async function condo(opts: { recovery?: boolean } = {}) {
  const server = createFakeSyncServer();
  const a = await activeDeviceV2(server);
  const p = await a.session.receive(pkgInput('AAA111', '101'));
  await a.session.receive(pkgInput('AAA222', '102'));
  await a.session.deliver([p.id], 'João', tinyPng());
  await a.session.saveContact('', '101', [{ phone: '11987654321' }]);
  const code = opts.recovery === false ? null : await setCode(a);
  await sync(a);
  return { server, a, code, signatureId: a.session.get(p.id)!.signatureId! };
}

const prepare = (a: TestDevice, currentCode: string, o: { pin?: string } = {}): Promise<RotationRun> =>
  prepareRotation(a.session, a.deps, { pin: o.pin ?? SYNC_PIN, currentCode, engine: a.engine });

const rotationRequests = (server: FakeSyncServer, from = 0) => server.requests.slice(from).filter((r) => r.path.startsWith('/v1/rotation'));
const pendingOf = (d: TestDevice) => d.db.get('meta', 'pending-rotation');

/** "Reiniciar o app": sessão nova do mesmo banco, aberta com o PIN. */
async function restart(d: TestDevice): Promise<Session> {
  const keys = await openVault(SYNC_PIN, (await readVaultHeader(d.db))!);
  const s = await Session.open(d.db, keys, C);
  await s.setOperator('Porteiro');
  return s;
}

const opened = async (server: FakeSyncServer, code: string) =>
  server.handle({ method: 'POST', path: '/v1/recovery/open', query: new URLSearchParams(), headers: {}, body: JSON.stringify({ auth: await authOf(code) }) });

describe('caminho feliz', () => {
  it('R′ aparece antes de qualquer POST; no 200 tudo passa a M′ e o reenvio usa rids novos; o servidor aceita R′ e recusa R', async () => {
    const { server, a, code, signatureId } = await condo();
    const oldKeyId = a.session.syncKeys().keyId;
    const before = server.requests.length;

    const run = await prepare(a, code!);
    expect(run.code).toMatch(CODE_RE);
    expect(run.code).not.toBe(code);
    expect(run.need).toBe('recovery');
    expect(run.posted).toBe(false);
    expect(rotationRequests(server, before)).toHaveLength(0); // nada foi ao servidor antes do "Anotei"
    expect(server.lastRotationId()).toBeNull();
    expect(await a.session.hasPendingRotation()).toBe(true);

    await run.commit();
    expect(run.done).toBe(true);
    expect(run.code).toBe('');
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect(server.lastRotationId()).not.toBeNull();
    const newKeyId = a.session.syncKeys().keyId;
    expect(toBase64Url(newKeyId)).not.toBe(toBase64Url(oldKeyId));
    expect(server.keyId()).toBe(toBase64Url(newKeyId));
    expect(server.records().size).toBe(0); // o servidor apagou o que era do M antigo

    // Os dados locais continuam legíveis com M′.
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
    expect((await a.session.getContact('', '101'))?.entries[0]?.phone).toBe('11987654321');
    expect((await a.session.loadSignature(signatureId)).size).toBeGreaterThan(0);
    const reopened = await restart(a); // e o cofre gravado abre com o PIN, agora com o keyId novo
    expect(toBase64Url(reopened.syncKeys().keyId)).toBe(toBase64Url(newKeyId));
    expect(codes({ ...a, session: reopened })).toEqual(['AAA111', 'AAA222']);

    expect((await opened(server, code!)).status).toBe(404); // R deixou de valer (o teste seguinte confere que R′ vale)
  });

  it('R′ abre M′ no servidor; o código antigo não abre', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const shown = run.code;
    await run.commit();
    expect((await opened(server, code!)).status).toBe(404);
    const res = await opened(server, shown);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { blob: string; condoId: string; keyId: string };
    const keys = await deriveRecoveryKeys(parseRecoveryCode(shown)!, 'decrypt');
    const payload = parsePairingPayload((await openRecoveryBlob(keys.wrap, body.condoId, fromBase64(body.blob)!))!)!;
    expect(toBase64Url(await keyIdOfMaster(payload.m))).toBe(toBase64Url(a.session.syncKeys().keyId)); // M′ é o M de agora
    expect(payload.condoId).toBe(body.condoId);
  });

  it('o reenvio depois da troca usa rids novos e o servidor recebe tudo, mais a auditoria da troca', async () => {
    const { server, a, code } = await condo();
    const oldRids = new Set(server.records().keys());
    expect(oldRids.size).toBeGreaterThan(3);
    const run = await prepare(a, code!);
    await run.commit();
    await sync(a); // o motor retoma sozinho (resync completo + envio de tudo)
    const newRids = [...server.records().keys()];
    expect(newRids.some((r) => oldRids.has(r))).toBe(false);
    // Mesmo conjunto de itens + os dois registros de auditoria da própria troca.
    expect(newRids).toHaveLength(oldRids.size + 2);
    // Tudo isso abre com as chaves novas.
    const keys = a.session.syncKeys();
    const condoId = server.condoId()!;
    for (const [rid, rec] of server.records()) {
      expect((await openEnvelope(keys.data, keys.rid, condoId, fromHex(rid)!, fromBase64(rec.blob)!)).ok, rid).toBe(true);
    }
    const cfg = (await readSyncConfig(a.db, keys.data))!;
    expect(cfg.epoch).toBe(server.epoch());
    expect(cfg.resync).toBeUndefined();
    expect(cfg.suspension).toBeUndefined();
    expect((await a.engine.status()).state).toBe('idle');
  });

  it('a auditoria da troca é pareada com os eventos do servidor (nada "sem registro do aparelho")', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    await run.commit();
    await sync(a);
    expect(server.events().map((e) => e.type)).toEqual(expect.arrayContaining(['key-rotated', 'recovery-changed']));
    const view = await loadSecurity(a.session, a.deps);
    const rotated = view.items.find((i) => i.event.type === 'key-rotated')!;
    expect(rotated.audit?.actorDeviceId).toBe((await readSyncConfig(a.db, a.session.syncKeys().data))!.deviceId);
    expect(view.items.filter((i) => i.unpaired)).toHaveLength(0);
    expect(view.items.filter((i) => i.suspicious !== null)).toHaveLength(0);
    expect(view.orphans).toHaveLength(0);
  });

  it('o rótulo do aparelho é reenviado com a chave nova', async () => {
    const { server, a, code } = await condo();
    const id = (await readSyncConfig(a.db, a.session.syncKeys().data))!.deviceId;
    const run = await prepare(a, code!);
    await run.commit();
    expect(server.deviceLabel(id)).toBeDefined();
  });
});

describe('queda e retomada', () => {
  it('R′ continua depois de reiniciar o app com a troca pendente (e nada foi ao servidor)', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const shown = run.code;
    const before = server.requests.length;
    const s2 = await restart(a);
    const again = await resumeRotation(s2, a.deps, { pin: SYNC_PIN });
    expect(again!.code).toBe(shown);
    expect(again!.posted).toBe(false);
    expect(again!.need).toBe('recovery');
    expect(rotationRequests(server, before)).toHaveLength(0);
    expect(await resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN, onActivated: undefined })).not.toBeNull();
  });

  it('sem pendente não há o que retomar', async () => {
    const { a } = await condo();
    expect(await resumeRotation(a.session, a.deps, { pin: SYNC_PIN })).toBeNull();
  });

  it('queda antes do 200, pedido que nem chegou: nada mudou; repetir o mesmo corpo conclui', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(server.lastRotationId()).toBeNull();
    expect(run.uncertain).toBe(true);
    expect(run.posted).toBe(true); // postedAt já gravado (write-ahead)
    expect(((await pendingOf(a)) as { postedAt?: string }).postedAt).toBeDefined();
    await run.commit(); // "Tentar de novo": o mesmo corpo, com o código que ainda está na memória
    expect(run.done).toBe(true);
    expect(server.lastRotationId()).not.toBeNull();
  });

  it('queda antes do 200, servidor aplicou e a resposta se perdeu: o mesmo rotationId é idempotente', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const rid = ((await pendingOf(a)) as { rotationId: string }).rotationId;
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(server.lastRotationId()).toBe(rid); // o servidor adotou
    expect(await a.session.hasPendingRotation()).toBe(true); // mas o aparelho ainda não ativou
    const keysBefore = a.session.syncKeys().keyId;
    expect(toBase64Url(keysBefore)).not.toBe(server.keyId());
    const epoch = server.epoch();
    await run.commit(); // o servidor responde 200 com o mesmo epoch, sem refazer nada
    expect(run.done).toBe(true);
    expect(server.epoch()).toBe(epoch);
    expect(server.events().filter((e) => e.type === 'key-rotated')).toHaveLength(1);
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
  });

  it('reiniciar depois de uma queda sem resposta: o desbloqueio descobre que não aplicou, pede o código e repete o mesmo pedido', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const shown = run.code;
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');

    const s2 = await restart(a);
    const again = (await resumeRotation(s2, a.deps, { pin: SYNC_PIN }))!;
    expect(again.code).toBe(shown);
    expect(again.posted).toBe(true);
    expect(again.uncertain).toBe(true);
    expect(again.hasCurrentCode).toBe(false); // o código atual nunca foi gravado
    expect(await again.resume()).toBe('not-applied');
    await expect(again.commit()).rejects.toBeInstanceOf(RotationNeedCodeError);
    await expect(again.commit('ABCD')).rejects.toThrow('inválido');
    await again.commit(code!);
    expect(again.done).toBe(true);
    expect(server.lastRotationId()).not.toBeNull();
    expect(codes({ ...a, session: s2 })).toEqual(['AAA111', 'AAA222']);
  });

  it('queda depois do 200 e antes do commit local: o desbloqueio conclui sem pedir o código', async () => {
    const { server, a, code, signatureId } = await condo();
    const run = await prepare(a, code!);
    const shown = run.code;
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(server.lastRotationId()).not.toBeNull();

    const s2 = await restart(a); // o app fechou nesse intervalo
    const again = (await resumeRotation(s2, a.deps, { pin: SYNC_PIN }))!;
    expect(again.code).toBe(shown); // R′ é mostrado de novo
    expect(await again.resume()).toBe('done');
    expect(again.done).toBe(true);
    expect(await s2.hasPendingRotation()).toBe(false);
    expect(toBase64Url(s2.syncKeys().keyId)).toBe(server.keyId());
    expect(codes({ ...a, session: s2 })).toEqual(['AAA111', 'AAA222']);
    expect((await s2.loadSignature(signatureId)).size).toBeGreaterThan(0);
    // O servidor segue aceitando R′.
    expect((await opened(server, shown)).status).toBe(200);
  });

  it('o reinício depois de ativar não deixa o pendente nem a chave antiga', async () => {
    const { a, code } = await condo();
    const run = await prepare(a, code!);
    await run.commit();
    const s2 = await restart(a);
    expect(await s2.hasPendingRotation()).toBe(false);
    expect(await resumeRotation(s2, a.deps, { pin: SYNC_PIN })).toBeNull();
  });
});

describe('cancelar', () => {
  it('sem envio (sem postedAt): descarta direto, sem falar com o servidor, e o código atual continua valendo', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const before = server.requests.length;
    server.failBefore(`/v1/rotation/${((await pendingOf(a)) as { rotationId: string }).rotationId}`, 99);
    expect(await run.cancel()).toBe('discarded');
    expect(server.requests.length).toBe(before);
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect((await opened(server, code!)).status).toBe(200); // o código atual segue valendo
    expect(server.lastRotationId()).toBeNull();
    await sync(a); // e a sincronização volta ao normal
    expect(a.engine.status().rotationPending).toBeUndefined();
  });

  it('com envio e o servidor JÁ aplicou (GET 200): não descarta M′, conclui', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(await run.cancel()).toBe('done');
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('com envio e o servidor não aplicou (GET 404): descarta', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(await run.cancel()).toBe('discarded');
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect(server.lastRotationId()).toBeNull();
    expect((await opened(server, code!)).status).toBe(200);
  });

  it('com envio e sem rede para consultar: não descarta (M′ nunca se perde às cegas)', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    server.failBefore(`/v1/rotation/${server.lastRotationId()}`, 1);
    await expect(run.cancel()).rejects.toThrow('Sem conexão');
    expect(await a.session.hasPendingRotation()).toBe(true);
  });
});

describe('segurança da troca', () => {
  it('aparelho revogado (M antigo) não abre os blobs novos', async () => {
    const { server, a, code } = await condo();
    const b = await pairDevice(a);
    await sync(b);
    const oldB = b.session.syncKeys();
    const run = await prepare(a, code!);
    await run.commit();
    await sync(a);
    expect(server.records().size).toBeGreaterThan(0);
    const condoId = server.condoId()!;
    const mine = a.session.syncKeys();
    let abre = 0;
    for (const [rid, rec] of server.records()) {
      expect((await openEnvelope(oldB.data, oldB.rid, condoId, fromHex(rid)!, fromBase64(rec.blob)!)).ok).toBe(false);
      if ((await openEnvelope(mine.data, mine.rid, condoId, fromHex(rid)!, fromBase64(rec.blob)!)).ok) abre++;
    }
    expect(abre).toBe(server.records().size);
    // E o servidor o recusa.
    expect(server.deviceStates().find((d) => d.reason === 'key-rotated')).toBeDefined();
    await sync(b);
    expect(b.engine.status().state).toBe('suspended');
  });

  it('varredura: nem R, nem R′, nem M′ ficam em claro no IndexedDB (antes e depois da troca)', async () => {
    const { a, code } = await condo();
    const material: Uint8Array[] = [];
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((format: string, data: unknown, ...rest: unknown[]) => {
      if (format === 'raw' && data instanceof Uint8Array && data.length === 32 && rest[0] === 'HKDF') material.push(new Uint8Array(data));
      return (real as (...x: unknown[]) => Promise<CryptoKey>)(format, data, ...rest);
    }) as typeof crypto.subtle.importKey);

    const run = await prepare(a, code!);
    const shown = run.code;
    const dump = async (): Promise<string> => {
      const all: unknown[] = [...(await readAllMeta(a.db))];
      for (const store of ['packages', 'signatures', 'contacts'] as const) all.push(await a.db.getAll(store));
      return JSON.stringify(all, (_k, v: unknown) => (v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)).join(',') : ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength)).join(',') : v));
    };
    const scan = async (): Promise<void> => {
      const text = await dump();
      for (const c of [code!, shown]) {
        expect(text.includes(c)).toBe(false);
        expect(text.includes(c.replace(/-/g, ''))).toBe(false);
      }
      expect(material.length).toBeGreaterThan(0);
      for (const m of material) {
        const asBytes = Array.from(m).join(',');
        const asHex = Array.from(m, (x) => x.toString(16).padStart(2, '0')).join('');
        expect(text.includes(asBytes)).toBe(false);
        expect(text.includes(asHex)).toBe(false);
        expect(text.includes(btoa(String.fromCharCode(...m)))).toBe(false);
      }
      expect(globalThis.localStorage === undefined || JSON.stringify({ ...(globalThis.localStorage as Storage) }).length < 3).toBe(true);
    };
    await scan(); // pendente: tudo cifrado, só o id opaco e o instante do primeiro envio em claro
    const pending = (await pendingOf(a)) as unknown as Record<string, unknown>;
    expect(Object.keys(pending).sort()).toEqual(['next', 'rotationId', 'sealed', 'v']);
    await run.commit();
    await scan();
    expect(await a.db.get('meta', 'pending-rotation')).toBeUndefined();
  });

  it('o pendente fica fora do backup', async () => {
    const { a, code } = await condo();
    const run = await prepare(a, code!);
    const rotationId = ((await pendingOf(a)) as { rotationId: string }).rotationId;
    const text = await (await exportV3(a.db, SYNC_PIN)).text();
    expect(text.includes(rotationId)).toBe(false);
    expect(text.includes('pending')).toBe(false);
    expect(run.code).toMatch(CODE_RE);
  });

  it('PIN errado na retomada conta no bloqueio; o certo zera', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    const s2 = await restart(a);
    expect((await readLockout(a.db)).failures).toBe(0);
    await expect(resumeRotation(s2, a.deps, { pin: '11223344' })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(a.db)).failures).toBe(1);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(await resumeRotation(s2, a.deps, { pin: SYNC_PIN })).not.toBeNull();
    expect((await readLockout(a.db)).failures).toBe(0);
  });

  it('preparar com PIN errado conta no bloqueio e não grava nada', async () => {
    const { a, code } = await condo();
    await expect(prepare(a, code!, { pin: '11223344' })).rejects.toThrow('Senha incorreta');
    expect((await readLockout(a.db)).failures).toBe(1);
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('pendente alterado (rotationId trocado) não abre', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    const rec = (await pendingOf(a)) as { rotationId: string };
    await a.db.put('meta', { ...rec, rotationId: crypto.randomUUID() } as never, 'pending-rotation');
    await expect(resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationUnreadableError);
  });
});

describe('bordas do servidor', () => {
  it('409 key_mismatch: só resta cancelar (cancelar consulta o servidor e descarta no 404)', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.forceKeyMismatch();
    await expect(run.commit()).rejects.toBeInstanceOf(RotationRefusedError);
    expect(run.refused).toBe(true);
    await expect(run.commit()).rejects.toThrow(ROTATION_REFUSED_TEXT); // não repete
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(server.lastRotationId()).toBeNull();
    expect(await run.cancel()).toBe('discarded');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('403 recovery_auth_required mantém o pendente e aceita outro código', async () => {
    const { server, a, code } = await condo();
    const wrong = formatRecoveryCode(randomBytes(16)); // código com formato válido, mas não é o do condomínio
    const run = await prepare(a, wrong);
    await expect(run.commit()).rejects.toBeInstanceOf(RotationNeedCodeError);
    await expect(run.commit()).rejects.toThrow('O código atual não confere.');
    expect(run.hasCurrentCode).toBe(false);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(server.lastRotationId()).toBeNull();
    expect(((await pendingOf(a)) as { postedAt?: string }).postedAt).toBeDefined();
    await run.commit(code!);
    expect(run.done).toBe(true);
  });

  it('sem código cadastrado a troca usa o código `rotation` da CLI; é de uso único', async () => {
    const { server, a } = await condo({ recovery: false });
    expect(server.hasRecovery()).toBe(false);
    server.addRotationCode('ABCD-EFGH-JKMN-PQRS-TVWX');
    const run = await prepare(a, 'ABCD-EFGH-JKMN-PQRS-TVWX');
    expect(run.need).toBe('cli');
    await run.commit();
    expect(run.done).toBe(true);
    expect(server.hasRecovery()).toBe(true); // a rotação cadastra o código novo
    expect(server.events().map((e) => e.type)).toContain('recovery-created');
    // A auditoria diz `recovery-created` (não havia código), casando com o evento.
    await sync(a);
    const view = await loadSecurity(a.session, a.deps);
    expect(view.items.filter((i) => i.unpaired)).toHaveLength(0);
    // O código da CLI foi gasto.
    const reuse = await server.handle({ method: 'POST', path: '/v1/rotation', query: new URLSearchParams(), headers: { authorization: `Bearer ${(await readSyncConfig(a.db, a.session.syncKeys().data))!.token}`, 'x-key-id': server.keyId()! }, body: '{}' });
    expect(reuse.status).toBe(400);
  });

  it('sem código cadastrado e sem código da CLI, o servidor recusa; com código cadastrado, o da CLI não vale', async () => {
    const { server, a } = await condo({ recovery: false });
    const run = await prepare(a, 'WXYZ-1234-5678-9ABC-DEFG');
    await expect(run.commit()).rejects.toBeInstanceOf(RotationNeedCodeError);
    await expect(run.commit()).rejects.toThrow('O código do administrador não confere.');
    expect(await run.cancel()).toBe('discarded');

    const { server: s2, a: a2, code } = await condo();
    s2.addRotationCode('ZZ11-YY22-XX33-WW44-VV55');
    // O app não oferece o código da CLI quando há código de recuperação: o formato dele nem passa.
    await expect(prepare(a2, 'ZZ11-YY22-XX33-WW44-VV55')).rejects.toThrow('Código inválido');
    expect(await a2.session.hasPendingRotation()).toBe(false);
    // E o servidor, se alguém o mandasse mesmo assim, recusa.
    const run2 = await prepare(a2, code!);
    const cfg = (await readSyncConfig(a2.db, a2.session.syncKeys().data))!;
    const forged = await s2.handle({
      method: 'POST',
      path: '/v1/rotation',
      query: new URLSearchParams(),
      headers: { authorization: `Bearer ${cfg.token}`, 'x-key-id': s2.keyId()! },
      body: JSON.stringify({ rotationId: crypto.randomUUID(), newKeyId: toBase64Url(randomBytes(16)), recoveryAuth: 'ZZ11-YY22-XX33-WW44-VV55', newRecoveryAuthHash: toBase64Url(randomBytes(32)), newRecoveryBlob: toBase64Url(randomBytes(60)) }),
    });
    expect(forged.status).toBe(403);
    expect(server.lastRotationId()).toBeNull();
    await run2.cancel();
  });

  it('a rotação não passa sem sincronizar antes (servidor fora do ar): nada é preparado', async () => {
    const { server, a, code } = await condo();
    server.failNext(3);
    await expect(prepare(a, code!)).rejects.toThrow('Sincronize antes');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('só uma troca por vez', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    await expect(prepare(a, code!)).rejects.toThrow('Já há uma troca');
  });
});

describe('rotação anterior à última', () => {
  async function twoDevices() {
    const c = await condo();
    const b = await pairDevice(c.a);
    await sync(b);
    return { ...c, b };
  }

  it('o aparelho com pendente é revogado pela rotação posterior (403 key-rotated): a remoção confirmada descarta M′ e os dados ficam', async () => {
    const { a, b, code } = await twoDevices();
    await b.session.receive(pkgInput('BBB111', '201'));
    const bRun = await prepare(b, code!);
    expect(bRun.code).toMatch(CODE_RE);
    const aRun = await prepare(a, code!);
    await aRun.commit(); // A vence: B passa a ser `key-rotated`
    expect(await b.session.hasPendingRotation()).toBe(true);
    await sync(b); // sondagem: 403 revoked key-rotated => suspende
    expect(b.engine.status().state).toBe('suspended');
    expect(await b.session.hasPendingRotation()).toBe(true); // a primeira resposta só suspende
    b.clock.advance(61_000);
    await sync(b); // mesma resposta 60 s depois: remoção confirmada
    expect(await b.session.hasPendingRotation()).toBe(false);
    expect(await readSyncConfig(b.db, b.session.syncKeys().data)).toBeNull();
    expect((await readRemovedNotice(b.db))?.reason).toBe('key-rotated');
    expect(codes(b)).toEqual(['AAA111', 'AAA222', 'BBB111']); // dados locais intactos
  });

  it('um 404 nunca descarta sozinho: o motor só sonda e o pendente fica até a tela cancelar', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão'); // postedAt gravado, servidor sem aplicar: GET dá 404
    const before = server.requests.length;
    await sync(a);
    await sync(a);
    expect(await a.session.hasPendingRotation()).toBe(true);
    const sent = server.requests.slice(before).map((r) => `${r.method} ${r.path.replace(/[0-9a-f-]{36}/, ':id')}`);
    expect(sent).toEqual(['GET /v1/rotation/:id', 'GET /v1/rotation/:id']); // nem pull nem push
    expect(await run.resume()).toBe('not-applied');
    expect(await run.cancel()).toBe('discarded');
  });

  it('depois de restaurar o servidor e recadastrar, o GET dá 404 e o cartão oferece cancelar', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    server.restore();
    await sync(a); // 403 revoked reason=restore: só suspende
    expect(a.engine.status().state).toBe('suspended');
    server.addReenrollCode('REENROLL-1');
    const { reenrollSync } = await import('../src/db/sync-setup');
    await reenrollSync(a.session, a.deps, { code: 'REENROLL-1' });
    expect(await run.resume()).toBe('not-applied');
    expect(await run.cancel()).toBe('discarded');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });
});

describe('o resto do app enquanto há troca pendente', () => {
  it('o motor fica pausado (só sonda), mostra o texto e volta ao normal depois da ativação, mandando o que mudou no meio', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    await a.session.receive(pkgInput('AAA333', '103')); // muda no meio
    const before = server.requests.length;
    await sync(a);
    const sent = server.requests.slice(before).map((r) => `${r.method} ${r.path.replace(/[0-9a-f-]{36}/, ':id')}`);
    expect(sent).toEqual(['GET /v1/rotation/:id']);
    expect(a.engine.status().rotationPending).toBe(true);
    expect(statusText(a.engine.status())).toBe(ROTATION_PENDING_TEXT);

    await run.commit();
    await sync(a);
    expect(a.engine.status().rotationPending).toBeUndefined();
    expect(statusText(a.engine.status())).toBe('Tudo sincronizado.');
    const keys = a.session.syncKeys();
    const packages: string[] = [];
    for (const [rid, rec] of server.records()) {
      const r = await openEnvelope(keys.data, keys.rid, server.condoId()!, fromHex(rid)!, fromBase64(rec.blob)!);
      if (r.ok && r.item.kind === 'pkg') packages.push(r.item.body.code);
    }
    expect(packages.sort()).toEqual(['AAA111', 'AAA222', 'AAA333']);
  });

  it('bloqueios: trocar PIN, adicionar aparelho, trocar o código, sair e restaurar são recusados', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    await expect(a.session.changePin(SYNC_PIN, 'Barco amarelo 73!')).rejects.toThrow('troca de chave em andamento');
    await expect(startPairing(a.session, a.deps, { pin: SYNC_PIN })).rejects.toThrow('troca de chave em andamento');
    await expect(prepareRecovery(a.session, a.deps, { pin: SYNC_PIN, currentCode: code! })).rejects.toThrow('troca de chave em andamento');
    await expect(leaveSync(a.session, a.deps, { pin: SYNC_PIN })).rejects.toThrow('troca de chave em andamento');
    await expect(leaveSyncLocalOnly(a.session, { pin: SYNC_PIN })).rejects.toThrow('NÃO jogue fora o código novo');
    expect(await a.session.hasPendingRotation()).toBe(true);
    // O cofre não mudou.
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('restaurar um backup com troca pendente é recusado sem apagar nada', async () => {
    const { a, code } = await condo();
    const backup = await exportV3(a.db, SYNC_PIN);
    await prepare(a, code!);
    const header = await readVaultHeader(a.db);
    await expect(restoreBackup(a.db, parseBackup(await backup.text()), SYNC_PIN, C)).rejects.toThrow('troca de chave pendente');
    expect(await readVaultHeader(a.db)).toEqual(header);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
    expect(a.session.syncEnabled).toBe(true);
  });

  it('"Sair só neste aparelho" com o aceite apaga o pendente e a sincronização; os dados ficam', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    const out = await leaveSyncLocalOnly(a.session, { pin: SYNC_PIN, discardRotation: { seen: await a.session.pendingRotationSeen() } });
    expect(out.renewal).toBe('done');
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect(a.session.syncEnabled).toBe(false);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('outra aba com a chave antiga é bloqueada quando a troca é ativada', async () => {
    const { a, code } = await condo();
    const tab2 = await restart(a);
    const run = await prepare(a, code!);
    await run.commit();
    await expect(tab2.receive(pkgInput('ZZZ999', '999'))).rejects.toThrow('alterados em outra janela');
    expect(tab2.isDisposed).toBe(true);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('registro corrompido antes do envio: UnreadableRecordsError, nada é enviado, o pendente fica e Reparar conclui', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const victim = (await a.db.getAll('packages'))[0]!;
    await a.db.put('packages', { ...victim, data: new Uint8Array(victim.data.byteLength).buffer });
    await expect(run.commit()).rejects.toBeInstanceOf(UnreadableRecordsError);
    expect(server.lastRotationId()).toBeNull();
    expect(run.posted).toBe(false);
    expect(await a.session.hasPendingRotation()).toBe(true);
    await a.session.repair(SYNC_PIN);
    await run.commit();
    expect(run.done).toBe(true);
    expect(codes(a)).toHaveLength(1);
  });

  it('registro corrompido depois do 200: a ativação aborta sem gravar, o pendente fica e, depois do Reparar, o desbloqueio conclui', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão'); // servidor aplicou
    const victim = (await a.db.getAll('packages'))[0]!;
    await a.db.put('packages', { ...victim, data: new Uint8Array(victim.data.byteLength).buffer });
    const header = await readVaultHeader(a.db);
    await expect(run.resume()).rejects.toBeInstanceOf(UnreadableRecordsError);
    expect(await readVaultHeader(a.db)).toEqual(header); // nada foi gravado
    expect(await a.session.hasPendingRotation()).toBe(true);
    await a.session.repair(SYNC_PIN);
    expect(await run.resume()).toBe('done');
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
  });
});

describe('reparear os outros aparelhos', () => {
  it('B com mudança offline mantém a mudança, repara com R′, converge, e o tombstone não ressuscita', async () => {
    const { server, a, code } = await condo();
    const old = await a.session.receive(pkgInput('OLD111', '110'));
    await a.session.deliver([old.id], 'João', tinyPng(3));
    await sync(a);
    const b = await pairDevice(a);
    await sync(b);
    expect(codes(b)).toContain('OLD111');

    // A expurga as baixadas (OLD111 e AAA111; relógio muito à frente) e publica os tombstones; B ainda não viu.
    a.clock.advance(400 * DAY);
    b.clock.advance(400 * DAY);
    expect(await a.session.purgeExpired(a.clock.now)).toBe(2);
    await sync(a);
    await b.session.receive(pkgInput('BBB111', '201')); // mudança offline de B

    const run = await prepare(a, code!);
    const shown = run.code;
    await run.commit();
    await sync(a);
    const tomb = [...server.records().values()].filter((r) => r.deleted);
    const tombs = tomb.length;
    expect(tombs).toBeGreaterThanOrEqual(2); // os tombstones foram remapeados para rids novos e reenviados

    // B é removido (troca de chave) e confirma a remoção; os dados locais ficam.
    await sync(b);
    expect(b.engine.status().state).toBe('suspended');
    b.clock.advance(61_000);
    await sync(b);
    expect((await readRemovedNotice(b.db))?.reason).toBe('key-rotated');
    expect(codes(b)).toEqual(['AAA111', 'AAA222', 'BBB111', 'OLD111']); // dados locais intactos

    // B volta pelo ID-038, com o código novo.
    const plan = await planRecoveryJoin(b.db, { ...b.deps, coord: C }, { codeText: shown, withData: true });
    const entry = await plan.proceed();
    await entry.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    await sync(b);
    await approveJoin(b.session, b.clock.now);
    for (let i = 0; i < 2; i++) for (const d of [a, b]) await sync(d);

    const want = ['AAA222', 'BBB111'];
    expect(codes(a)).toEqual(want);
    expect(codes(b)).toEqual(want); // a mudança de B chegou a A e OLD111 não ressuscitou
    const stillDeleted = [...server.records().values()].filter((r) => r.deleted);
    expect(stillDeleted).toHaveLength(tombs);
    expect(server.activeDevices()).toBe(2);
    expect(UserError).toBeDefined();
  });
});

describe('revisão: abas, código da CLI, pendente ilegível, aviso de aplicada', () => {
  it('cancelar com estado velho: a aba que não viu o envio da outra consulta o servidor e conclui, nunca descarta M′', async () => {
    const { server, a, code } = await condo();
    const runA = await prepare(a, code!);
    expect(runA.posted).toBe(false);
    // Outra aba (sessão do mesmo banco) retoma, envia, e a resposta se perde: o servidor adotou M′.
    const sB = await restart(a);
    const runB = (await resumeRotation(sB, a.deps, { pin: SYNC_PIN }))!;
    server.dropNextResponse('/v1/rotation');
    await expect(runB.commit(code!)).rejects.toThrow();
    expect(server.lastRotationId()).not.toBeNull();
    const before = server.requests.length;
    expect(await runA.cancel()).toBe('done');
    expect(rotationRequests(server, before).map((r) => r.method)).toEqual(['GET']);
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('descartar com postedAt no banco sem o 404 é recusado, mesmo com a memória velha', async () => {
    const { server, a, code } = await condo();
    const runA = await prepare(a, code!);
    const sB = await restart(a);
    const runB = (await resumeRotation(sB, a.deps, { pin: SYNC_PIN }))!;
    server.failBefore('/v1/rotation', 1);
    await expect(runB.commit(code!)).rejects.toThrow('Sem conexão'); // postedAt gravado
    server.failBefore(`/v1/rotation/${((await pendingOf(a)) as unknown as { rotationId: string }).rotationId}`, 1);
    await expect(runA.cancel()).rejects.toThrow('Sem conexão'); // sem rede para consultar: não descarta
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it('modo CLI recusa qualquer texto que seja um código de recuperação e exige o formato do código da CLI', async () => {
    const { a } = await condo({ recovery: false });
    const rec = formatRecoveryCode(randomBytes(16));
    await expect(prepare(a, rec)).rejects.toThrow('Este é o código de recuperação. Não digite aqui.');
    await expect(prepare(a, rec.toLowerCase().replace(/-/g, ' '))).rejects.toThrow('Não digite aqui');
    await expect(prepare(a, 'curto')).rejects.toThrow('Código do administrador inválido.');
    await expect(prepare(a, 'ABCD-EFGH-IJKL-OPQR-UVWX')).rejects.toThrow('Código do administrador inválido.'); // I, L, O, U não existem no alfabeto
    expect(await a.session.hasPendingRotation()).toBe(false);
    // Na hora de concluir (retomada) também: o campo de código atual passa pela mesma regra.
    const { a: a2 } = await condo({ recovery: false });
    const run = await prepare(a2, 'ABCD-EFGH-JKMN-PQRS-TVWX');
    await expect(run.commit(rec)).rejects.toThrow('Não digite aqui');
    expect(run.posted).toBe(false);
  });

  it('pendente ilegível: estado `unreadable`, só o PIN descarta, e o pendente que abre não pode ser descartado assim', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    expect(await a.session.pendingRotationState()).toBe('readable');
    await expect(a.session.discardUnreadableRotation(SYNC_PIN)).rejects.toThrow('abre normalmente');
    expect(await a.session.hasPendingRotation()).toBe(true);

    // Registro com formato quebrado.
    const rec = (await pendingOf(a)) as unknown as { sealed: unknown };
    await a.db.put('meta', { ...rec, sealed: 'x' } as never, 'pending-rotation');
    expect(await a.session.pendingRotationState()).toBe('unreadable');
    expect(await a.session.hasPendingRotation()).toBe(true); // continua bloqueando o resto
    await expect(a.session.changePin(SYNC_PIN, 'Barco amarelo 73!')).rejects.toThrow('troca de chave em andamento');
    await expect(a.session.discardUnreadableRotation('11223344')).rejects.toBeInstanceOf(WrongPinError);
    expect(await a.session.hasPendingRotation()).toBe(true);
    await a.session.discardUnreadableRotation(SYNC_PIN);
    expect(await a.session.pendingRotationState()).toBe('none');
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('PIN certo do cofre que não abre o conteúdo selado leva à mesma saída', async () => {
    const { a, code } = await condo();
    await prepare(a, code!);
    const rec = (await pendingOf(a)) as unknown as { sealed: { iv: Uint8Array; data: ArrayBuffer } };
    const data = new Uint8Array(rec.sealed.data.slice(0));
    data[0] = data[0]! ^ 0xff;
    await a.db.put('meta', { ...rec, sealed: { iv: rec.sealed.iv, data: data.buffer } } as never, 'pending-rotation');
    expect(await a.session.pendingRotationState()).toBe('readable'); // o formato está certo
    await expect(resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationUnreadableError);
    expect((await readLockout(a.db)).failures).toBe(0); // PIN certo e pendente quebrado não contam como PIN errado
    await a.session.discardUnreadableRotation(SYNC_PIN);
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('a restauração recusada com pendente cita "Apagar tudo e restaurar"', async () => {
    const { a, code } = await condo();
    const backup = await exportV3(a.db, SYNC_PIN);
    await prepare(a, code!);
    await expect(restoreBackup(a.db, parseBackup(await backup.text()), SYNC_PIN, C)).rejects.toThrow('Apagar tudo e restaurar');
  });

  it('o motor mostra "Troca aplicada no servidor" quando a sondagem recebe 200, sem precisar do PIN', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    await sync(a);
    expect(a.engine.status().rotationApplied).toBe(true);
    expect(statusText(a.engine.status())).toBe('Troca aplicada no servidor. Desbloqueie e conclua agora.');
    expect(await run.resume()).toBe('done');
    await sync(a);
    expect(a.engine.status().rotationApplied).toBeUndefined();
  });

  it('o PIN mudou entre a conferência e a gravação: a troca não é preparada', async () => {
    const { a, code } = await condo();
    const real = a.session.checkPin.bind(a.session);
    vi.spyOn(a.session, 'checkPin').mockImplementationOnce(async (pin: string) => {
      const r = await real(pin);
      await a.session.changePin(SYNC_PIN, 'Barco amarelo 73!');
      return r;
    });
    await expect(prepare(a, code!)).rejects.toThrow('mudaram durante a troca');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('a auditoria usa a data do envio e é gravada junto da ativação (marca na configuração, drenada logo depois)', async () => {
    const { a, code } = await condo();
    const run = await prepare(a, code!);
    await run.commit();
    const cfg = (await readSyncConfig(a.db, a.session.syncKeys().data))!;
    expect(cfg.pendingAudit).toBeUndefined(); // já drenada
    const audits = [...(await a.session.runSync((h) => h.audits())).values()];
    const rotated = audits.find((e) => e.type === 'key-rotated')!;
    const changed = audits.find((e) => e.type === 'recovery-changed')!;
    expect(rotated.at).toBe(changed.at);
    expect(Math.abs(Date.parse(rotated.at) - Date.now())).toBeLessThan(60_000);
  });

  it('troca já enviada e aplicada: a retomada que o "Sair só neste aparelho" usa conclui em vez de apagar M′', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const again = (await resumeRotation(a.session, a.deps, { pin: SYNC_PIN }))!;
    expect(again.posted).toBe(true);
    expect(await again.resume()).toBe('done');
    expect(a.session.syncEnabled).toBe(true);
  });
});

describe('revisão 2: saída local, modo cli, descarte já enviado, contagem de falhas', () => {
  /** Quebra o formato do selado, mantendo `rotationId` e `postedAt` (em claro). */
  const breakFormat = async (d: TestDevice): Promise<void> => {
    const rec = (await pendingOf(d)) as unknown as Record<string, unknown>;
    await d.db.put('meta', { ...rec, sealed: 'x' } as never, 'pending-rotation');
  };

  it('A1: a aba A sai (só local) enquanto a aba B prepara a troca: a exclusão relê o pendente na fila e recusa', async () => {
    const { a, code } = await condo();
    const sB = await restart(a);
    const real = a.session.checkPin.bind(a.session);
    vi.spyOn(a.session, 'checkPin').mockImplementationOnce(async (pin: string) => {
      const r = await real(pin);
      await prepareRotation(sB, a.deps, { pin: SYNC_PIN, currentCode: code!, engine: a.engine }); // B prepara depois da conferência de A
      return r;
    });
    await expect(leaveSyncLocalOnly(a.session, { pin: SYNC_PIN })).rejects.toThrow('troca de chave em andamento');
    expect(a.session.syncEnabled).toBe(true);
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it('A1: com o aceite, o que foi visto tem de ser o que está gravado (B enviou no meio)', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    const seen = await a.session.pendingRotationSeen(); // A viu: preparado, sem envio
    expect(seen?.postedAt).toBeNull();
    const sB = await restart(a);
    const runB = (await resumeRotation(sB, a.deps, { pin: SYNC_PIN }))!;
    server.dropNextResponse('/v1/rotation');
    await expect(runB.commit(code!)).rejects.toThrow('Sem conexão'); // B enviou; o servidor aplicou
    await expect(leaveSyncLocalOnly(a.session, { pin: SYNC_PIN, discardRotation: { seen } })).rejects.toThrow('mudou em outra janela');
    expect(a.session.syncEnabled).toBe(true);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(run.code).toMatch(CODE_RE);
  });

  it('A2: o modo cli recusa quando o histórico deste aparelho mostra que houve código de recuperação', async () => {
    const { server, a, code } = await condo();
    expect(code).not.toBeNull();
    server.restore(); // o servidor "perde" o código de recuperação
    await sync(a);
    server.addReenrollCode('REENROLL-A2');
    const { reenrollSync } = await import('../src/db/sync-setup');
    await reenrollSync(a.session, a.deps, { code: 'REENROLL-A2' });
    expect(server.hasRecovery()).toBe(false);
    server.addRotationCode('ABCD-EFGH-JKMN-PQRS-TVWX');
    await expect(prepare(a, 'ABCD-EFGH-JKMN-PQRS-TVWX')).rejects.toThrow('histórico deste aparelho');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('A3: descartar ilegível já enviado consulta o servidor: 200 recusa com o aviso fixo, offline não descarta, 404 descarta', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão'); // servidor aplicou
    await breakFormat(a);
    expect(await a.session.pendingRotationState()).toBe('unreadable');
    await expect(discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationAppliedError);
    expect(await a.session.hasPendingRotation()).toBe(true);
    // O mesmo no "Sair": nada é apagado.
    await expect(checkBeforeDiscard(a.session, a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationAppliedError);
    expect(a.session.syncEnabled).toBe(true);
  });

  it('A3: ilegível, enviado e não aplicado: sem rede não descarta; com 404 descarta', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const id = ((await pendingOf(a)) as unknown as { rotationId: string }).rotationId;
    await breakFormat(a);
    server.failBefore(`/v1/rotation/${id}`, 1);
    await expect(discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).rejects.toThrow('Sem conexão');
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(await discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).toEqual({ concluded: false });
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('A3: pendente legível, enviado e aplicado: o "descartar/sair" conclui a troca em vez de apagar', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(await checkBeforeDiscard(a.session, a.deps, { pin: SYNC_PIN })).toEqual({ concluded: true });
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
  });

  it('A4: um PIN errado ao retomar ou ao conferir antes de descartar conta UMA falha', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code!);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const s2 = await restart(a);
    await expect(resumeRotation(s2, a.deps, { pin: '11223344' })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(a.db)).failures).toBe(1);
    await expect(checkBeforeDiscard(s2, a.deps, { pin: '11223344' })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(a.db)).failures).toBe(2);
  });
});
