import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { readStoredHeader } from '../src/db/vault-header';
import { readSyncConfig } from '../src/db/sync-store';
import { UserError } from '../src/errors';
import { createFakeSyncServer } from './helpers/fake-sync-server';
import { activate, activeDevice, newDevice, pairDevice, pkgInput, sync, tinyPng, SYNC_PIN } from './helpers/sync-harness';
import { activateSync } from '../src/db/sync-setup';

const cfgOf = (d: Awaited<ReturnType<typeof newDevice>>) => d.session.runSync((h) => readSyncConfig(h.db, h.dataKey));
const codes = (d: Awaited<ReturnType<typeof newDevice>>) => d.session.list().map((p) => p.code).sort();

describe('ativação', () => {
  it('sem configuração, o motor não faz nenhuma requisição', async () => {
    const server = createFakeSyncServer();
    const d = await newDevice(server);
    await d.session.receive(pkgInput('NADA1'));
    await sync(d);
    await d.engine.refreshStatus();
    expect(server.requests).toHaveLength(0);
    expect(d.engine.status().state).toBe('off');
    expect(d.session.syncEnabled).toBe(false);
  });

  it('PIN curto é recusado antes de qualquer coisa (sem requisição, sem M novo)', async () => {
    const server = createFakeSyncServer();
    const d = await newDevice(server);
    // troca para um PIN de 6 dígitos só neste teste: o cofre já nasce com 8, então simula chamando com PIN curto
    await expect(activateSync(d.session, d.deps, { code: 'X', pin: '123456' })).rejects.toBeInstanceOf(UserError);
    expect(server.requests).toHaveLength(0);
  });

  it('liga: M local novo, condomínio criado (201), tudo marcado e enviado, rótulo cifrado', async () => {
    const server = createFakeSyncServer();
    const d = await newDevice(server);
    const p = await d.session.receive(pkgInput('ATV1'));
    await d.session.deliver([p.id], 'João', tinyPng());
    await d.session.receive(pkgInput('ATV2', '101'));
    const before = (await readStoredHeader(d.db))!;
    await activate(d);
    const after = (await readStoredHeader(d.db))!;
    expect(after.version === 2 && before.version === 2 && after.keyId).not.toEqual(before.version === 2 ? before.keyId : null);
    expect(d.session.syncEnabled).toBe(true);
    expect((await cfgOf(d))?.condoId).toBe(server.condoId());
    expect(d.session.get(p.id)?.signatureHashes).toBeDefined();
    await sync(d);
    expect(d.engine.status().pending).toBe(0);
    // 2 encomendas + 1 assinatura + ajustes do condomínio
    expect(server.records().size).toBe(4);
    expect(server.deviceLabel((await cfgOf(d))!.deviceId)).toBeDefined();
    expect(codes(d)).toEqual(['ATV1', 'ATV2']);
  });

  it('código inválido: nada muda no aparelho', async () => {
    const server = createFakeSyncServer();
    const d = await newDevice(server);
    await expect(activateSync(d.session, d.deps, { code: 'ERRADO', pin: SYNC_PIN })).rejects.toBeInstanceOf(UserError);
    expect(d.session.syncEnabled).toBe(false);
    expect(await cfgOf(d)).toBeNull();
  });
});

describe('convergência entre dois aparelhos', () => {
  it('encomendas, baixa com assinatura, telefones e ajustes chegam ao outro aparelho', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const pa = await a.session.receive(pkgInput('CONV1'));
    await b.session.receive(pkgInput('CONV2', '205'));
    await a.session.saveContact('', '302', [{ name: 'Maria', phone: '11987654321' }] as never);
    await sync(a);
    await sync(b);
    await sync(a);
    expect(codes(a)).toEqual(['CONV1', 'CONV2']);
    expect(codes(b)).toEqual(['CONV1', 'CONV2']);
    await b.session.deliver([pa.id], 'Joana', tinyPng(3));
    await sync(b);
    await sync(a);
    expect(a.session.get(pa.id)?.status).toBe('entregue');
    expect(await a.session.loadSignature(a.session.get(pa.id)!.signatureId!)).toBeDefined();
    expect((await a.session.getContact('', '302'))?.entries).toHaveLength(1);
    await a.session.updateSettings({ retentionDays: 365 });
    await sync(a);
    await sync(b);
    expect(b.session.settings.retentionDays).toBe(365);
  });
});

describe('devolução em lote', () => {
  it('closeMany marca os registros como pendentes e converge para outro aparelho', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const p1 = await a.session.receive(pkgInput('LOTE1'));
    const p2 = await a.session.receive(pkgInput('LOTE2', '110'));
    await sync(a);
    await sync(b);
    expect(a.engine.status().pending).toBe(0);
    await a.session.closeMany([p1.id, p2.id], 'devolvido', 'Parada');
    await a.engine.refreshStatus();
    expect(a.engine.status().pending).toBe(2);
    await sync(a);
    expect(a.engine.status().pending).toBe(0);
    await sync(b);
    expect(b.session.get(p1.id)?.status).toBe('devolvido');
    expect(b.session.get(p2.id)?.events.at(-1)).toMatchObject({ action: 'devolvido', detail: 'Parada' });
  });
});

describe('resiliência e segurança dos dados', () => {
  it('retenção reduzida por outro aparelho fica em carência de 7 dias e depois vale', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await sync(b);
    await a.session.updateSettings({ retentionDays: 60 });
    await sync(a);
    await sync(b);
    expect(b.session.settings.retentionDays).toBe(180);
    await b.engine.refreshStatus();
    expect(b.engine.status().retentionInGrace).toBe(true);
    b.clock.advance(8 * 86_400_000);
    await sync(b);
    expect(b.session.settings.retentionDays).toBe(60);
  });

  it('410, ausência no servidor e epoch novo (backup restaurado) nunca apagam e voltam ao servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const p = await a.session.receive(pkgInput('PERD1'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await a.session.receive(pkgInput('PERD2', '110'));
    await sync(a);
    const total = server.records().size;
    expect(total).toBeGreaterThan(0);

    server.forceResync();
    await sync(a);
    expect(codes(a)).toEqual(['PERD1', 'PERD2']);

    server.records().clear(); // sumiram do servidor sem aviso
    await sync(a);
    expect(codes(a)).toEqual(['PERD1', 'PERD2']); // ausência sozinha não apaga
    const perd2 = a.session.list().find((x) => x.code === 'PERD2')!;
    await a.session.moveToUnit(perd2.id, '', '111'); // uma edição local descobre o registro perdido e reenvia tudo
    await sync(a);
    expect(codes(a)).toEqual(['PERD1', 'PERD2']);
    expect(server.records().size).toBe(total);

    server.changeEpoch({ wipe: true });
    await sync(a);
    expect(codes(a)).toEqual(['PERD1', 'PERD2']);
    expect(server.records().size).toBe(total);
    expect((await cfgOf(a))?.epoch).toBe(server.epoch());
    expect(a.session.get(p.id)?.signatureId).toBeDefined();
  });

  it('um único 401 só suspende (config e dados ficam); a confirmação só vem 60 s depois', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('R401'));
    server.forceUnauthorized(1);
    await sync(a);
    const cfg = await cfgOf(a);
    expect(cfg?.suspension?.reason).toBe('auth');
    expect(a.session.syncEnabled).toBe(true);
    // mesma resposta antes de 60 s: continua suspenso
    server.forceUnauthorized(1);
    a.clock.advance(30_000);
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('auth');
    // resposta válida depois: a suspensão sai
    await sync(a);
    expect((await cfgOf(a))?.suspension).toBeUndefined();
    expect(codes(a)).toEqual(['R401']);
  });

  it('revogado: 403 suspende; confirmação 60 s depois limpa a config, mantém os dados e troca o M no desbloqueio', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('REV1'));
    server.revoke((await cfgOf(a))!.deviceId);
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('auth');
    a.clock.advance(61_000);
    await sync(a);
    expect(await cfgOf(a)).toBeNull();
    expect(a.session.syncEnabled).toBe(false);
    expect(codes(a)).toEqual(['REV1']);
    const keyBefore = (await readStoredHeader(a.db))!;
    const { applyPendingRenewal } = await import('../src/db/sync-setup');
    expect(await applyPendingRenewal(a.session, SYNC_PIN)).toBe('done');
    const keyAfter = (await readStoredHeader(a.db))!;
    expect(keyAfter.version === 2 && keyBefore.version === 2 && keyAfter.keyId).not.toEqual(keyBefore.version === 2 ? keyBefore.keyId : null);
    expect(codes(a)).toEqual(['REV1']);
  });

  it('Sair: avisa o servidor, apaga só a sincronização, mantém os dados e troca a keyId', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('SAIR1'));
    await sync(a);
    const id = (await cfgOf(a))!.deviceId;
    const before = (await readStoredHeader(a.db))!;
    const { leaveSync } = await import('../src/db/sync-setup');
    await leaveSync(a.session, a.deps, { pin: SYNC_PIN });
    expect(a.session.syncEnabled).toBe(false);
    expect(await cfgOf(a)).toBeNull();
    expect(await a.db.count('sync')).toBe(0);
    expect(codes(a)).toEqual(['SAIR1']);
    expect(server.activeDevices()).toBe(0);
    expect(id).toBeDefined();
    const after = (await readStoredHeader(a.db))!;
    expect(after.version === 2 && before.version === 2 && after.keyId).not.toEqual(before.version === 2 ? before.keyId : null);
  });

  it('sem conexão: dados e pendências ficam, e a sincronização volta sozinha depois', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('OFF1'));
    server.failNext(1);
    await sync(a);
    expect(a.engine.status().state).toBe('offline');
    expect(a.engine.status().pending).toBeGreaterThan(0);
    expect(codes(a)).toEqual(['OFF1']);
    a.clock.advance(10 * 60_000);
    await sync(a);
    expect(a.engine.status().pending).toBe(0);
    expect(a.engine.status().state).toBe('idle');
  });

  it('push recusado (`rejected`) não entra em laço: não reenvia até nova edição', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('REJ1'));
    server.rejectPushItems(1);
    await sync(a);
    const pushes = () => server.requests.filter((r) => r.path === '/v1/sync/push').length;
    const n = pushes();
    await sync(a);
    await sync(a);
    expect(pushes()).toBe(n);
    expect((await cfgOf(a))?.refused).toBe(1); // recusa do servidor conta à parte dos suspeitos
    expect((await cfgOf(a))?.suspicious).toBe(0);
    a.clock.advance(10 * 60_000);
    server.changeEpoch(); // resync: o item recusado não volta a ser contado nem enviado
    await sync(a);
    expect((await cfgOf(a))?.refused).toBe(1);
    expect(pushes()).toBe(n);
  });
});

describe('restauração do servidor e chaves', () => {
  it('restore: suspende sem confirmar nem apagar; recadastro com código reenvia tudo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('RST1'));
    await sync(a);
    server.restore({ records: [], head: 0, jseq: 0 });
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('restore');
    a.clock.advance(10 * 60_000);
    await sync(a);
    const cfg = await cfgOf(a);
    expect(cfg?.suspension?.reason).toBe('restore'); // nunca confirma
    expect(codes(a)).toEqual(['RST1']);
    const { reenrollSync } = await import('../src/db/sync-setup');
    server.addReenrollCode('REENROLL-1');
    await expect(reenrollSync(a.session, a.deps, { code: 'ERRADO' })).rejects.toBeInstanceOf(UserError);
    await reenrollSync(a.session, a.deps, { code: 'REENROLL-1' });
    await sync(a);
    expect((await cfgOf(a))?.suspension).toBeUndefined();
    expect(server.records().size).toBeGreaterThanOrEqual(2); // encomenda + ajustes
    expect(codes(a)).toEqual(['RST1']);
  });

  it('jseq menor que o guardado: suspende e não envia nem aplica nada', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    await a.session.receive(pkgInput('JS1'));
    await sync(a);
    await b.session.receive(pkgInput('JS2', '404'));
    await sync(b);
    await sync(a);
    expect((await cfgOf(a))!.jseq).toBeGreaterThan(1);
    await b.session.receive(pkgInput('JS3', '505'));
    await sync(b);
    await a.session.receive(pkgInput('JS4', '606'));
    const sizeBefore = server.records().size;
    server.setJseq(0);
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('jseq');
    expect(codes(a)).not.toContain('JS3');
    expect(server.records().size).toBe(sizeBefore);
  });

  it('key_mismatch com epoch novo: suspende, avisa e não oferece pareamento', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('KM1'));
    server.forceKeyMismatch({ newEpoch: true });
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('key-mismatch-epoch');
    expect(codes(a)).toEqual(['KM1']);
  });

  it('key_mismatch falso (mesmo epoch) só suspende; nada some', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.session.receive(pkgInput('KM2'));
    server.forceKeyMismatch();
    await sync(a);
    expect((await cfgOf(a))?.suspension?.reason).toBe('key-mismatch');
    expect(codes(a)).toEqual(['KM2']);
  });
});

describe('regras de exclusão e conflito', () => {
  const DAY = 86_400_000;

  it('tombstone de encomenda não expirada aqui é ignorado e o registro volta ao servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const p = await a.session.receive(pkgInput('TOMB1'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    await sync(b);
    expect(codes(b)).toEqual(['TOMB1']);
    // A expurga (relógio muito à frente) e publica o tombstone.
    a.clock.advance(400 * DAY);
    expect(await a.session.purgeExpired(a.clock.now)).toBe(1);
    await sync(a);
    expect(codes(a)).toEqual([]);
    // B ainda não vê a encomenda como expirada: ignora o tombstone, mantém e reenvia viva.
    await sync(b);
    expect(codes(b)).toEqual(['TOMB1']);
    await sync(b);
    const live = [...server.records().values()].filter((r) => !r.deleted).length;
    expect(live).toBeGreaterThanOrEqual(2); // encomenda de volta + ajustes (+ assinatura)
  });

  it('tombstone de encomenda já expirada aqui apaga', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const p = await a.session.receive(pkgInput('TOMB2'));
    await a.session.deliver([p.id], 'João', tinyPng());
    await sync(a);
    await sync(b);
    a.clock.advance(400 * DAY);
    b.clock.advance(400 * DAY);
    await a.session.purgeExpired(a.clock.now);
    await sync(a);
    await sync(b);
    expect(codes(b)).toEqual([]);
  });

  it('duas baixas em aparelhos diferentes: as duas ficam no histórico e a tela avisa', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    const b = await pairDevice(a);
    const p = await a.session.receive(pkgInput('DUPL1'));
    await sync(a);
    await sync(b);
    await a.session.deliver([p.id], 'Ana', tinyPng(3));
    await b.session.deliver([p.id], 'Bia', tinyPng(4));
    await sync(a);
    await sync(b);
    await sync(a);
    const { hasConflictingClosures } = await import('../src/domain/merge');
    const pa = a.session.get(p.id)!;
    const pb = b.session.get(p.id)!;
    expect(hasConflictingClosures(pa)).toBe(true);
    expect(pa.events.filter((e) => e.action === 'entregue')).toHaveLength(2);
    expect(pb.events.map((e) => e.action).sort()).toEqual(pa.events.map((e) => e.action).sort());
    expect(pa.status).toBe('entregue');
  });

  it('lotes por tamanho: muitos itens sobem em várias requisições e nada se perde', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    for (let i = 0; i < 105; i++) await a.session.receive(pkgInput(`LOTE${String(i).padStart(3, '0')}`, String(100 + i)));
    const before = server.requests.filter((r) => r.path === '/v1/sync/push').length;
    await sync(a);
    expect(server.requests.filter((r) => r.path === '/v1/sync/push').length - before).toBeGreaterThanOrEqual(2);
    expect(a.engine.status().pending).toBe(0);
    expect(server.records().size).toBeGreaterThanOrEqual(106);
  });
});

describe('estado da sincronização na sessão', () => {
  it('sync-config ilegível não liga a sincronização', async () => {
    const server = createFakeSyncServer();
    const a = await activeDevice(server);
    await a.db.put('meta', { id: 'sync-config', iv: new Uint8Array(12), data: new ArrayBuffer(16) }, 'sync-config');
    await a.session.refresh();
    expect(a.session.syncEnabled).toBe(false);
    expect(await cfgOf(a)).toBeNull();
  });
});
