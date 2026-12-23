import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealEnvelope, sealTombstone } from '../src/crypto/envelope';
import { hmacRid, toHex } from '../src/crypto/keys';
import { encryptJson } from '../src/crypto/vault';
import { toBase64, toBase64Url } from '../src/domain/base64url';
import { readStoredHeader } from '../src/db/vault-header';
import { pkgContext } from '../src/db/contexts';
import { withSyncLock } from '../src/db/coordination';
import { createSyncEngine } from '../src/db/sync-engine';
import { activateSync, applyPendingRenewal, leaveSync } from '../src/db/sync-setup';
import { readSyncConfig } from '../src/db/sync-store';
import { createSyncTransport } from '../src/db/sync-transport';
import type { PackageRecord } from '../src/domain/types';
import { UserError } from '../src/errors';
import { createFakeSyncServer, type FakeSyncServer } from './helpers/fake-sync-server';
import { activeDevice, pairDevice, pkgInput, sync, SYNC_PIN, tinyPng, type TestDevice } from './helpers/sync-harness';

const DAY = 86_400_000;
const cfgOf = (d: TestDevice) => d.session.runSync((h) => readSyncConfig(h.db, h.dataKey));
const codes = (d: TestDevice) => d.session.list().map((p) => p.code).sort();
const liveCount = (s: FakeSyncServer) => [...s.records().values()].filter((r) => !r.deleted).length;
const deadCount = (s: FakeSyncServer) => [...s.records().values()].filter((r) => r.deleted).length;

afterEach(() => vi.unstubAllGlobals());

/** Grava no servidor, como se outro aparelho do condomínio tivesse enviado (mesmas chaves). */
async function injectLive(d: TestDevice, kind: 'pkg' | 'sig' | 'audit' | 'contact', id: string, body: unknown): Promise<number> {
  const k = d.session.syncKeys();
  const rid = await hmacRid(k.rid, kind, id);
  const blob = await sealEnvelope(k.data, d.server.condoId()!, rid, { kind, id, deviceId: crypto.randomUUID(), body });
  return d.server.inject(toHex(rid), toBase64(blob));
}
async function injectTomb(d: TestDevice, kind: 'pkg' | 'sig' | 'audit', id: string): Promise<number> {
  const k = d.session.syncKeys();
  const rid = await hmacRid(k.rid, kind, id);
  const blob = await sealTombstone(k.data, d.server.condoId()!, rid, { kind, id, deviceId: crypto.randomUUID() });
  return d.server.inject(toHex(rid), toBase64(blob), true);
}
const pkgBody = (over: Partial<PackageRecord> = {}): PackageRecord => {
  const at = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    code: 'INJ12345',
    carrier: 'correios',
    block: '',
    unit: '808',
    recipientName: 'Outro',
    status: 'aguardando',
    receivedAt: at,
    receivedBy: 'Outro',
    events: [{ at, by: 'Outro', action: 'recebido' }],
    ...over,
  };
};

describe('servidor atrás do cursor', () => {
  it('head menor que o cursor, mesmo epoch: o motor refaz o resync, nada some e tudo volta ao servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('BEHIND1'));
    await sync(a);
    const total = server.records().size;
    server.rewind(); // disco restaurado: head 0, registros sumiram, mesmo epoch
    await sync(a);
    expect(a.engine.status().state).toBe('idle'); // não fica em "sem conexão" para sempre
    expect(codes(a)).toEqual(['BEHIND1']);
    expect(server.records().size).toBe(total);
    expect((await cfgOf(a))?.resync).toBeUndefined();
  });
});

describe('guarda `sent` com a rev do servidor', () => {
  it('aparelho de origem ignora tombstone de encomenda não expirada e reenvia; aparelho novo recebe a encomenda', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const p = await a.session.receive(pkgInput('SENT1'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    await sync(b);
    b.clock.advance(400 * DAY);
    expect(await b.session.purgeExpired(b.clock.now)).toBe(1);
    await sync(b); // tombstone no servidor
    expect(deadCount(server)).toBeGreaterThanOrEqual(1);
    await sync(a); // A ainda vê a encomenda como viva: ignora o tombstone e reenvia por cima
    expect(codes(a)).toEqual(['SENT1']);
    // exatamente: encomenda + assinatura + ajustes, vivos; o tombstone da encomenda foi coberto
    expect(liveCount(server)).toBe(3);
    const c = await pairDevice(a);
    await sync(c);
    expect(codes(c)).toEqual(['SENT1']);
    expect(c.session.get(p.id)?.status).toBe('entregue');
  });
});

describe('página velha', () => {
  it('Sair no meio do pull: a página é descartada e nada é aplicado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await b.session.receive(pkgInput('STALE1'));
    await sync(b);
    const { leaveSyncLocalOnly } = await import('../src/db/sync-setup');
    let hit = false;
    const wrapped: typeof fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (!hit && String(input).includes('/v1/sync/pull')) {
        hit = true;
        await leaveSyncLocalOnly(a.session, { pin: SYNC_PIN }); // outro fluxo tira a config enquanto a resposta chega
      }
      return res;
    };
    const transport = createSyncTransport({ origin: server.origin, fetchImpl: wrapped });
    const engine = createSyncEngine(a.session, { transport, origin: server.origin, now: () => a.clock.now });
    await engine.syncNow({ manual: true });
    expect(hit).toBe(true);
    expect(codes(a)).toEqual([]); // a página velha não foi aplicada
    expect(await cfgOf(a)).toBeNull();
  });
});

describe('troca do M pendente', () => {
  it('recusa rodar com sincronização válida; com registro corrompido fica bloqueada e só passa com o reparo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('RENEW1'));
    // com sync-config válida: recusa e não mexe em nada
    await a.session.runSync((h) => h.write(['meta'], (tx, add) => void add(tx.objectStore('meta').put({ pending: true }, 'master-renewal'))));
    const before = (await readStoredHeader(a.db))!;
    expect(await applyPendingRenewal(a.session, SYNC_PIN)).toBe('refused');
    expect(await readStoredHeader(a.db)).toEqual(before);
    // sai só localmente (marca de troca pendente) com um registro corrompido
    const { leaveSyncLocalOnly } = await import('../src/db/sync-setup');
    await a.db.put('packages', { id: 'lixo', iv: new Uint8Array(12), data: new ArrayBuffer(32) });
    await a.session.refresh();
    const r = await leaveSyncLocalOnly(a.session, { pin: SYNC_PIN });
    expect(r.renewal).toBe('blocked');
    expect(await a.session.hasPendingRenewal()).toBe(true);
    expect(await applyPendingRenewal(a.session, SYNC_PIN, { dropUnreadable: true })).toBe('done');
    expect(await a.session.hasPendingRenewal()).toBe(false);
    expect(codes(a)).toEqual(['RENEW1']);
  });
});

describe('ressurreição e memória de expurgo', () => {
  it('encomenda baixada vencida pelas próprias datas, sem cópia local, não é adotada (suspeita)', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const old = new Date(Date.now() - 400 * DAY).toISOString();
    const id = crypto.randomUUID();
    await injectLive(a, 'pkg', id, pkgBody({ id, code: 'VELHA123', receivedAt: old, status: 'cancelado', deliveredAt: old, deliveredBy: 'Outro', closedReason: 'teste', events: [{ at: old, by: 'Outro', action: 'recebido' }, { at: old, by: 'Outro', action: 'cancelado' }] }));
    await sync(a);
    expect(codes(a)).toEqual([]);
    expect((await cfgOf(a))?.suspicious).toBe(1);
    await sync(a); // outro ciclo não conta de novo a mesma versão
    expect((await cfgOf(a))?.suspicious).toBe(1);
  });

  it('id expurgado que volta vivo é suspeito, não ressuscita e o tombstone volta ao servidor; a memória dura retenção + 90 dias', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const p = await a.session.receive(pkgInput('RESS1'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    a.clock.advance(400 * DAY);
    expect(await a.session.purgeExpired(a.clock.now)).toBe(1);
    await sync(a);
    // outro aparelho atrasado manda a versão viva de volta
    const live = a.session.list().length === 0 ? pkgBody({ id: p.id, code: 'RESS1' }) : pkgBody();
    await injectLive(a, 'pkg', p.id, live);
    const susBefore = (await cfgOf(a))!.suspicious;
    await sync(a);
    expect(codes(a)).toEqual([]);
    expect((await cfgOf(a))!.suspicious).toBe(susBefore + 1);
    // memória: ainda vale com retenção + 90 dias; depois dela some
    const tombs = async () => (await a.db.getAll('sync')).filter((e) => e.tomb).length;
    expect(await tombs()).toBeGreaterThan(0);
    a.clock.advance(100 * DAY);
    await sync(a);
    expect(await tombs()).toBeGreaterThan(0);
    a.clock.advance(300 * DAY);
    await sync(a);
    expect(await tombs()).toBe(0);
  });

  it('expurgo apaga junto as assinaturas que ficaram órfãs e publica os tombstones', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const p = await a.session.receive(pkgInput('ORF1234'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    expect(await a.db.count('signatures')).toBe(1);
    a.clock.advance(400 * DAY);
    await a.session.purgeExpired(a.clock.now);
    expect(await a.db.count('signatures')).toBe(0);
    await sync(a);
    expect(deadCount(server)).toBe(2); // encomenda e assinatura
  });

  it('purgeExpired com sync conta da vista da baixa (closedSeenAt) e usa a retenção efetiva', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const old = new Date(Date.now() - 100 * DAY).toISOString();
    const id = crypto.randomUUID();
    await injectLive(a, 'pkg', id, pkgBody({ id, code: 'SEEN1234', receivedAt: old, status: 'cancelado', deliveredAt: old, deliveredBy: 'Outro', closedReason: 'teste', events: [{ at: old, by: 'Outro', action: 'recebido' }, { at: old, by: 'Outro', action: 'cancelado' }] }));
    await sync(a); // visto agora: a contagem do prazo começa aqui
    expect(codes(a)).toEqual(['SEEN1234']);
    // pelas datas da baixa (100 dias atrás) já venceria em 181 - 100 = 81 dias; pela vista, só em 181 dias
    expect(await a.session.purgeExpired(new Date(Date.now() + 100 * DAY))).toBe(0);
    expect(await a.session.purgeExpired(new Date(Date.now() + 181 * DAY))).toBe(1);
  });
});

describe('assinatura, quarentena e versão anterior', () => {
  it('PNG local legível vence; o remoto diferente vai para a quarentena e o local volta ao servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const p = await a.session.receive(pkgInput('QUAR123'));
    await a.session.deliver([p.id], 'João', tinyPng(3));
    await sync(a);
    const sid = a.session.get(p.id)!.signatureId!;
    const forged = toBase64Url(tinyPng(9));
    await injectLive(a, 'sig', sid, { png: forged });
    await sync(a);
    const bytes = await a.session.loadSignature(sid);
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(tinyPng(3));
    expect((await a.db.getAllKeys('meta')).some((k) => String(k) === `quarantine:sig:${sid}`)).toBe(true);
    expect((await cfgOf(a))!.suspicious).toBeGreaterThan(0);
    await sync(a);
    expect(a.engine.status().pending).toBe(0);
    // Sair mantém a quarentena e ela continua legível depois da troca de M
    await leaveSync(a.session, a.deps, { pin: SYNC_PIN });
    const rec = await a.db.get('meta', `quarantine:sig:${sid}`);
    expect(rec).toBeDefined();
    const { decryptJson } = await import('../src/crypto/vault');
    await expect(decryptJson(a.session.syncKeys().data, rec as never, `quarantine:sig:${sid}`)).resolves.toBeDefined();
  });

  it('telefone: a versão anterior fica em prev:* quando outro aparelho vence', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await a.session.saveContact('', '501', [{ name: 'Ana', phone: '11999990001' }] as never);
    await sync(a);
    await sync(b);
    await new Promise((r) => setTimeout(r, 5));
    await b.session.saveContact('', '501', [{ name: 'Ana', phone: '11999990002' }] as never);
    await sync(b);
    await sync(a);
    expect((await a.session.getContact('', '501'))?.entries[0]?.phone).toBe('11999990002');
    expect((await a.db.getAllKeys('meta')).some((k) => String(k).startsWith('prev:contact:'))).toBe(true);
  });
});

describe('regressão, data futura, carência e auditoria', () => {
  it('versão velha do servidor (blob antigo) não desfaz a baixa', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const p = await a.session.receive(pkgInput('OLD1234'));
    await sync(a);
    const awaiting = structuredClone(a.session.get(p.id)!);
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    await injectLive(a, 'pkg', p.id, awaiting); // o servidor "volta" a versão aguardando, com rev maior
    await sync(a);
    expect(a.session.get(p.id)?.status).toBe('entregue');
    await sync(a);
    expect(a.engine.status().pending).toBe(0);
  });

  it('data futura (mais de 1 dia) é recusada como suspeita e não é gravada', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const future = new Date(Date.now() + 30 * DAY).toISOString();
    const id = crypto.randomUUID();
    await injectLive(a, 'pkg', id, pkgBody({ id, code: 'FUT1234', receivedAt: future, events: [{ at: future, by: 'Outro', action: 'recebido' }] }));
    await sync(a);
    expect(codes(a)).toEqual([]);
    expect((await cfgOf(a))!.suspicious).toBe(1);
  });

  it('aumento da trava automática por outro aparelho espera 7 dias de carência', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await sync(b);
    const before = b.session.settings.autoLockMinutes;
    await new Promise((r) => setTimeout(r, 5));
    await a.session.updateSettings({ autoLockMinutes: before + 10 });
    await sync(a);
    await sync(b);
    expect(b.session.settings.autoLockMinutes).toBe(before);
    b.clock.advance(8 * DAY);
    await sync(b);
    expect(b.session.settings.autoLockMinutes).toBe(before + 10);
  });

  it('tombstone de auditoria com menos de 365 dias é ignorado e a auditoria volta ao servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const id = await a.session.addAudit({ type: 'device-added', at: new Date().toISOString(), by: 'Porteiro', deviceLabel: 'Aparelho 1' });
    await sync(a);
    await injectTomb(a, 'audit', id);
    await sync(a);
    expect((await a.db.getAllKeys('meta')).some((k) => String(k) === `audit:${id}`)).toBe(true);
    const rid = toHex(await hmacRid(a.session.syncKeys().rid, 'audit', id));
    expect(server.records().get(rid)?.deleted).toBe(false); // a versão viva cobriu o tombstone
  });
});

describe('robustez do motor', () => {
  it('servidor que troca de epoch a cada pull: no máximo duas trocas por ciclo e estado de erro próprio', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('FLIP123'));
    await a.session.receive(pkgInput('FLIP456', '404'));
    server.setPageSize(1); // o resync passa a ter várias páginas
    server.flipEpochOnPull(true);
    await sync(a);
    expect(a.engine.status().state).toBe('error');
    expect(a.engine.status().error).toBe('resync-loop');
    expect(codes(a)).toEqual(['FLIP123', 'FLIP456']);
    server.flipEpochOnPull(false);
    server.setPageSize(1000);
    a.clock.advance(10 * 60_000);
    await sync(a);
    expect(a.engine.status().state).toBe('idle');
  });

  it('abrir a sessão chama resume(): o transporte volta a aceitar requisições depois de um bloqueio', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    a.transport.abortAll();
    await expect(a.transport.request({ method: 'GET', path: '/v1/sync/pull' })).rejects.toThrow();
    createSyncEngine(a.session, { transport: a.transport, origin: server.origin }); // nova sessão/motor
    await a.session.receive(pkgInput('RESUME1'));
    const engine = createSyncEngine(a.session, { transport: a.transport, origin: server.origin });
    await engine.syncNow({ manual: true });
    expect(engine.status().state).not.toBe('error');
    expect(server.records().size).toBeGreaterThan(0);
  });

  it('push abortado depois de o servidor aplicar: o próximo ciclo não duplica nem conta suspeito', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('ABORT12'));
    let lose = true;
    const wrapped: typeof fetch = async (input, init) => {
      const res = await server.fetch(input, init); // o servidor aplica...
      if (lose && String(input).includes('/v1/sync/push')) {
        lose = false;
        throw new TypeError('rede caiu'); // ...mas a resposta se perde
      }
      return res;
    };
    const engine = createSyncEngine(a.session, { transport: createSyncTransport({ origin: server.origin, fetchImpl: wrapped }), origin: server.origin, now: () => a.clock.now });
    await engine.syncNow({ manual: true });
    expect(engine.status().state).toBe('offline');
    expect(server.records().size).toBe(2); // ajustes + encomenda, já aplicados
    a.clock.advance(10 * 60_000);
    await engine.syncNow({ manual: true });
    await engine.syncNow({ manual: true });
    expect(server.records().size).toBe(2);
    expect(engine.status().pending).toBe(0);
    expect((await cfgOf(a))!.suspicious).toBe(0);
    expect((await cfgOf(a))!.refused ?? 0).toBe(0);
  });

  it('withSyncLock: só uma instância roda; a outra recebe null sem esperar', async () => {
    const held = new Set<string>();
    vi.stubGlobal('navigator', {
      locks: {
        request: async (name: string, opts: { ifAvailable?: boolean }, cb: (lock: object | null) => Promise<unknown>) => {
          if (held.has(name)) return cb(null);
          held.add(name);
          try {
            return await cb({});
          } finally {
            held.delete(name);
          }
        },
      },
    });
    let release!: () => void;
    const first = withSyncLock(() => new Promise<string>((r) => (release = () => r('a'))));
    expect(await withSyncLock(async () => 'b')).toBeNull();
    release();
    expect(await first).toBe('a');
    expect(await withSyncLock(async () => 'c')).toBe('c');
  });

  it('com outra aba sincronizando, syncNow devolve busy para reagendar', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: unknown, cb: (l: object | null) => Promise<unknown>) => cb(null) } });
    expect(await a.engine.syncNow({ manual: true })).toBe('busy');
  });
});

describe('ativação', () => {
  it('resposta perdida: a repetição com o mesmo código reaproveita o token e não cria outro condomínio', async () => {
    const server = createFakeSyncServer();
    const { newDevice } = await import('./helpers/sync-harness');
    const d = await newDevice(server);
    server.addEnrollCode('ORFA-1');
    server.loseNextResponse();
    await expect(activateSync(d.session, d.deps, { code: 'ORFA-1', pin: SYNC_PIN })).rejects.toBeInstanceOf(UserError);
    expect(d.session.syncEnabled).toBe(false);
    const keyBefore = (await readStoredHeader(d.db))!;
    await activateSync(d.session, d.deps, { code: 'ORFA-1', pin: SYNC_PIN });
    expect(d.session.syncEnabled).toBe(true);
    expect(server.activeDevices()).toBe(1);
    expect(await readStoredHeader(d.db)).toEqual(keyBefore); // não trocou o M de novo
    expect(await d.db.get('meta', 'pending-activation')).toBeUndefined();
    expect((await cfgOf(d))?.condoId).toBe(server.condoId());
  });

  it('código recusado de verdade descarta a tentativa guardada', async () => {
    const server = createFakeSyncServer();
    const { newDevice } = await import('./helpers/sync-harness');
    const d = await newDevice(server);
    await expect(activateSync(d.session, d.deps, { code: 'NADA-1', pin: SYNC_PIN })).rejects.toBeInstanceOf(UserError);
    expect(await d.db.get('meta', 'pending-activation')).toBeUndefined();
  });

  it('registros antigos são normalizados e ganham signatureHashes ao ativar', async () => {
    const server = createFakeSyncServer();
    const { newDevice } = await import('./helpers/sync-harness');
    const d = await newDevice(server);
    const p = await d.session.receive(pkgInput('NORM123'));
    await d.session.deliver([p.id], 'João', tinyPng());
    const k = d.session.syncKeys();
    // como um registro de antes da sincronização: sem hashes, texto com espaços e data sem milissegundos
    const old: PackageRecord = { ...structuredClone(d.session.get(p.id)!), recipientName: '  Maria  ', receivedAt: '2026-05-01T10:00:00Z' };
    old.events = old.events.map((e) => (e.action === 'recebido' ? { ...e, at: '2026-05-01T10:00:00Z' } : e));
    delete old.signatureHashes;
    old.receivedBy = d.session.get(p.id)!.receivedBy;
    await d.db.put('packages', { id: old.id, ...(await encryptJson(k.data, old, pkgContext(old.id))) });
    await d.session.refresh();
    server.addEnrollCode('NORM-1');
    await activateSync(d.session, d.deps, { code: 'NORM-1', pin: SYNC_PIN });
    const n = d.session.get(p.id)!;
    expect(n.recipientName).toBe('Maria');
    expect(n.receivedAt).toBe('2026-05-01T10:00:00.000Z');
    expect(Object.keys(n.signatureHashes ?? {})).toEqual([n.signatureId]);
    await sync(d);
    expect((await cfgOf(d))!.suspicious).toBe(0);
    expect(liveCount(server)).toBe(3);
  });
});

describe('bloqueio no meio de uma etapa', () => {
  it('depois de encerrada, a sessão não grava nem relê pelo host do motor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const host = await a.session.runSync(async (h) => h);
    a.session.dispose();
    await expect(host.write(['meta'], () => undefined)).rejects.toThrow();
    await expect(host.afterApply()).rejects.toThrow();
    await expect(host.packages()).rejects.toThrow();
    expect(host.isDisposed()).toBe(true);
  });
});
