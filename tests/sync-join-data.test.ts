import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptJson, openVault } from '../src/crypto/vault';
import { UserError } from '../src/errors';
import { findPendingDuplicates } from '../src/domain/duplicates';
import { JOIN_SETTINGS_AT } from '../src/domain/sync-config';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { readVaultHeader } from './helpers/header';
import { Session } from '../src/db/session';
import { createSyncEngine } from '../src/db/sync-engine';
import { PIN_WINDOW_MS, startJoin, type JoinDeps, type JoinReceived } from '../src/db/sync-join';
import { approveJoin, readJoinReview } from '../src/db/sync-join-review';
import { clearLocalSync } from '../src/db/sync-local';
import { startPairing } from '../src/db/sync-pair-host';
import { leaveSync } from '../src/db/sync-setup';
import { quarantineKey, readSyncConfig, sealSyncConfig } from '../src/db/sync-store';
import { createSyncTransport } from '../src/db/sync-transport';
import { exportV3 } from './helpers/backup-fixtures';
import { createFakeSyncServer, type FakeSyncServer } from './helpers/fake-sync-server';
import { activeDeviceV2, C, newDeviceV2, pairDevice, pkgInput, SYNC_PIN, sync, tinyPng, type TestDevice } from './helpers/sync-harness';

/**
 * ID-038: aparelho que já tem dados entra num condomínio. Fase 1 (só leitura: backup, recifragem, pull) e fase 2
 * ("Enviar meus dados": marca e envia). Duplicatas sinalizadas, LWW nos contatos, reparear.
 */

afterEach(() => vi.restoreAllMocks());

const PHONE_A = '11987654321';
const PHONE_B = '11912345678';
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const codes = (d: TestDevice): string[] => d.session.list().map((p) => p.code).sort();
const noBackup = async (): Promise<void> => undefined;

/** Deixa a configuração de sincronização do aparelho suspensa (como depois de um 401/403 ainda não confirmado). */
async function suspendConfig(d: TestDevice): Promise<void> {
  const dk = d.session.syncKeys().data;
  const cfg = (await readSyncConfig(d.db, dk))!;
  await d.db.put('meta', await sealSyncConfig(dk, { ...cfg, suspension: { reason: 'auth', since: new Date().toISOString() } }), 'sync-config');
}

/** A (sincronizado) abre o pareamento; B (com cofre e dados) reivindica, A confirma e B recebe o resultado. */
async function pairWithData(a: TestDevice, b: TestDevice, deps?: Partial<JoinDeps>): Promise<JoinReceived> {
  const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
  const joinDeps: JoinDeps = { ...b.deps, coord: C, sleep: async () => undefined, ...deps };
  const attempt = await startJoin(b.db, joinDeps, { qrText: host.qr, withData: true });
  expect(await host.poll()).toBe('claimed');
  expect(await host.confirm(attempt.code)).toEqual({ ok: true });
  return attempt.receive();
}

/** Fase 1 completa: entra só lendo e roda o primeiro sync (que só baixa). */
async function join(a: TestDevice, b: TestDevice, saveBackup: (blob: Blob) => Promise<void> = noBackup): Promise<void> {
  const received = await pairWithData(a, b);
  await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup });
  await sync(b);
}

const converge = async (...ds: TestDevice[]): Promise<void> => {
  for (let i = 0; i < 2; i++) for (const d of ds) await sync(d);
};

/** Fase 1 + "Enviar meus dados" + convergência. */
async function joinAndApprove(a: TestDevice, b: TestDevice) {
  await join(a, b);
  const report = await approveJoin(b.session, b.clock.now);
  await converge(a, b);
  return report;
}

/** Pedidos de escrita de itens ao servidor (push). */
const pushesOf = (server: FakeSyncServer): number => server.requests.filter((r) => r.method !== 'GET' && /\/v1\/(items|push|sync)/.test(r.path)).length;

describe('fase 1: só leitura', () => {
  it('B entra, baixa o condomínio e NADA do que é dele sai; A não vê nada de B', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await a.session.receive(pkgInput('AAA222', '102'));
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await b.session.saveContact('', '201', [{ phone: PHONE_B }]);

    const before = pushesOf(server);
    const backups: Blob[] = [];
    await join(a, b, async (blob) => void backups.push(blob));
    expect(backups).toHaveLength(1);
    expect(backups[0]!.size).toBeGreaterThan(0);
    expect(pushesOf(server)).toBe(before);

    // Nada do condomínio entrou no cofre de B, e nada de B saiu.
    expect(codes(b)).toEqual(['BBB111']);
    expect(await b.db.count('sync')).toBe(0);
    expect((await readSyncConfig(b.db, b.session.syncKeys().data))?.cursor).toBe(0);
    await sync(a);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);

    const review = (await readJoinReview(b.session))!;
    expect(review.ready).toBe(true);
    expect(review.condo.packages).toBe(2);
    expect(review.condo.units).toEqual(['Apto 101', 'Apto 102']);
    expect(review.outgoing).toEqual({ packages: 1, signatures: 0, phones: 1 });
    expect(review.condoLabel).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);

    const headerB = (await readVaultHeader(b.db))!;
    const again = await Session.open(b.db, await openVault(SYNC_PIN, headerB), C);
    expect(again.list().map((p) => p.code).sort()).toEqual(['BBB111']);
    expect(again.syncEnabled).toBe(true);
  });

  it('o motor continua só lendo em ciclos seguintes, mesmo com edição local, até aprovar', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await join(a, b);
    await b.session.receive(pkgInput('BBB222', '202')); // edição durante a revisão: fica local
    await sync(b);
    await sync(a);
    expect(codes(a)).toEqual([]);
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(codes(a)).toEqual(['BBB111', 'BBB222']);
  });

  it('aprovar antes de o primeiro download terminar é recusado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    const received = await pairWithData(a, b);
    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    expect((await readJoinReview(b.session))!.ready).toBe(false);
    await expect(approveJoin(b.session)).rejects.toThrow(/baixar/);
  });
});

describe('fase 2: enviar meus dados', () => {
  it('união de dois aparelhos com dados diferentes: os dois convergem e nada se perde', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await a.session.receive(pkgInput('AAA222', '102'));
    await a.session.saveContact('', '101', [{ phone: PHONE_A }]);
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await b.session.receive(pkgInput('BBB222', '202'));
    await b.session.saveContact('', '201', [{ phone: PHONE_B }]);

    await joinAndApprove(a, b);
    const all = ['AAA111', 'AAA222', 'BBB111', 'BBB222'];
    expect(codes(a)).toEqual(all);
    expect(codes(b)).toEqual(all);
    for (const d of [a, b]) expect((await d.session.listContacts()).map((c) => c.unit).sort()).toEqual(['101', '201']);
    expect((await readSyncConfig(b.db, b.session.syncKeys().data))?.joinReview).toBeUndefined();
    expect(await readJoinReview(b.session)).toBeNull();
  });

  it('mesma etiqueta pendente nos dois aparelhos: sinalizada, nunca apagada nem fundida', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('DUP001', '101'));
    await a.session.receive(pkgInput('SOLO-A', '102'));
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('DUP001', '101'));
    await b.session.receive(pkgInput('SOLO-B', '103'));
    await joinAndApprove(a, b);

    for (const d of [a, b]) {
      expect(d.session.list()).toHaveLength(4);
      const groups = findPendingDuplicates(d.session.list());
      expect(groups.map((g) => g.code)).toEqual(['DUP001']);
      expect(groups[0]!.packages).toHaveLength(2);
      expect(groups[0]!.sameUnit).toBe(true);
    }
    const g = findPendingDuplicates(a.session.list())[0]!;
    await a.session.close(g.suggestedCancelId!, 'cancelado', 'etiqueta repetida');
    await converge(a, b);
    for (const d of [a, b]) {
      expect(findPendingDuplicates(d.session.list())).toEqual([]);
      expect(d.session.list()).toHaveLength(4);
      expect(d.session.get(g.suggestedCancelId!)?.status).toBe('cancelado');
    }
  });

  it('etiqueta repetida só entre uma baixada e uma pendente não é sinalizada', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const first = await a.session.receive(pkgInput('REUSE1', '101'));
    await a.session.close(first.id, 'devolvido', 'teste');
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('REUSE1', '101'));
    await joinAndApprove(a, b);
    expect(a.session.list()).toHaveLength(2);
    expect(findPendingDuplicates(a.session.list())).toEqual([]);
  });

  it('contatos: vale a edição mais recente (LWW), nos dois aparelhos', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.saveContact('', '301', [{ phone: PHONE_A }]);
    await a.session.saveContact('', '302', [{ phone: PHONE_A }]);
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.saveContact('', '301', [{ phone: PHONE_A }]);
    await tick();
    await a.session.saveContact('', '302', [{ phone: PHONE_B }]); // A é mais nova em 302
    await tick();
    await b.session.saveContact('', '301', [{ phone: PHONE_B }]); // B é mais nova em 301
    await sync(a);
    await joinAndApprove(a, b);
    for (const d of [a, b]) {
      const byUnit = new Map((await d.session.listContacts()).map((c) => [c.unit, c.entries.map((e) => e.phone)]));
      expect(byUnit.get('301')).toEqual([PHONE_B]);
      expect(byUnit.get('302')).toEqual([PHONE_B]);
    }
  });
});

describe('a fase 1 não grava nada que venha do condomínio', () => {
  it('contato remoto mais novo e encomenda remota: a revisão não muda o local; sair não deixa nada; enviar converge', async () => {
    const make = async () => {
      const server = createFakeSyncServer();
      const a = await activeDeviceV2(server);
      const b = await newDeviceV2(server);
      await b.session.saveContact('', '301', [{ phone: PHONE_A }]);
      await tick();
      await a.session.saveContact('', '301', [{ phone: PHONE_B }]); // o do condomínio é mais novo
      await a.session.receive(pkgInput('REMOTE1', '101'));
      await sync(a);
      return { a, b };
    };
    // Revisão e depois "Não enviar e sair": nada do remoto fica no aparelho.
    {
      const { a, b } = await make();
      await join(a, b);
      await sync(b);
      expect((await b.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_A]);
      expect(codes(b)).toEqual([]);
      expect((await readJoinReview(b.session))!.condo.packages).toBe(1);
      await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
      expect(codes(b)).toEqual([]);
      expect((await b.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_A]);
      const reopened = await Session.open(b.db, await openVault(SYNC_PIN, (await readVaultHeader(b.db))!), C);
      expect(reopened.list()).toEqual([]);
      expect(await b.db.count('sync')).toBe(0);
    }
    // Revisão e depois "Enviar": tudo converge (o contato mais novo é o do condomínio).
    {
      const { a, b } = await make();
      await join(a, b);
      expect((await b.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_A]);
      await approveJoin(b.session, b.clock.now);
      await converge(a, b);
      for (const d of [a, b]) {
        expect(codes(d)).toEqual(['REMOTE1']);
        expect((await d.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_B]);
      }
    }
  });

  it('a contagem do que será enviado é recalculada ao aprovar: dados novos durante a revisão pedem nova conferência', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await join(a, b);
    const seen = (await readJoinReview(b.session))!.outgoing;
    expect(seen.packages).toBe(1);
    await b.session.receive(pkgInput('BBB222', '202'));
    await expect(approveJoin(b.session, b.clock.now, seen)).rejects.toThrow(/mudaram/);
    expect(await readJoinReview(b.session)).not.toBeNull();
    const fresh = (await readJoinReview(b.session))!.outgoing;
    expect(fresh.packages).toBe(2);
    await approveJoin(b.session, b.clock.now, fresh);
    await converge(a, b);
    expect(codes(a)).toEqual(['BBB111', 'BBB222']);
  });

  it('o backup obrigatório marca o lastBackupAt', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    expect(b.session.settings.lastBackupAt).toBeUndefined();
    await join(a, b);
    expect(b.session.settings.lastBackupAt).toBeDefined();
  });

  it('com a sincronização ativa no mesmo condomínio a entrada é recusada: saia antes', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await pairDevice(a);
    const received = await pairWithData(a, b);
    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup })).rejects.toThrow(/Saia da sincronização/);
  });
});

describe('tetos da prévia e a flag da lista de aptos', () => {
  it.each([
    ['encomendas', { packages: 1 }],
    ['páginas', { pages: 0 }],
  ])('prévia que bate no teto de %s fica incompleta e a aprovação é recusada', async (_n, reviewLimits) => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await a.session.receive(pkgInput('AAA222', '102'));
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const received = await pairWithData(a, b);
    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    const limited = createSyncEngine(b.session, { transport: b.transport, origin: server.origin, now: () => b.clock.now, reviewLimits });
    await limited.syncNow({ manual: true });
    const review = (await readJoinReview(b.session))!;
    expect(review.incomplete).toBe(true);
    await expect(approveJoin(b.session, b.clock.now)).rejects.toThrow(/conferir tudo/);
    expect(await readJoinReview(b.session)).not.toBeNull();
    // Sem teto, a prévia completa libera a aprovação.
    await sync(b);
    expect((await readJoinReview(b.session))!.incomplete).toBe(false);
    await approveJoin(b.session, b.clock.now);
  });

  it('joinKeepUnitList só some no fim de um ciclo que começou sem revisão', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.updateSettings({ unitList: ['A|101'] });
    await join(a, b);
    const dk = b.session.syncKeys().data;
    // Ciclo de revisão com a flag já gravada (a aprovação acabou de gravá-la): a flag fica.
    const cfg = (await readSyncConfig(b.db, dk))!;
    await b.db.put('meta', await sealSyncConfig(dk, { ...cfg, joinKeepUnitList: true }), 'sync-config');
    await sync(b);
    expect((await readSyncConfig(b.db, dk))?.joinKeepUnitList).toBe(true);
    // Depois da aprovação, o primeiro ciclo aplica o pull de verdade e então apaga a flag, mantendo a lista local.
    await approveJoin(b.session, b.clock.now);
    expect((await readSyncConfig(b.db, dk))?.joinKeepUnitList).toBe(true);
    await sync(b);
    expect((await readSyncConfig(b.db, dk))?.joinKeepUnitList).toBeUndefined();
    expect(b.session.settings.unitList).toEqual(['A|101']);
  });
});

describe('ajustes do condomínio', () => {
  it('os do condomínio vencem os padrões de quem entra, e um condoUpdatedAt herdado é ignorado', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.updateSettings({ retentionDays: 365 });
    await sync(a);
    const b = await pairDevice(a); // já foi do condomínio: tem um condoUpdatedAt "de verdade"
    await b.session.updateSettings({ retentionDays: 90 });
    expect(b.session.settings.condoUpdatedAt).not.toBe(JOIN_SETTINGS_AT);
    await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
    const received = await pairWithData(a, b);
    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    expect(b.session.settings.condoUpdatedAt).toBe(JOIN_SETTINGS_AT);
    await sync(b);
    expect(b.session.settings.retentionDays).toBe(90); // durante a revisão nada do condomínio é aplicado
    const review = (await readJoinReview(b.session))!;
    expect(review.retention).toEqual({ before: 90, now: 365 });
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(a.session.settings.retentionDays).toBe(365);
    expect(b.session.settings.retentionDays).toBe(365);
  });

  it('condomínio sem lista de aptos: a lista local fica', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.updateSettings({ unitList: ['A|101', 'A|102'] });
    await join(a, b);
    expect(b.session.settings.unitList).toEqual(['A|101', 'A|102']);
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(b.session.settings.unitList).toEqual(['A|101', 'A|102']); // o condomínio não tem lista: a local fica
  });
});

describe('falhas antes do commit não perdem nada', () => {
  it('backup que não foi entregue: nada é recifrado, nada é marcado, dá para tentar de novo', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const headerBefore = (await readVaultHeader(b.db))!;
    const received = await pairWithData(a, b);

    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: async () => Promise.reject(new UserError('sem espaço')) })).rejects.toThrow(/sem espaço/);
    const headerAfter = (await readVaultHeader(b.db))!;
    expect(headerAfter).toEqual(headerBefore);
    expect(await readSyncConfig(b.db, (await openVault(SYNC_PIN, headerAfter)).data)).toBeNull();
    expect(b.session.syncEnabled).toBe(false);
    expect(await b.db.count('sync')).toBe(0);
    const reopened = await Session.open(b.db, await openVault(SYNC_PIN, headerAfter), C);
    expect(reopened.list().map((p) => p.code)).toEqual(['BBB111']);

    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    await sync(b);
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(codes(a)).toEqual(['BBB111']);
  });

  it('falha no meio da recifragem (commit): o cofre antigo continua intacto e a entrada pode ser refeita', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await b.session.saveContact('', '201', [{ phone: PHONE_B }]);
    const headerBefore = (await readVaultHeader(b.db))!;
    const received = await pairWithData(a, b);

    const put = IDBObjectStore.prototype.put as (...a: unknown[]) => IDBRequest;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === 'meta' && args[1] === 'sync-config') throw new Error('falha simulada');
      return put.apply(this, args);
    } as never);
    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup })).rejects.toThrow();
    vi.restoreAllMocks();

    const headerAfter = (await readVaultHeader(b.db))!;
    expect(headerAfter).toEqual(headerBefore);
    const old = await Session.open(b.db, await openVault(SYNC_PIN, headerAfter), C);
    expect(old.list().map((p) => p.code)).toEqual(['BBB111']);
    expect((await old.listContacts()).map((c) => c.unit)).toEqual(['201']);
    expect(await readSyncConfig(b.db, (await openVault(SYNC_PIN, headerAfter)).data)).toBeNull();

    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    await sync(b);
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(codes(a)).toEqual(['AAA111', 'BBB111']);
    expect(codes(b)).toEqual(['AAA111', 'BBB111']);
  });

  it('cancelar durante o backup vale até o commit: nada muda', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const headerBefore = (await readVaultHeader(b.db))!;
    const received = await pairWithData(a, b);
    const ctl = new AbortController();
    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, signal: ctl.signal, saveBackup: async () => void ctl.abort() })).rejects.toThrow(/cancelado/);
    expect(await readVaultHeader(b.db)).toEqual(headerBefore);
    expect(b.session.syncEnabled).toBe(false);
  });

  it('prazo vencido durante o backup: não recifra e o aparelho sai do servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const headerBefore = (await readVaultHeader(b.db))!;
    const received = await pairWithData(a, b);
    expect(server.activeDevices()).toBe(2);
    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: async () => b.clock.advance(PIN_WINDOW_MS + 1000) })).rejects.toThrow(/tempo/i);
    expect(await readVaultHeader(b.db)).toEqual(headerBefore);
    expect(server.activeDevices()).toBe(1);
  });

  it('PIN errado ou curto: nenhum backup, nenhuma troca', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const headerBefore = (await readVaultHeader(b.db))!;
    const received = await pairWithData(a, b);
    let backups = 0;
    const saveBackup = async (): Promise<void> => void backups++;
    await expect(received.joinWithData(b.session, { pin: '00000000', saveBackup })).rejects.toThrow();
    await expect(received.joinWithData(b.session, { pin: '1234', saveBackup })).rejects.toThrow(/8 ou mais caracteres/);
    expect(backups).toBe(0);
    expect(await readVaultHeader(b.db)).toEqual(headerBefore);
  });

  it('aparelho com registro corrompido não entra (repare antes) e nada muda', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    const stored = (await b.db.getAll('packages'))[0]!;
    await b.db.put('packages', { ...stored, data: new ArrayBuffer(stored.data.byteLength) });
    const reopened = await Session.open(b.db, await openVault(SYNC_PIN, (await readVaultHeader(b.db))!), C);
    const received = await pairWithData(a, { ...b, session: reopened });
    const headerBefore = (await readVaultHeader(b.db))!;
    await expect(received.joinWithData(reopened, { pin: SYNC_PIN, saveBackup: noBackup })).rejects.toThrow(/corrompidos/);
    expect(await readVaultHeader(b.db)).toEqual(headerBefore);
  });

  it('sincronizando ativamente com OUTRO condomínio: recusa, e nada muda', async () => {
    const a = await activeDeviceV2(createFakeSyncServer());
    const b = await activeDeviceV2(createFakeSyncServer()); // condomínio próprio, ativo
    await b.session.receive(pkgInput('BBB111', '201'));
    const headerBefore = (await readVaultHeader(b.db))!;
    const deps = { transport: createSyncTransport({ origin: a.server.origin, fetchImpl: a.server.fetch }) };
    const received = await pairWithData(a, b, deps);
    await expect(received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup })).rejects.toThrow(/Saia da sincronização/);
    expect(await readVaultHeader(b.db)).toEqual(headerBefore);
  });
});

describe('o que sobra do condomínio antigo', () => {
  /** Grava uma quarentena do condomínio antigo, cifrada com a chave do aparelho. */
  async function plantQuarantine(d: TestDevice): Promise<string> {
    const key = quarantineKey('sig', 'abc');
    const rec = { id: 'abc', ...(await encryptJson(d.session.syncKeys().data, { x: 1 }, 'quarantine:sig:abc')) };
    await d.db.put('meta', rec, key as never);
    return key;
  }

  it('ao trocar de condomínio (config antiga suspensa), quarentenas e versões anteriores saem', async () => {
    const a = await activeDeviceV2(createFakeSyncServer());
    const b = await activeDeviceV2(createFakeSyncServer());
    const key = await plantQuarantine(b);
    const dk = b.session.syncKeys().data;
    const cfg = (await readSyncConfig(b.db, dk))!;
    await b.db.put('meta', await sealSyncConfig(dk, { ...cfg, suspension: { reason: 'auth', since: new Date().toISOString() } }), 'sync-config');
    const deps = { transport: createSyncTransport({ origin: a.server.origin, fetchImpl: a.server.fetch }) };
    const received = await pairWithData(a, b, deps);
    await received.joinWithData(b.session, { pin: SYNC_PIN, saveBackup: noBackup });
    expect(await b.db.get('meta', key as never)).toBeUndefined();
  });

  it('ao voltar ao mesmo condomínio depois de sair, as quarentenas ficam', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await pairDevice(a);
    await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
    const key = await plantQuarantine(b);
    await join(a, b);
    expect(await b.db.get('meta', key as never)).toBeDefined();
  });
});

describe('interrupções: o servidor nunca sobrescreve o que é daqui', () => {
  /** B esteve no condomínio, saiu e fez, sozinho, uma baixa e uma edição de contato mais nova. */
  async function offlineBWork() {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const p = await a.session.receive(pkgInput('AAA111', '101'));
    await a.session.saveContact('', '301', [{ phone: PHONE_A }]);
    await sync(a);
    const b = await pairDevice(a);
    await sync(b);
    await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
    await tick();
    await b.session.deliver([p.id], 'Fulano', tinyPng());
    await b.session.saveContact('', '301', [{ phone: PHONE_B }]);
    return { server, a, b, id: p.id };
  }

  it('interrompida ANTES de "Enviar meus dados": o pull com o store sync vazio preserva baixa e contato mais novo', async () => {
    const { a, b, id } = await offlineBWork();
    await join(a, b);
    expect(b.session.get(id)?.status).toBe('entregue');
    expect((await b.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_B]);
    await sync(a);
    expect(a.session.get(id)?.status).toBe('aguardando'); // nada subiu
    // Recarregou o app: o estado de revisão continua.
    const reopened = await Session.open(b.db, await openVault(SYNC_PIN, (await readVaultHeader(b.db))!), C);
    expect((await readJoinReview(reopened))?.ready).toBe(true);
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    for (const d of [a, b]) {
      expect(d.session.get(id)?.status).toBe('entregue');
      expect((await d.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_B]);
    }
  });

  it('interrompida DEPOIS de tocar em "Enviar" (a gravação falha): continua em revisão, nada se perde, e repetir funciona', async () => {
    const { a, b, id } = await offlineBWork();
    await join(a, b);
    const put = IDBObjectStore.prototype.put as (...a: unknown[]) => IDBRequest;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === 'meta' && args[1] === 'sync-config') throw new Error('falha simulada');
      return put.apply(this, args);
    } as never);
    await expect(approveJoin(b.session, b.clock.now)).rejects.toThrow();
    vi.restoreAllMocks();
    expect(await readJoinReview(b.session)).not.toBeNull();
    await sync(b); // o motor roda em seguida: ainda só lê
    await sync(a);
    expect(a.session.get(id)?.status).toBe('aguardando');
    expect(b.session.get(id)?.status).toBe('entregue');
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(a.session.get(id)?.status).toBe('entregue');
    expect((await a.session.getContact('', '301'))?.entries.map((e) => e.phone)).toEqual([PHONE_B]);
  });
});

describe('recusar a fase 2: não enviar e sair', () => {
  it('os dados ficam em B, nada vai ao condomínio e o aparelho sai do servidor', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const b = await newDeviceV2(server);
    await b.session.receive(pkgInput('BBB111', '201'));
    await join(a, b);
    expect(server.activeDevices()).toBe(2);

    const out = await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
    expect(out.renewal).toBe('done'); // M local trocado: o M do condomínio não abre mais nada daqui
    expect(b.session.syncEnabled).toBe(false);
    expect(server.activeDevices()).toBe(1);
    expect(codes(b).includes('BBB111')).toBe(true);
    await sync(a);
    expect(codes(a)).toEqual(['AAA111']);
    const reopened = await Session.open(b.db, await openVault(SYNC_PIN, (await readVaultHeader(b.db))!), C);
    expect(reopened.list().some((p) => p.code === 'BBB111')).toBe(true);
  });
});

describe('reparear', () => {
  it('depois de sair: o aparelho volta levando o que fez fora, e tudo converge', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const b = await pairDevice(a);
    await sync(b);
    const left = await leaveSync(b.session, b.deps, { pin: SYNC_PIN });
    expect(left.renewal).toBe('done');
    await b.session.receive(pkgInput('BBB111', '201'));
    await a.session.receive(pkgInput('AAA222', '102'));
    await sync(a);
    await joinAndApprove(a, b);
    const all = ['AAA111', 'AAA222', 'BBB111'];
    expect(codes(a)).toEqual(all);
    expect(codes(b)).toEqual(all);
    expect(findPendingDuplicates(b.session.list())).toEqual([]);
  });

  it('depois de restaurar um backup (a restauração limpa a sincronização)', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    await a.session.receive(pkgInput('AAA111', '101'));
    await sync(a);
    const b = await pairDevice(a);
    await b.session.receive(pkgInput('BBB111', '201'));
    await sync(b);
    const backup = await exportV3(b.db, SYNC_PIN);
    const keys = await restoreBackup(b.db, parseBackup(await backup.text()), SYNC_PIN, C);
    const session = await Session.open(b.db, keys, C);
    await session.setOperator('Porteiro B');
    expect(session.syncEnabled).toBe(false);
    const restored: TestDevice = { ...b, session, engine: createSyncEngine(session, { transport: b.transport, origin: server.origin, now: () => b.clock.now }) };
    await restored.session.receive(pkgInput('BBB222', '202'));
    await joinAndApprove(a, restored);
    const all = ['AAA111', 'BBB111', 'BBB222'];
    expect(codes(a)).toEqual(all);
    expect(codes(restored)).toEqual(all);
  });

  it('depois de remoção ou rotação, com a troca de M local ainda pendente', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await pairDevice(a);
    await b.session.receive(pkgInput('BBB111', '201'));
    await sync(b);
    // O motor confirmou a remoção sem o PIN à mão: config limpa e `master-renewal` pendente.
    await b.session.runSync((h) => clearLocalSync(h, { removed: { reason: 'key-rotated', on: '2026-01-01', code: 'revoked' }, renewMaster: true }));
    expect(await b.session.hasPendingRenewal()).toBe(true);
    await joinAndApprove(a, b);
    expect(await b.session.hasPendingRenewal()).toBe(false);
    expect(codes(a)).toEqual(['BBB111']);
    expect(codes(b)).toEqual(['BBB111']);
  });

  it('configuração velha ainda presente é substituída, sem sobras', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await pairDevice(a);
    await b.session.receive(pkgInput('BBB111', '201'));
    await sync(b);
    const before = await readSyncConfig(b.db, b.session.syncKeys().data);
    await suspendConfig(b);
    await join(a, b);
    const after = await readSyncConfig(b.db, b.session.syncKeys().data);
    expect(after?.deviceId).not.toBe(before?.deviceId);
    expect(after?.joinReview).toBeDefined();
    await approveJoin(b.session, b.clock.now);
    await converge(a, b);
    expect(codes(a)).toEqual(['BBB111']);
  });
});

describe('entrada de aparelho vazio x entrada com dados', () => {
  it('aparelho com cofre não usa a entrada de aparelho vazio', async () => {
    const server = createFakeSyncServer();
    const a = await activeDeviceV2(server);
    const b = await newDeviceV2(server);
    const host = await startPairing(a.session, a.deps, { pin: SYNC_PIN });
    const deps: JoinDeps = { ...b.deps, coord: C, sleep: async () => undefined };
    await expect(startJoin(b.db, deps, { qrText: host.qr })).rejects.toThrow(/já tem dados/);
  });
});
