import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { WrongPinError, type VaultKeys } from '../src/crypto/vault';
import { UserError } from '../src/errors';
import { formatConfirmationCode } from '../src/domain/pairing-confirm';
import { buildPairingQr } from '../src/domain/pairing-qr';
import { condoShortId } from '../src/domain/pairing-wire';
import { openDatabase, readLockout, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { readStoredHeader } from '../src/db/vault-header';
import { openedLockOf } from '../src/db/pin';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { createSyncEngine } from '../src/db/sync-engine';
import { startJoin, QR_USED_TEXT, CANCELLED_TEXT, EXPIRED_TEXT, PIN_WINDOW_MS, type JoinAttempt, type JoinDeps } from '../src/db/sync-join';
import { startPairing, CONFIRMED_NOT_REJECTABLE_TEXT } from '../src/db/sync-pair-host';
import { readSyncConfig } from '../src/db/sync-store';
import { createSyncTransport } from '../src/db/sync-transport';
import { passthroughCoordinator } from '../src/db/coordination';
import { createFakeSyncServer, type FakeSyncServer } from './helpers/fake-sync-server';
import { activeDevice, C, pkgInput, SYNC_PIN, sync, type TestDevice } from './helpers/sync-harness';

/** Servidor falso + aparelho A já sincronizado. */
async function setup(server: FakeSyncServer = createFakeSyncServer()) {
  const a = await activeDevice(server);
  return { server, a };
}

let dbCount = 0;
const emptyDevice = async (server: FakeSyncServer, fetchImpl: typeof fetch = server.fetch) => {
  const db = await openDatabase(`join-${++dbCount}-${Math.random().toString(36).slice(2)}`);
  const transport = createSyncTransport({ origin: server.origin, fetchImpl });
  const deps: JoinDeps = { transport, origin: server.origin, coord: C, sleep: async () => undefined };
  return { db, deps };
};

/** Registro das chamadas de confirmação (corpo e se chegou ao servidor), com falhas programáveis. */
function spyingFetch(server: FakeSyncServer) {
  const confirms: { body: Record<string, unknown>; reachedServer: boolean }[] = [];
  const plan = { failConfirm: [] as ('before' | 'after')[] };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url);
    if (init?.method === 'POST' && /\/confirm$/.test(url.pathname)) {
      const mode = plan.failConfirm.shift();
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (mode === 'before') {
        confirms.push({ body, reachedServer: false });
        throw new TypeError('network error'); // o pedido nem saiu
      }
      confirms.push({ body, reachedServer: true });
      const res = await server.fetch(input, init);
      if (mode === 'after') throw new TypeError('network error'); // o servidor processou, a resposta se perdeu
      return res;
    }
    return server.fetch(input, init);
  };
  return { fetchImpl, confirms, plan };
}

const confirmRequests = (s: FakeSyncServer) => s.requests.filter((r) => r.method === 'POST' && /\/confirm$/.test(r.path));

/** A abre um pareamento, B reivindica. */
async function startPair(a: TestDevice, server: FakeSyncServer, hostDeps = a.deps) {
  const host = await startPairing(a.session, hostDeps, { pin: SYNC_PIN });
  const b = await emptyDevice(server);
  const attempt = await startJoin(b.db, b.deps, { qrText: host.qr });
  return { host, b, attempt };
}

/** B recebe o resultado e cria o cofre com o PIN. */
const enter = async (attempt: JoinAttempt, pin = SYNC_PIN, signal?: AbortSignal) => (await attempt.receive(signal)).create(pin, signal);

async function openB(b: { db: Db; deps: JoinDeps }, keys: VaultKeys, server: FakeSyncServer) {
  const session = await Session.open(b.db, keys, C);
  await session.setOperator('Porteiro B');
  const engine = createSyncEngine(session, { transport: b.deps.transport, origin: server.origin });
  return { session, engine };
}

const wrongOf = (code: string, d = 1): string => String((Number(code) + d) % 1_000_000).padStart(6, '0');

describe('pareamento em duas etapas: caminho feliz', () => {
  it('B entra, vê os dados de A, e o que B cria chega em A', async () => {
    const { server, a } = await setup();
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);

    const { host, b, attempt } = await startPair(a, server);
    expect(await host.poll()).toBe('claimed');
    expect(attempt.code).toMatch(/^\d{6}$/);
    expect(server.pendingDevices()).toBe(1);

    // O porteiro digita, em A, o código que aparece em B (com o espaço de exibição).
    expect(await host.confirm(formatConfirmationCode(attempt.code))).toEqual({ ok: true });
    expect(server.pendingDevices()).toBe(0);
    expect(server.activeDevices()).toBe(2);

    // B mostra o mesmo identificador curto do condomínio que A (formato AB12-CD34).
    const received = await attempt.receive();
    expect(received.condoLabel).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(received.condoLabel).toBe(host.condoLabel);
    expect(received.condoLabel).toBe(condoShortId(server.condoId()!));
    expect(await readVaultHeader(b.db)).toBeUndefined(); // nada gravado antes do PIN

    const keys = await received.create(SYNC_PIN);
    expect((await readStoredHeader(b.db))?.version).toBe(4); // aparelho novo já nasce v4 (fechadura nº 0)
    expect(openedLockOf(keys)).toBe(0);
    const cfg = await readSyncConfig(b.db, keys.data);
    expect(cfg?.condoId).toBe(server.condoId());
    await vi_waitFor(() => server.deviceLabel(cfg!.deviceId) !== undefined); // rótulo enviado em segundo plano

    const { session, engine } = await openB(b, keys, server);
    await engine.syncNow({ manual: true });
    expect(session.list().map((p) => p.code)).toEqual(['AAA111']);

    await session.receive(pkgInput('BBB222', '202'));
    await engine.syncNow({ manual: true });
    await sync(a);
    expect(a.session.list().map((p) => p.code).sort()).toEqual(['AAA111', 'BBB222']);
  });

  it('B espera (202) até A confirmar', async () => {
    const { server, a } = await setup();
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const b = await emptyDevice(server);
    let attempt: JoinAttempt | undefined;
    // O `sleep` injetado faz o papel do porteiro: enquanto B espera, A consulta e confirma.
    const deps: JoinDeps = {
      ...b.deps,
      sleep: async () => {
        if (attempt && (await host.poll()) === 'claimed') await host.confirm(attempt.code);
      },
    };
    attempt = await startJoin(b.db, deps, { qrText: host.qr });
    const keys = await enter(attempt);
    expect(keys.data).toBeDefined();
    expect(server.activeDevices()).toBe(2);
    expect(server.requests.filter((r) => /\/result$/.test(r.path)).length).toBeGreaterThanOrEqual(2); // 202 e depois 200
  });

  it('falhas transitórias do servidor durante a espera não derrubam B', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    await host.confirm(attempt.code);
    server.failNext(2);
    expect((await enter(attempt)).data).toBeDefined();
  });
});

/** Espera uma condição assíncrona curta (tarefas em segundo plano). */
async function vi_waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condição não atendida');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('o confirm só sai com o código conferido', () => {
  it('código errado não confirma', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    expect(await host.confirm(wrongOf(attempt.code))).toEqual({ ok: false, reason: 'mismatch' });
    expect(confirmRequests(server)).toHaveLength(0);
    expect(server.pendingDevices()).toBe(1);
    expect(host.canRetry()).toBe(false);
    // O código certo ainda funciona depois do erro.
    expect(await host.confirm(attempt.code)).toEqual({ ok: true });
    expect(confirmRequests(server)).toHaveLength(1);
  });

  it('3 códigos errados: A cancela sozinho e recusa o aparelho', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    expect(await host.confirm(wrongOf(attempt.code, 1))).toEqual({ ok: false, reason: 'mismatch' });
    expect(await host.confirm(wrongOf(attempt.code, 2))).toEqual({ ok: false, reason: 'mismatch' });
    expect(server.pendingDevices()).toBe(1);
    expect(await host.confirm(wrongOf(attempt.code, 3))).toEqual({ ok: false, reason: 'locked' });
    expect(server.pendingDevices()).toBe(0);
    expect(server.pairingCount()).toBe(0);
    expect(confirmRequests(server)).toHaveLength(0);
    await expect(attempt.receive()).rejects.toThrow(/recusou/);
  });

  it('status já "confirmed": não é conferência nova', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    expect(await host.confirm(attempt.code)).toEqual({ ok: true });
    const before = confirmRequests(server).length;
    // Outro código digitado depois: o servidor já tinha o aparelho como confirmado (não é conferência nova).
    expect(await host.confirm(wrongOf(attempt.code))).toEqual({ ok: false, reason: 'already-confirmed' });
    expect(confirmRequests(server)).toHaveLength(before);
  });

  it('entrada que não são 6 dígitos nem chega ao servidor', async () => {
    const { server, a } = await setup();
    const { host } = await startPair(a, server);
    const before = server.requests.length;
    for (const typed of ['', '12345', '1234567', 'abcdef']) await expect(host.confirm(typed)).rejects.toBeInstanceOf(UserError);
    expect(server.requests.length).toBe(before);
  });

  it.each(['tokenHash', 'deviceId'] as const)('servidor trocando o %s: código diferente, sem confirmar', async (mode) => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    server.tamperPairing(mode);
    expect(await host.confirm(attempt.code)).toEqual({ ok: false, reason: 'mismatch' });
    expect(confirmRequests(server)).toHaveLength(0);
    expect(server.pendingDevices()).toBe(1);
    expect(server.activeDevices()).toBe(1);
  });

  it('falha de rede antes de chegar: o reenvio repete os mesmos valores já conferidos', async () => {
    const { server, a } = await setup();
    const spy = spyingFetch(server);
    const hostDeps = { ...a.deps, transport: createSyncTransport({ origin: server.origin, fetchImpl: spy.fetchImpl }) };
    const { host, b, attempt } = await startPair(a, server, hostDeps);
    spy.plan.failConfirm = ['before'];

    await expect(host.confirm(attempt.code)).rejects.toThrow(/Sem conexão/);
    expect(host.canRetry()).toBe(true);
    await host.retryConfirm();
    expect(host.canRetry()).toBe(false);

    expect(spy.confirms).toHaveLength(2);
    expect(spy.confirms[1]!.body).toEqual(spy.confirms[0]!.body);
    expect(spy.confirms[0]!.body.code).toBe(attempt.code);
    const keys = await enter(attempt);
    expect(spy.confirms[0]!.body.deviceId).toBe((await readSyncConfig(b.db, keys.data))!.deviceId);
    expect(server.activeDevices()).toBe(2);
  });

  it('resposta perdida depois de o servidor confirmar: o reenvio reconhece o resultado, sem confirmar outra coisa', async () => {
    const { server, a } = await setup();
    const spy = spyingFetch(server);
    const hostDeps = { ...a.deps, transport: createSyncTransport({ origin: server.origin, fetchImpl: spy.fetchImpl }) };
    const { host, attempt } = await startPair(a, server, hostDeps);
    spy.plan.failConfirm = ['after'];

    await expect(host.confirm(attempt.code)).rejects.toThrow(/Sem conexão/);
    await host.retryConfirm(); // 404 do servidor (já confirmado) + status "confirmed" = sucesso
    expect(spy.confirms).toHaveLength(2);
    expect(spy.confirms[1]!.body).toEqual(spy.confirms[0]!.body);
    expect(server.activeDevices()).toBe(2);
    expect(host.canRetry()).toBe(false);
  });

  it('sem conferência prévia não há reenvio, e uma nova digitação errada descarta o que estava pendente', async () => {
    const { server, a } = await setup();
    const spy = spyingFetch(server);
    const hostDeps = { ...a.deps, transport: createSyncTransport({ origin: server.origin, fetchImpl: spy.fetchImpl }) };
    const { host, attempt } = await startPair(a, server, hostDeps);

    const before = server.requests.length;
    await expect(host.retryConfirm()).rejects.toBeInstanceOf(UserError);
    expect(server.requests.length).toBe(before);

    spy.plan.failConfirm = ['before'];
    await expect(host.confirm(attempt.code)).rejects.toBeInstanceOf(UserError);
    expect(host.canRetry()).toBe(true);

    expect(await host.confirm(wrongOf(attempt.code, 7))).toEqual({ ok: false, reason: 'mismatch' });
    expect(host.canRetry()).toBe(false);
    const total = spy.confirms.length;
    await expect(host.retryConfirm()).rejects.toBeInstanceOf(UserError);
    expect(spy.confirms).toHaveLength(total);
  });

  it('se o servidor passa a informar outro aparelho depois da conferência, o reenvio é descartado', async () => {
    const { server, a } = await setup();
    const spy = spyingFetch(server);
    const hostDeps = { ...a.deps, transport: createSyncTransport({ origin: server.origin, fetchImpl: spy.fetchImpl }) };
    const { host, attempt } = await startPair(a, server, hostDeps);
    spy.plan.failConfirm = ['before'];
    await expect(host.confirm(attempt.code)).rejects.toBeInstanceOf(UserError);
    expect(host.canRetry()).toBe(true);

    server.tamperPairing('tokenHash');
    await host.poll();
    expect(host.canRetry()).toBe(false);
    const total = spy.confirms.length;
    await expect(host.retryConfirm()).rejects.toBeInstanceOf(UserError);
    expect(spy.confirms).toHaveLength(total);
  });

  it('PIN errado ao criar o pareamento não chama o servidor e conta no bloqueio progressivo', async () => {
    const { server, a } = await setup();
    const before = server.requests.length;
    await expect(startPairing(a.session, a.deps, { pin: '11223344' })).rejects.toBeInstanceOf(WrongPinError);
    expect(server.requests.length).toBe(before);
    expect((await readLockout(a.db)).failures).toBe(1);
    // PIN certo (uma derivação só) zera o bloqueio.
    await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    expect((await readLockout(a.db)).failures).toBe(0);
  });
});

describe('A não fica preso no painel', () => {
  it('pareamento que sumiu do servidor (404) vira "expired" e Não fui eu conta como feito', async () => {
    const { server, a } = await setup();
    const { host } = await startPair(a, server);
    server.dropPairings();
    expect(await host.poll()).toBe('expired');
    await host.reject(); // 404 = objetivo cumprido, sem erro
    await host.reject(); // repetir não faz nada
  });

  it('Não fui eu com o aparelho já confirmado (resposta do confirm perdida) avisa e não rejeita', async () => {
    const { server, a } = await setup();
    const spy = spyingFetch(server);
    const hostDeps = { ...a.deps, transport: createSyncTransport({ origin: server.origin, fetchImpl: spy.fetchImpl }) };
    const { host, attempt } = await startPair(a, server, hostDeps);
    spy.plan.failConfirm = ['after'];
    await expect(host.confirm(attempt.code)).rejects.toThrow(/Sem conexão/);
    await expect(host.reject()).rejects.toThrow(CONFIRMED_NOT_REJECTABLE_TEXT);
    expect(server.requests.filter((r) => /\/reject$/.test(r.path))).toHaveLength(0);
    expect(server.activeDevices()).toBe(2);
  });

  it('pareamento já fechado não deixa gancho: dispose depois do confirm não rejeita nada', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    await host.confirm(attempt.code);
    a.session.dispose();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests.filter((r) => /\/reject$/.test(r.path))).toHaveLength(0);
    expect(server.activeDevices()).toBe(2);
  });

  it('bloquear A (session.dispose) cancela o pareamento no servidor sem esperar resposta', async () => {
    const { server, a } = await setup();
    const { host } = await startPair(a, server);
    expect(await host.poll()).toBe('claimed');
    expect(server.pendingDevices()).toBe(1);
    a.session.dispose();
    await vi_waitFor(() => server.pendingDevices() === 0);
    expect(server.pairingCount()).toBe(0);
    host.abandon(); // depois de terminar não faz nada
  });
});

describe('QR e aparelho de B', () => {
  it('QR já usado: o segundo aparelho recebe a mensagem de QR usado e não vira aparelho pendente', async () => {
    const { server, a } = await setup();
    const { host } = await startPair(a, server);
    const intruder = await emptyDevice(server);
    await expect(startJoin(intruder.db, intruder.deps, { qrText: host.qr })).rejects.toThrow(QR_USED_TEXT);
    expect(server.pendingDevices()).toBe(1);
    expect(await readVaultHeader(intruder.db)).toBeUndefined();
  });

  it('QR vencido: mesma mensagem; B que já esperava recebe "venceu", e A vê "expired"', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    server.expirePairings();
    expect(await host.poll()).toBe('expired');
    await expect(attempt.receive()).rejects.toThrow(/recusado ou venceu/);
    const late = await emptyDevice(server);
    await expect(startJoin(late.db, late.deps, { qrText: host.qr })).rejects.toThrow(QR_USED_TEXT);
  });

  it('QR de outro host ou que não é de pareamento: recusado sem falar com o servidor', async () => {
    const { server } = await setup();
    const b = await emptyDevice(server);
    const secret = new Uint8Array(32).fill(5);
    const id = '3f2b8a40-7c1d-4e5a-9b6f-0a1b2c3d4e5f';
    const before = server.requests.length;
    await expect(startJoin(b.db, b.deps, { qrText: buildPairingQr('https://outro.servidor.test', id, secret) })).rejects.toThrow(/outro servidor/);
    await expect(startJoin(b.db, b.deps, { qrText: 'https://exemplo.com' })).rejects.toThrow(/não é um QR/);
    await expect(startJoin(b.db, b.deps, { qrText: '' })).rejects.toThrow(/não é um QR/);
    expect(server.requests.length).toBe(before);
  });

  it('aparelho precisa estar vazio; senha de 8 ou mais caracteres só é pedida depois do resultado', async () => {
    const { server, a } = await setup();
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const full = await emptyDevice(server);
    await initializeVaultV2(full.db, SYNC_PIN, C); // já tem cofre
    const before = server.requests.length;
    await expect(startJoin(full.db, full.deps, { qrText: host.qr })).rejects.toThrow(/já tem dados/);
    expect(server.requests.length).toBe(before);

    const b = await emptyDevice(server);
    const attempt = await startJoin(b.db, b.deps, { qrText: host.qr });
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    await expect(received.create('482915')).rejects.toThrow(/8 (ou mais )?caracteres/);
    expect(await readVaultHeader(b.db)).toBeUndefined();
    expect((await received.create(SYNC_PIN)).data).toBeDefined(); // o mesmo resultado serve para tentar de novo
  });

  it('Não fui eu: B é recusado, o aparelho pendente some e nada é gravado em B', async () => {
    const { server, a } = await setup();
    const { host, b, attempt } = await startPair(a, server);
    expect(await host.poll()).toBe('claimed');
    await host.reject();
    expect(server.pendingDevices()).toBe(0);
    expect(server.activeDevices()).toBe(1);
    await expect(attempt.receive()).rejects.toThrow(/recusou/);
    expect(await readVaultHeader(b.db)).toBeUndefined();
    expect(confirmRequests(server)).toHaveLength(0);
  });

  it.each(['result-keyId', 'result-condoId'] as const)('servidor mentindo no resultado (%s): B não adota nada e sai do servidor', async (mode) => {
    const { server, a } = await setup();
    const { host, b, attempt } = await startPair(a, server);
    await host.confirm(attempt.code);
    expect(server.activeDevices()).toBe(2);
    server.tamperPairing(mode);
    await expect(attempt.receive()).rejects.toThrow(/não conferem/);
    expect(await readVaultHeader(b.db)).toBeUndefined();
    expect(server.activeDevices()).toBe(1); // o aparelho órfão foi removido (DELETE /v1/devices/me)
  });

  it('desistir no passo do PIN tira o aparelho do servidor', async () => {
    const { server, a } = await setup();
    const { host, attempt } = await startPair(a, server);
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    expect(server.activeDevices()).toBe(2);
    await received.discard();
    expect(server.activeDevices()).toBe(1);
  });
});

describe('prazo da tela do PIN em B', () => {
  it('passados 8 min: create recusa, descarta o resultado e o aparelho sai do servidor', async () => {
    const { server, a } = await setup();
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const b = await emptyDevice(server);
    let now = Date.now();
    const attempt = await startJoin(b.db, { ...b.deps, now: () => new Date(now) }, { qrText: host.qr });
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    expect(received.expiresAt).toBe(now + PIN_WINDOW_MS);
    expect(server.activeDevices()).toBe(2);
    now += PIN_WINDOW_MS + 1000;
    await expect(received.create(SYNC_PIN)).rejects.toThrow(EXPIRED_TEXT);
    expect(server.activeDevices()).toBe(1);
    expect(await readVaultHeader(b.db)).toBeUndefined();
    now -= PIN_WINDOW_MS; // mesmo com o relógio "voltando", o resultado já foi descartado
    await expect(received.create(SYNC_PIN)).rejects.toThrow(EXPIRED_TEXT);
  });

  it('discard solta o resultado: create depois dele não cria nada', async () => {
    const { server, a } = await setup();
    const { host, b, attempt } = await startPair(a, server);
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    await received.discard();
    await expect(received.create(SYNC_PIN)).rejects.toThrow(EXPIRED_TEXT);
    expect(await readVaultHeader(b.db)).toBeUndefined();
  });
});

describe('cancelar em B (corrida)', () => {
  it('cancelar com o GET /result em voo: nada é gravado, mesmo que o resultado chegue', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const ctl = new AbortController();
    let attempt: JoinAttempt | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(typeof input === 'string' ? input : (input as Request).url ?? input);
      if (url.endsWith('/result') && attempt) {
        if ((await host.poll()) === 'claimed') await host.confirm(attempt.code);
        ctl.abort(); // o porteiro tocou em Cancelar em B com o pedido em voo
      }
      return server.fetch(input, init);
    };
    const b = await emptyDevice(server, fetchImpl);
    attempt = await startJoin(b.db, b.deps, { qrText: host.qr });
    await expect(attempt.receive(ctl.signal)).rejects.toThrow(CANCELLED_TEXT);
    expect(await readVaultHeader(b.db)).toBeUndefined();
  });

  it('cancelar entre o PIN e a gravação (já dentro da trava): o cofre não nasce', async () => {
    const { server, a } = await setup();
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const ctl = new AbortController();
    const b = await emptyDevice(server);
    // A trava entre abas aborta no instante em que é pedida, antes de a função de gravação rodar.
    const coord = { ...passthroughCoordinator, withWriteLock: async <T>(fn: () => Promise<T>) => (ctl.abort(), passthroughCoordinator.withWriteLock(fn)) };
    const attempt = await startJoin(b.db, { ...b.deps, coord }, { qrText: host.qr });
    await host.confirm(attempt.code);
    const received = await attempt.receive();
    await expect(received.create(SYNC_PIN, ctl.signal)).rejects.toThrow(CANCELLED_TEXT);
    expect(await readVaultHeader(b.db)).toBeUndefined();
  });

  it('sleep abortável: cancelar acorda a espera na hora', async () => {
    const { server, a } = await setup();
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const ctl = new AbortController();
    const b = await emptyDevice(server);
    const seen: (AbortSignal | undefined)[] = [];
    const deps: JoinDeps = { ...b.deps, sleep: async (_ms, signal) => void (seen.push(signal), ctl.abort()) };
    const attempt = await startJoin(b.db, deps, { qrText: host.qr });
    await expect(attempt.receive(ctl.signal)).rejects.toThrow(CANCELLED_TEXT);
    expect(seen[0]).toBe(ctl.signal);
  });
});
