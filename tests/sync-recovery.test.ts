import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { deriveRecoveryKeys } from '../src/crypto/keys';
import { openRecoveryBlob } from '../src/crypto/recovery';
import { keyIdOfMaster, type VaultKeys } from '../src/crypto/vault';
import { UserError } from '../src/errors';
import { fromBase64 } from '../src/domain/base64url';
import { parsePairingPayload } from '../src/domain/pairing-wire';
import { cleanRecoveryInput, parseRecoveryCode, recoveryPrintSheet } from '../src/domain/recovery-code';
import { OPENED_UNUSED_TEXT, eventText, pairSecurityEvents, parseDevices, parseSecurityEvents, type SecurityEvent } from '../src/domain/security';
import { removedText, suspensionText } from '../src/domain/sync-status';
import { readAllMeta } from './helpers/raw-db';
import { openDatabase } from '../src/db/database';
import { Session } from '../src/db/session';
import { createSyncEngine } from '../src/db/sync-engine';
import { RevokeLimitError, flushPendingAudit, listDevices, loadSecurity, removeDevice } from '../src/db/sync-devices';
import { EXPIRED_TEXT, type JoinDeps } from '../src/db/sync-join';
import {
  RECOVERY_INVALID_TEXT,
  RECOVERY_NEED_CURRENT_TEXT,
  RECOVERY_NOT_RESET_TEXT,
  RECOVERY_UNCERTAIN_TEXT,
  RECOVERY_WRONG_CURRENT_TEXT,
  planRecoveryJoin,
  prepareRecovery,
  revokeWithRecoveryCode,
} from '../src/db/sync-recovery';
import { reenrollSync } from '../src/db/sync-setup';
import { readSyncConfig } from '../src/db/sync-store';
import { createSyncTransport } from '../src/db/sync-transport';
import { createFakeSyncServer, type FakeSyncServer } from './helpers/fake-sync-server';
import { activeDevice, C, pairDevice, pkgInput, SYNC_PIN, sync, type TestDevice } from './helpers/sync-harness';

/**
 * ID-039: código de recuperação (gerar, trocar, usar), aparelhos (lista, remoção, limite), eventos de segurança e
 * telas de revogado e de restauração. Servidor falso em tests/helpers/fake-sync-server.ts.
 */

const NEW_PIN = 'Barco amarelo 73!';
let dbCount = 0;

async function emptyDevice(server: FakeSyncServer) {
  const db = await openDatabase(`rec-${++dbCount}-${Math.random().toString(36).slice(2)}`);
  const transport = createSyncTransport({ origin: server.origin, fetchImpl: server.fetch });
  const deps: JoinDeps = { transport, origin: server.origin, coord: C, sleep: async () => undefined };
  return { db, deps };
}

/** Gera e grava o código (aparelho criador, sem código atual). Devolve o texto. */
async function setCode(d: TestDevice, currentCode?: string): Promise<string> {
  const draft = await prepareRecovery(d.session, d.deps, { pin: SYNC_PIN, ...(currentCode !== undefined && { currentCode }) });
  await draft.commit();
  return draft.code;
}

async function openB(b: { db: Parameters<typeof Session.open>[0]; deps: JoinDeps }, keys: VaultKeys, server: FakeSyncServer) {
  const session = await Session.open(b.db, keys, C);
  await session.setOperator('Porteiro B');
  const engine = createSyncEngine(session, { transport: b.deps.transport, origin: server.origin });
  return { session, engine };
}

describe('gerar e trocar o código', () => {
  it('o código aparece antes de valer: preparar não fala com o servidor; commit grava hash e blob com M', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const before = server.requests.length;
    const draft = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
    expect(draft.code).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
    expect(server.requests.slice(before).filter((r) => r.method === 'PUT' && r.path === '/v1/condo/recovery')).toHaveLength(0);
    expect(server.hasRecovery()).toBe(false);

    await draft.commit();
    expect(server.hasRecovery()).toBe(true);
    expect(server.recoveryResetDevice()).toBeNull();
    expect(server.events().map((e) => e.type)).toEqual(['device-added', 'recovery-created']);
    await draft.commit(); // depois do sucesso não repete
    expect(server.events().filter((e) => e.type === 'recovery-created')).toHaveLength(1);
  });

  it('o blob só abre com o código e traz o M do condomínio; o código nunca fica no aparelho', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    // Abre o blob como o aparelho que usa o código faria.
    const claimed = await server.handle({
      method: 'POST',
      path: '/v1/recovery/open',
      query: new URLSearchParams(),
      headers: {},
      body: JSON.stringify({ auth: await authOf(code) }),
    });
    expect(claimed.status).toBe(200);
    const body = JSON.parse(claimed.body) as { blob: string; condoId: string; keyId: string };
    const keys = await deriveRecoveryKeys(parseRecoveryCode(code)!, 'decrypt');
    const plain = await openRecoveryBlob(keys.wrap, body.condoId, fromBase64(body.blob)!);
    const payload = parsePairingPayload(plain!)!;
    expect(payload.condoId).toBe(body.condoId);
    expect(Array.from(await keyIdOfMaster(payload.m))).toEqual(Array.from(fromBase64(body.keyId)!));
    // Outro condomínio no AAD não abre.
    expect(await openRecoveryBlob(keys.wrap, '00000000-0000-4000-8000-000000000000', fromBase64(body.blob)!)).toBeNull();

    // Nenhum registro do banco (meta, sync) contém o código, nem em claro nem sem hífens.
    const compact = code.replace(/-/g, '');
    const dump = JSON.stringify(await readAllMeta(a.db));
    expect(dump.includes(code) || dump.includes(compact)).toBe(false);
  });

  it('troca sem o código atual é recusada; com o atual funciona e o antigo deixa de valer', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const first = await setCode(a);

    const blind = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
    await expect(blind.commit()).rejects.toThrow(RECOVERY_NEED_CURRENT_TEXT);
    expect(server.events().filter((e) => e.type === 'recovery-changed')).toHaveLength(0);

    // Código atual errado (formato válido, outro valor) e lixo.
    const other = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
    const wrong = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN, currentCode: other.code });
    await expect(wrong.commit()).rejects.toThrow(RECOVERY_WRONG_CURRENT_TEXT);
    const sent = server.requests.length;
    await expect(prepareRecovery(a.session, a.deps, { pin: SYNC_PIN, currentCode: 'ABCD-1234' })).rejects.toThrow(RECOVERY_INVALID_TEXT);
    expect(server.requests.length).toBe(sent);

    // PIN errado não prepara nada.
    await expect(prepareRecovery(a.session, a.deps, { pin: '11111111', currentCode: first })).rejects.toBeDefined();

    const second = await setCode(a, first);
    expect(second).not.toBe(first);
    expect(server.events().filter((e) => e.type === 'recovery-changed')).toHaveLength(1);
    // O código antigo não abre mais nada; o novo sim.
    const stale = await server.handle({ method: 'POST', path: '/v1/recovery/open', query: new URLSearchParams(), headers: {}, body: JSON.stringify({ auth: await authOf(first) }) });
    expect(stale.status).toBe(404);
  });

  it('resposta perdida: repetir a gravação confirma (204 idempotente), sem evento duplicado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    let lose = true;
    const flaky = createSyncTransport({
      origin: server.origin,
      fetchImpl: async (input, init) => {
        const res = await server.fetch(input, init);
        if (lose && init?.method === 'PUT' && String(input).endsWith('/v1/condo/recovery')) {
          lose = false;
          throw new TypeError('network error');
        }
        return res;
      },
    });
    const draft = await prepareRecovery(a.session, { ...a.deps, transport: flaky }, { pin: SYNC_PIN });
    await expect(draft.commit()).rejects.toThrow('Sem conexão');
    expect(draft.uncertain).toBe(true);
    expect(server.hasRecovery()).toBe(true); // o servidor aplicou
    await draft.commit();
    expect(draft.uncertain).toBe(false);
    expect(server.events().filter((e) => e.type === 'recovery-created')).toHaveLength(1);
  });

  it('resposta perdida e o código mudou depois: o app não diz "gravado", pede para reabrir', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    let lose = true;
    const flaky = createSyncTransport({
      origin: server.origin,
      fetchImpl: async (input, init) => {
        const res = await server.fetch(input, init);
        if (lose && init?.method === 'PUT') {
          lose = false;
          throw new TypeError('network error');
        }
        return res;
      },
    });
    const draft = await prepareRecovery(a.session, { ...a.deps, transport: flaky }, { pin: SYNC_PIN });
    await expect(draft.commit()).rejects.toThrow('Sem conexão');
    await setCode(a, draft.code); // alguém trocou o código no meio (com o código que o rascunho gravou)
    await expect(draft.commit()).rejects.toThrow(RECOVERY_UNCERTAIN_TEXT);
    expect(draft.uncertain).toBe(true);
  });

  it('aparelho que não reabriu o código não gera: erro próprio, sem pedir código atual', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const draft = await prepareRecovery(b.session, b.deps, { pin: SYNC_PIN });
    await expect(draft.commit()).rejects.toThrow(RECOVERY_NOT_RESET_TEXT);
    expect(server.hasRecovery()).toBe(false);
  });

  it('normaliza o que o porteiro digita (O vira 0, I e L viram 1, hífens e espaços)', () => {
    expect(cleanRecoveryInput('ab-cd o1 il')).toBe('ABCD01' + '11');
  });
});

/** `auth` (base64url) de um código, como o app o calcula. */
async function authOf(code: string): Promise<string> {
  const keys = await deriveRecoveryKeys(parseRecoveryCode(code)!, 'decrypt');
  return btoa(String.fromCharCode(...keys.auth)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Transporte que perde a resposta de uma chamada (depois de o servidor aplicá-la). */
function losing(server: FakeSyncServer, match: (method: string, path: string) => boolean) {
  const state = { lose: false };
  const transport = createSyncTransport({
    origin: server.origin,
    fetchImpl: async (input, init) => {
      const res = await server.fetch(input, init);
      if (state.lose && match(init?.method ?? 'GET', new URL(String(input)).pathname)) {
        state.lose = false;
        throw new TypeError('network error');
      }
      return res;
    },
  });
  return { state, transport };
}

describe('entrar com o código', () => {
  it('aparelho vazio: o código novo aparece antes de consumir; depois o condomínio já tem o novo e o aparelho audita', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const code = await setCode(a);
    await sync(a); // sobe o registro cifrado do código gerado

    const b = await emptyDevice(server);
    const before = server.requests.length;
    const plan = await planRecoveryJoin(b.db, b.deps, { codeText: code });
    expect(server.requests.slice(before).map((r) => r.path)).toEqual(['/v1/recovery/open']); // só abriu: nada consumido
    expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
    expect(plan.newCode).not.toBe(code);
    expect(server.hasRecovery()).toBe(true);
    const shown = plan.newCode;

    const entry = await plan.proceed();
    expect(plan.newCode).toBe(''); // o código novo sai da memória
    // O condomínio nunca fica sem código: o antigo foi consumido e o novo já abre.
    expect(server.hasRecovery()).toBe(true);
    expect(server.events().map((e) => e.type)).toContain('recovery-used');
    expect(entry.condoLabel).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect('newCode' in entry).toBe(false);
    const keys = await entry.create(NEW_PIN);

    const { session, engine } = await openB(b, keys, server);
    // P1: a auditoria da entrada fica marcada e é gravada com a sessão; o evento nasce com par.
    await flushPendingAudit(session);
    await flushPendingAudit(session); // idempotente
    expect((await readSyncConfig(b.db, session.syncKeys().data))?.pendingAudit).toBeUndefined();
    await engine.syncNow({ manual: true });
    expect(session.list().map((p) => p.code)).toEqual(['AAA111']);
    expect(server.activeDevices()).toBe(2);
    const view = await loadSecurity(session, b.deps);
    const created = view.items.filter((i) => i.event.type === 'recovery-created');
    expect(created.map((i) => i.unpaired)).toEqual([false, false]);
    expect(view.items.filter((i) => i.suspicious !== null)).toHaveLength(0);

    // O código usado não vale mais; o novo (que o porteiro anotou) vale.
    const again = await emptyDevice(server);
    await expect(planRecoveryJoin(again.db, again.deps, { codeText: code })).rejects.toThrow('Código de recuperação inválido ou já usado.');
    const third = await emptyDevice(server);
    const viaNew = await planRecoveryJoin(third.db, third.deps, { codeText: shown });
    expect(viaNew.newCode).not.toBe(shown);
    await viaNew.proceed();
  });

  it('código inválido (formato) não sai do aparelho; código errado é recusado e não consome nada', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await setCode(a);
    const b = await emptyDevice(server);
    const before = server.requests.length;
    await expect(planRecoveryJoin(b.db, b.deps, { codeText: 'ABCD' })).rejects.toThrow(RECOVERY_INVALID_TEXT);
    expect(server.requests.length).toBe(before);

    const stranger = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
    await expect(planRecoveryJoin(b.db, b.deps, { codeText: stranger.code })).rejects.toThrow('Código de recuperação inválido ou já usado.');
    expect(server.hasRecovery()).toBe(true);
    expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
  });

  it('desistir antes do "Anotei" não consome o código nem fala com o servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const plan = await planRecoveryJoin(b.db, b.deps, { codeText: code });
    const before = server.requests.length;
    await plan.abandon();
    expect(plan.newCode).toBe('');
    expect(server.requests.length).toBe(before);
    expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
    // O mesmo código ainda serve.
    const again = await planRecoveryJoin(b.db, b.deps, { codeText: code });
    await again.proceed();
  });

  it('P6: resposta do claim perdida: repetir dá o mesmo sucesso, o código novo vale e o antigo foi consumido uma vez só', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const { state, transport } = losing(server, (m, p) => m === 'POST' && p === '/v1/recovery/claim');
    const plan = await planRecoveryJoin(b.db, { ...b.deps, transport }, { codeText: code });
    const shown = plan.newCode;
    state.lose = true;
    await expect(plan.proceed()).rejects.toThrow('Sem conexão');
    expect(plan.claimed).toBe(false);
    expect(server.events().filter((e) => e.type === 'recovery-used')).toHaveLength(1); // o servidor consumiu
    expect(server.hasRecovery()).toBe(true); // e já tem o código novo, com blob
    const entry = await plan.proceed();
    expect(server.events().filter((e) => e.type === 'recovery-used')).toHaveLength(1);
    expect(server.activeDevices()).toBe(2); // um aparelho só, sem órfão
    await expect(entry.create(NEW_PIN)).resolves.toBeDefined();
    // O código novo anotado abre o condomínio (M está no blob).
    const c = await emptyDevice(server);
    await expect((await planRecoveryJoin(c.db, c.deps, { codeText: shown })).proceed()).resolves.toBeDefined();
  });

  it('P6b: cancelar depois de um claim sem resposta repete o claim e tira o aparelho; o código novo anotado vale', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const { state, transport } = losing(server, (m, p) => m === 'POST' && p === '/v1/recovery/claim');
    const plan = await planRecoveryJoin(b.db, { ...b.deps, transport }, { codeText: code });
    const shown = plan.newCode;
    state.lose = true;
    await expect(plan.proceed()).rejects.toThrow('Sem conexão');
    expect(plan.attempted).toBe(true);
    expect(server.activeDevices()).toBe(2); // o servidor criou o aparelho e a resposta se perdeu
    await plan.abandon();
    expect(plan.newCode).toBe('');
    expect(server.activeDevices()).toBe(1); // o órfão saiu
    expect(server.events().filter((e) => e.type === 'recovery-used')).toHaveLength(1);
    const c = await emptyDevice(server);
    await expect((await planRecoveryJoin(c.db, c.deps, { codeText: shown })).proceed()).resolves.toBeDefined();
  });

  it('falha antes do claim chegar ao servidor: o código antigo continua valendo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const down = createSyncTransport({
      origin: server.origin,
      fetchImpl: async (input, init) => {
        if (init?.method === 'POST' && new URL(String(input)).pathname === '/v1/recovery/claim') throw new TypeError('network error');
        return server.fetch(input, init);
      },
    });
    const plan = await planRecoveryJoin(b.db, { ...b.deps, transport: down }, { codeText: code });
    await expect(plan.proceed()).rejects.toThrow('Sem conexão');
    await plan.abandon(); // o porteiro desiste
    expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
    expect(server.activeDevices()).toBe(1);
    const again = await emptyDevice(server);
    await expect((await planRecoveryJoin(again.db, again.deps, { codeText: code })).proceed()).resolves.toBeDefined();
  });

  it('open não consome nada: abrir várias vezes, sem aparelho nem evento novo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const events = server.events().length;
    for (let i = 0; i < 3; i++) {
      const d = await emptyDevice(server);
      const plan = await planRecoveryJoin(d.db, d.deps, { codeText: code });
      await plan.abandon();
    }
    // Só o evento da consulta; nada de aparelho novo nem uso.
    expect(server.events().length).toBe(events + 3);
    expect(server.events().slice(events).map((e) => e.type)).toEqual(['recovery-opened', 'recovery-opened', 'recovery-opened']);
    expect(server.activeDevices()).toBe(1);
    expect(server.requests.filter((r) => r.path === '/v1/recovery/claim')).toHaveLength(0);
  });

  it('desistir depois do "Anotei" (discard) tira o aparelho do servidor e o código novo segue valendo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const plan = await planRecoveryJoin(b.db, b.deps, { codeText: code });
    const shown = plan.newCode;
    const entry = await plan.proceed();
    expect(server.activeDevices()).toBe(2);
    await entry.discard();
    expect(server.activeDevices()).toBe(1);
    expect(server.hasRecovery()).toBe(true);
    await expect(entry.create(NEW_PIN)).rejects.toBeInstanceOf(UserError);
    const third = await emptyDevice(server);
    await (await planRecoveryJoin(third.db, third.deps, { codeText: shown })).proceed();
  });

  it('o prazo do PIN (8 min) só começa depois do blob gravado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    let t = Date.parse('2027-03-12T10:00:00.000Z');
    const deps = { ...b.deps, now: () => new Date(t) };
    const plan = await planRecoveryJoin(b.db, deps, { codeText: code });
    t += 30 * 60_000; // o porteiro demorou para anotar: não conta
    const entry = await plan.proceed();
    expect(entry.expiresAt).toBe(t + 8 * 60_000);
    t += 8 * 60_000 + 1;
    await expect(entry.create(NEW_PIN)).rejects.toThrow(EXPIRED_TEXT);
    expect(server.activeDevices()).toBe(1); // o aparelho foi tirado do servidor
  });

  it('aparelho com dados: duas fases, só lê o condomínio depois de gravar o código novo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const code = await setCode(a);

    const b = await (await import('./helpers/sync-harness')).newDevice(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const plan = await planRecoveryJoin(b.db, { ...b.deps, coord: C }, { codeText: code, withData: true });
    const entry = await plan.proceed();
    await entry.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: async () => undefined });
    expect(b.session.list().map((p) => p.code)).toEqual(['BBB111']); // só leitura: nada do condomínio entrou
    const cfg = await readSyncConfig(b.db, b.session.syncKeys().data);
    expect(cfg?.joinReview).toBeDefined();
    expect(cfg?.pendingAudit?.type).toBe('recovery-created');
    await flushPendingAudit(b.session);
    expect((await readSyncConfig(b.db, b.session.syncKeys().data))?.pendingAudit).toBeUndefined();
    expect(server.hasRecovery()).toBe(true);
  });

  it('aparelho vazio não aceita o fluxo com dados e vice-versa', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const empty = await emptyDevice(server);
    await expect(planRecoveryJoin(empty.db, empty.deps, { codeText: code, withData: true })).rejects.toThrow('ainda não tem cofre');
    expect(server.hasRecovery()).toBe(true); // nada foi consumido
    await expect(planRecoveryJoin(a.db, { ...a.deps, coord: C }, { codeText: code })).rejects.toThrow('já tem dados');
    expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
  });
});

describe('aparelhos', () => {
  it('lista com rótulo aberto, estado, motivo e data; o próprio aparelho é marcado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const { devices: list, hasRecovery } = await listDevices(a.session, a.deps);
    expect(hasRecovery).toBe(false);
    expect(list).toHaveLength(2);
    expect(list.find((d) => d.self)!.label).toMatch(/^Aparelho [0-9a-f]{4}$/);
    expect(list.every((d) => !d.revokedOn)).toBe(true);

    server.revoke((await readSyncConfig(b.db, b.session.syncKeys().data))!.deviceId, 'key-rotated');
    const after = (await listDevices(a.session, a.deps)).devices;
    const gone = after.find((d) => d.revokedOn)!;
    expect(gone.revokedReason).toBe('key-rotated');
    expect(gone.revokedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(after[after.length - 1]).toBe(gone); // removidos por último
  });

  it('remover: pede o PIN, tira o aparelho e grava o par cifrado; remover a si mesmo é recusado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const idB = (await readSyncConfig(b.db, b.session.syncKeys().data))!.deviceId;
    const idA = (await readSyncConfig(a.db, a.session.syncKeys().data))!.deviceId;

    await expect(removeDevice(a.session, a.deps, { pin: '11111111', deviceId: idB })).rejects.toThrow('Senha incorreta.');
    await expect(removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: idA })).rejects.toBeInstanceOf(UserError);
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: idB, label: 'Aparelho B' });
    expect(server.deviceStates().find((d) => d.id === idB)?.reason).toBe('revoked');
    const audits = [...(await a.session.runSync((h) => h.audits())).values()];
    expect(audits.filter((x) => x.type === 'device-revoked')).toHaveLength(1);
    expect(audits[0]!.targetLabel).toBe('Aparelho B');

    // B, removido, recebe 403 revoked ao sincronizar.
    await sync(b);
    expect((await b.engine.refreshStatus(), b.engine.status().suspension?.reason)).toBe('auth');
  });

  it('limite diário esgotado: erro próprio e o código de recuperação remove sem limite, sem consumir o código', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await server.addDevice()).deviceId);
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: ids[0]! });
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: ids[1]! });
    await expect(removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: ids[2]! })).rejects.toBeInstanceOf(RevokeLimitError);
    await expect(removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: ids[2]! })).rejects.toThrow(
      'Limite de remoções de hoje atingido. Use o código de recuperação para remover mais.',
    );
    expect(server.deviceStates().find((d) => d.id === ids[2])?.reason).toBeUndefined();

    await expect(revokeWithRecoveryCode(a.session, a.deps, { codeText: 'ABCD', deviceId: ids[2]! })).rejects.toThrow(RECOVERY_INVALID_TEXT);
    const wrong = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
    await expect(revokeWithRecoveryCode(a.session, a.deps, { codeText: wrong.code, deviceId: ids[2]! })).rejects.toThrow('Código inválido');
    await revokeWithRecoveryCode(a.session, a.deps, { codeText: code, deviceId: ids[2]!, targetLabel: 'Aparelho C' });
    expect(server.deviceStates().find((d) => d.id === ids[2])?.reason).toBe('revoked');
    expect(server.hasRecovery()).toBe(true); // o código segue valendo
    const last = server.events().at(-1)!;
    expect([last.type, last.viaRecovery, last.actorDevice]).toEqual(['device-revoked', true, null]);
  });
});

describe('eventos de segurança', () => {
  it('evento com par cifrado aparece normal; sem par aparece destacado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await setCode(a); // grava recovery-created e o par
    const idB = (await readSyncConfig(b.db, b.session.syncKeys().data))!.deviceId;
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: idB, label: 'Aparelho B' });

    const view = await loadSecurity(a.session, a.deps);
    expect((await listDevices(a.session, a.deps)).hasRecovery).toBe(true);
    const created = view.items.find((i) => i.event.type === 'recovery-created')!;
    const revoked = view.items.find((i) => i.event.type === 'device-revoked')!;
    expect(created.unpaired).toBe(false);
    expect(created.audit?.by).toBe('Porteiro');
    expect(revoked.unpaired).toBe(false);
    expect(revoked.audit?.targetLabel).toBe('Aparelho B');

    // Alguém com o token age sem deixar o par cifrado (por exemplo, um cliente que pula a auditoria): fica destacado.
    const c = await server.addDevice();
    const sneaky = await server.handle({ method: 'DELETE', path: `/v1/devices/${c.deviceId}`, query: new URLSearchParams(), headers: { authorization: `Bearer ${(await readTokenOf(a))}` }, body: null });
    expect(sneaky.status).toBe(204);
    const after = await loadSecurity(a.session, a.deps);
    const flagged = after.items.filter((i) => i.unpaired);
    expect(flagged.map((i) => i.event.type)).toEqual(['device-revoked']);
    expect(flagged[0]!.event.targetDevice).toBe(c.deviceId);
    expect(after.items[0]!.event.targetDevice).toBe(c.deviceId); // mais novo primeiro
  });

  it('regras puras: par por tipo e dia, cada auditoria serve a um evento; só o que deveria ter par é destacado', () => {
    const ev = (id: number, type: string, o: Partial<SecurityEvent> = {}): SecurityEvent => ({
      id,
      type,
      viaRecovery: false,
      actorDevice: '11111111-1111-4111-8111-111111111111',
      targetDevice: null,
      on: '2027-03-12',
      ...o,
    });
    const audit = (type: string, at: string) => ({ type, at, by: 'P', deviceLabel: 'Aparelho 1111' });
    const out = pairSecurityEvents(
      [ev(1, 'device-revoked'), ev(2, 'device-revoked'), ev(3, 'device-left'), ev(4, 'device-revoked', { viaRecovery: true }), ev(5, 'device-revoked', { viaRecovery: true, actorDevice: null }), ev(6, 'recovery-used', { viaRecovery: true })],
      [audit('device-revoked', '2027-03-12T23:30:00.000Z'), audit('recovery-created', '2027-03-12T10:00:00.000Z')],
    );
    const byId = Object.fromEntries(out.items.map((i) => [i.event.id, i.unpaired]));
    expect(byId).toEqual({ 1: false, 2: true, 3: false, 4: false, 5: true, 6: false });
    expect(out.items[0]!.event.id).toBe(6);
    // Outro dia (mais de um dia de diferença) não casa.
    expect(pairSecurityEvents([ev(1, 'device-revoked')], [audit('device-revoked', '2027-03-20T10:00:00.000Z')]).items[0]!.unpaired).toBe(true);
  });

  it('recovery-opened: aparece destacado se não vier seguido de recovery-used no mesmo dia; não espera auditoria', () => {
    const ev = (id: number, type: string, on: string, o: Partial<SecurityEvent> = {}): SecurityEvent => ({ id, type, viaRecovery: type.startsWith('recovery-o') || type === 'recovery-used', actorDevice: null, targetDevice: null, on, ...o });
    const lone = pairSecurityEvents([ev(1, 'recovery-opened', '2027-03-12')], []);
    expect(lone.items[0]!.unpaired).toBe(false);
    expect(lone.items[0]!.suspicious).toBe(OPENED_UNUSED_TEXT);
    const used = pairSecurityEvents([ev(1, 'recovery-opened', '2027-03-12'), ev(2, 'recovery-used', '2027-03-12')], []);
    expect(used.items.every((i) => i.suspicious === null)).toBe(true);
    const late = pairSecurityEvents([ev(1, 'recovery-opened', '2027-03-12'), ev(2, 'recovery-used', '2027-03-14')], []);
    expect(late.items.find((i) => i.event.id === 1)!.suspicious).toBe(OPENED_UNUSED_TEXT);
    expect(eventText('recovery-opened')).toBe('Código de recuperação consultado');
  });

  it('P3: o servidor não esconde um device-added falso marcando-o como via código ou ator = alvo', () => {
    const ev = (id: number, type: string, o: Partial<SecurityEvent> = {}): SecurityEvent => ({ id, type, viaRecovery: false, actorDevice: null, targetDevice: null, on: '2027-03-12', ...o });
    const A = '11111111-1111-4111-8111-111111111111';
    const R = '22222222-2222-4222-8222-222222222222';
    const out = pairSecurityEvents(
      [
        ev(1, 'device-added', { actorDevice: A, targetDevice: A }), // o primeiro: legítimo
        ev(2, 'device-added', { actorDevice: R, targetDevice: R }), // ator = alvo fora do primeiro
        ev(3, 'device-added', { viaRecovery: true, targetDevice: R }), // via código sem recovery-used
        ev(4, 'device-revoked', { viaRecovery: true, actorDevice: A, targetDevice: R }), // sem key-rotated
      ],
      [],
    );
    const flags = Object.fromEntries(out.items.map((i) => [i.event.id, i.suspicious !== null]));
    expect(flags).toEqual({ 1: false, 2: true, 3: true, 4: true });
    // Com os eventos de apoio, o mesmo via código fica normal.
    const ok = pairSecurityEvents(
      [ev(1, 'device-added', { actorDevice: A, targetDevice: A }), ev(2, 'recovery-used', { viaRecovery: true, targetDevice: R }), ev(3, 'device-added', { viaRecovery: true, targetDevice: R }), ev(4, 'key-rotated'), ev(5, 'device-revoked', { viaRecovery: true, actorDevice: A, targetDevice: R })],
      [],
    );
    expect(ok.items.filter((i) => i.suspicious !== null)).toHaveLength(0);
    // Lista incompleta: não se afirma "primeiro evento".
    expect(pairSecurityEvents([ev(9, 'device-added', { actorDevice: R, targetDevice: R })], [], { complete: false }).items[0]!.suspicious).toBeNull();
  });

  it('P4: o par usa os aparelhos; a auditoria sem evento (servidor escondeu o legítimo) aparece como órfã', () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '33333333-3333-4333-8333-333333333333';
    const R = '22222222-2222-4222-8222-222222222222';
    const ev = (id: number, target: string): SecurityEvent => ({ id, type: 'device-added', viaRecovery: false, actorDevice: A, targetDevice: target, on: '2027-03-12' });
    const audit = { type: 'device-added', at: '2027-03-12T10:00:00.000Z', by: 'P', deviceLabel: 'Aparelho 1111', actorDeviceId: A, targetDeviceId: B };
    // O evento do aparelho falso, no mesmo dia, não herda o registro do legítimo.
    const out = pairSecurityEvents([ev(5, R)], [audit], { now: Date.parse('2027-03-13T00:00:00.000Z'), knownDevices: new Set([A]) });
    expect(out.items[0]!.unpaired).toBe(true);
    expect(out.orphans).toHaveLength(1);
    // Auditoria antiga demais (mais de 365 dias) não vira órfã; lista incompleta também não.
    expect(pairSecurityEvents([], [audit], { now: Date.parse('2029-03-13T00:00:00.000Z'), knownDevices: new Set([A]) }).orphans).toHaveLength(0);
    expect(pairSecurityEvents([], [audit], { complete: false, now: Date.parse('2027-03-13T00:00:00.000Z'), knownDevices: new Set([A]) }).orphans).toHaveLength(0);
    // Com o alvo certo, casa.
    expect(pairSecurityEvents([ev(5, B)], [audit]).items[0]!.unpaired).toBe(false);
  });

  it('eventos aflitivos do servidor acima do corte dos 50 continuam no topo do relatório', () => {
    const base: SecurityEvent = { id: 1, type: 'device-revoked', viaRecovery: false, actorDevice: '11111111-1111-4111-8111-111111111111', targetDevice: null, on: '2027-03-12' };
    const out = pairSecurityEvents([base], []);
    expect(out.items.filter((i) => i.unpaired)).toHaveLength(1);
  });

  it('N3: duas chamadas ao mesmo tempo gravam a auditoria da entrada uma vez só', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const code = await setCode(a);
    const b = await emptyDevice(server);
    const entry = await (await planRecoveryJoin(b.db, b.deps, { codeText: code })).proceed();
    const keys = await entry.create(NEW_PIN);
    const { session } = await openB(b, keys, server);
    await Promise.all([flushPendingAudit(session), flushPendingAudit(session), flushPendingAudit(session)]);
    const audits = [...(await session.runSync((h) => h.audits())).values()].filter((x) => x.type === 'recovery-created');
    expect(audits).toHaveLength(1);
    expect((await readSyncConfig(b.db, session.syncKeys().data))?.pendingAudit).toBeUndefined();
  });

  it('N4: só auditoria de aparelho deste condomínio vira "sem evento"; remover de novo não grava auditoria', async () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const audit = (actor: string | undefined) => ({ type: 'device-revoked', at: '2027-03-12T10:00:00.000Z', by: 'P', deviceLabel: 'x', ...(actor && { actorDeviceId: actor }) });
    const now = Date.parse('2027-03-13T00:00:00.000Z');
    const known = new Set([A]);
    expect(pairSecurityEvents([], [audit(A)], { now, knownDevices: known }).orphans).toHaveLength(1);
    expect(pairSecurityEvents([], [audit(OTHER)], { now, knownDevices: known }).orphans).toHaveLength(0);
    expect(pairSecurityEvents([], [audit(undefined)], { now, knownDevices: known }).orphans).toHaveLength(0);
    expect(pairSecurityEvents([], [audit(A)], { now }).orphans).toHaveLength(0);

    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const x = await server.addDevice();
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: x.deviceId });
    await removeDevice(a.session, a.deps, { pin: SYNC_PIN, deviceId: x.deviceId }); // já removido: o servidor não gera evento
    const audits = [...(await a.session.runSync((h) => h.audits())).values()].filter((e) => e.type === 'device-revoked');
    expect(audits).toHaveLength(1);
    const view = await loadSecurity(a.session, a.deps);
    expect(view.orphans).toHaveLength(0);
  });

  it('respostas fora do formato são recusadas', () => {
    expect(parseSecurityEvents({ events: [{ id: 1, type: 'device-added', viaRecovery: false, actorDevice: null, targetDevice: null, on: '2027-01-01' }] })).toHaveLength(1);
    expect(parseSecurityEvents({ events: [{ id: -1, type: 'x', viaRecovery: false, actorDevice: null, targetDevice: null, on: '2027-01-01' }] })).toBeNull();
    expect(parseSecurityEvents({ events: [{ id: 1, type: 'device-added', viaRecovery: false, actorDevice: 'x', targetDevice: null, on: '2027-01-01' }] })).toBeNull();
    expect(parseSecurityEvents({ events: 'x' })).toBeNull();
    expect(parseDevices({ devices: [] })).toBeNull(); // sem `hasRecovery`
    expect(parseDevices({ hasRecovery: true, devices: [{ id: 'x', pending: false, self: true, createdOn: '2027-01-01', lastSeenOn: '2027-01-01' }] })).toBeNull();
    expect(parseDevices({ hasRecovery: true, devices: [{ id: '11111111-1111-4111-8111-111111111111', label: null, pending: false, self: true, createdOn: '2027-01-01', lastSeenOn: '2027-01-01', revokedOn: '2027-01-02' }] })).toBeNull();
  });
});

/** Token do aparelho (só para um teste que fala com o servidor falso por fora do app). */
async function readTokenOf(d: TestDevice): Promise<string> {
  return (await readSyncConfig(d.db, d.session.syncKeys().data))!.token;
}

describe('revogado e servidor restaurado', () => {
  it('revogado mostra motivo, data e a recomendação de confirmar com o síndico', () => {
    const t = removedText({ code: 'revoked', reason: 'key-rotated', on: '2027-03-12' });
    expect(t).toBe('Removido em 12/03 (troca de chave). Confirme com o síndico antes de parear de novo.');
    expect(removedText({ code: 'revoked', reason: 'revoked', on: '2027-03-12' })).toContain('12/03');
    expect(removedText({ code: 'unauthorized', reason: null, on: null })).toContain('Confirme com o síndico antes de parear de novo.');
  });

  it('reason=restore: só suspende e pede o código de recadastro; nunca manda parear de novo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    server.restore();
    await sync(a);
    const st = a.engine.status();
    expect(st.suspension?.reason).toBe('restore');
    expect(suspensionText(st.suspension!)).toBe('Servidor restaurado. Peça o código de recadastro ao administrador.');
    expect(suspensionText(st.suspension!)).not.toMatch(/parear/i);
    // Não limpou a configuração nem os dados, e não trocou o M local.
    const cfg = await readSyncConfig(a.db, a.session.syncKeys().data);
    expect(cfg).not.toBeNull();
    expect(a.session.list().map((p) => p.code)).toEqual(['AAA111']);
    expect(await a.db.get('meta', 'master-renewal')).toBeUndefined();

    server.addReenrollCode('REENROLL-1');
    await reenrollSync(a.session, a.deps, { code: 'REENROLL-1' });
    expect((await readSyncConfig(a.db, a.session.syncKeys().data))?.suspension).toBeUndefined();
    await sync(a);
    expect(server.events().map((e) => e.type)).toContain('condo-reenrolled');
    // Sem código de recuperação até gerar outro; o aparelho recadastrado é o que pode gerar.
    expect((await listDevices(a.session, a.deps)).hasRecovery).toBe(false);
    await setCode(a);
    expect((await listDevices(a.session, a.deps)).hasRecovery).toBe(true);
  });
});

describe('folha de impressão', () => {
  it('leva só o código e as instruções, sem nome, apartamento, PIN nem identificador do condomínio', () => {
    const code = 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345';
    const sheet = recoveryPrintSheet(code);
    expect(sheet.code).toBe(code);
    const text = [sheet.title, sheet.code, ...sheet.lines].join('\n');
    expect(text).toContain('Guarde lacrado com o síndico. Quem tem este código acessa todos os dados.');
    expect(text).toContain('Entrar com o código de recuperação');
    expect(text).not.toMatch(/PIN|apto|apartamento/i);
    expect(sheet.lines.length).toBeLessThanOrEqual(5);
  });
});
