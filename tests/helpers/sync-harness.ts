import { openVaultLock } from '../../src/crypto/locks';
import { sha256 } from '../../src/crypto/keys';
import { openVault, randomBytes, type VaultKeys } from '../../src/crypto/vault';
import { toBase64Url } from '../../src/domain/base64url';
import { bindSharedLock } from '../../src/db/pin';
import { readStoredHeader, VAULT_EPOCH_KEY } from '../../src/db/vault-header';
import { passthroughCoordinator } from '../../src/db/coordination';
import { openDatabase, type Db } from '../../src/db/database';
import { initializeVault, Session } from '../../src/db/session';
import { initializeVaultV2 } from './vault-v2';
import { createSyncEngine, type SyncEngine } from '../../src/db/sync-engine';
import { activateLocal } from '../../src/db/sync-local';
import { activateSync, type SetupDeps } from '../../src/db/sync-setup';
import { createSyncTransport, type SyncTransport } from '../../src/db/sync-transport';
import { createFakeSyncServer, type FakeSyncServer } from './fake-sync-server';
import { validSyncConfig } from './sync-config';

/** senha de 8+ caracteres: o mínimo para sincronizar. */
export const SYNC_PIN = 'Tomate verde 4829!';
export const C = passthroughCoordinator;
let dbCount = 0;

/** PNG mínimo aceito pela validação de assinatura (45 bytes); `w` varia o conteúdo. */
export function tinyPng(w = 2): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(45);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const v = new DataView(b.buffer);
  v.setUint32(8, 13);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  v.setUint32(16, w);
  v.setUint32(20, 2);
  b.set([0x49, 0x45, 0x4e, 0x44], 37);
  return b;
}

export const pkgInput = (code: string, unit = '302') => ({ code, carrier: 'mercado_livre' as const, block: '', unit, recipientName: 'Maria' });

export interface Clock {
  now: Date;
  advance(ms: number): void;
}

export interface TestDevice {
  db: Db;
  session: Session;
  engine: SyncEngine;
  transport: SyncTransport;
  deps: SetupDeps;
  clock: Clock;
  server: FakeSyncServer;
}

function wire(db: Db, session: Session, server: FakeSyncServer): TestDevice {
  const clock: Clock = {
    now: new Date(),
    advance(ms) {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
  const transport = createSyncTransport({ origin: server.origin, fetchImpl: server.fetch });
  const engine = createSyncEngine(session, { transport, origin: server.origin, now: () => clock.now });
  return { db, session, engine, transport, deps: { transport, origin: server.origin, now: () => clock.now }, clock, server };
}

/** Aparelho novo com cofre v2 (o formato antigo, anterior ao ID-057d) e senha de 8+ caracteres, ainda sem sincronização. */
export async function newDeviceV2(server: FakeSyncServer): Promise<TestDevice> {
  const db = await openDatabase(`sync-${++dbCount}`);
  const keys = await initializeVaultV2(db, SYNC_PIN, C);
  const session = await Session.open(db, keys, C);
  await session.setOperator('Porteiro');
  return wire(db, session, server);
}

/** Aparelho novo com cofre v4 (fechadura 0 com o senha de 8+ caracteres), ainda sem sincronização: o que o app cria hoje. */
export async function newDevice(server: FakeSyncServer): Promise<TestDevice> {
  const db = await openDatabase(`sync-${++dbCount}`);
  const keys = await initializeVault(db, SYNC_PIN, C);
  const session = await Session.open(db, keys, C);
  await session.setOperator('Porteiro');
  return wire(db, session, server);
}

export const newDeviceV4 = newDevice;

/** Liga a sincronização pelo caminho real (código da CLI, PIN, M local novo). */
export async function activate(dev: TestDevice, code = 'ENROLL-1'): Promise<void> {
  dev.server.addEnrollCode(code);
  await activateSync(dev.session, dev.deps, { code, pin: SYNC_PIN });
}

/**
 * Liga a sincronização num aparelho v4 (sem o M local novo de `activateSync`, que o teste de rotação v4 dispensa). Mesmo pedido de `activateSync`, sem o M local
 * novo: cria o condomínio com o keyId do cofre e grava a configuração.
 */
export async function activateV4(dev: TestDevice, code = 'ENROLL-1'): Promise<void> {
  dev.server.addEnrollCode(code);
  const raw = randomBytes(32);
  const res = await dev.transport.request({
    method: 'POST',
    path: '/v1/condos',
    body: { enrollCode: code, keyId: toBase64Url(dev.session.syncKeys().keyId), tokenHash: toBase64Url(await sha256(raw)) },
    accept: [201],
  });
  const body = res.body as { condoId: string; deviceId: string; epoch: string };
  const cfg = validSyncConfig({ condoId: body.condoId, deviceId: body.deviceId, token: toBase64Url(raw), epoch: body.epoch, apiOrigin: dev.server.origin });
  await dev.session.runSync((h) => activateLocal(h, cfg, dev.clock.now));
}

/** Segundo aparelho do mesmo condomínio: mesmo M (cabeçalho copiado, mesmo PIN) e já cadastrado no servidor. */
export async function pairDevice(from: TestDevice): Promise<TestDevice> {
  const { server } = from;
  const db = await openDatabase(`sync-${++dbCount}`);
  const header = (await readStoredHeader(from.db))!;
  await db.put('meta', header, 'vault');
  let keys: VaultKeys;
  if (header.version === 4) {
    // Mesmo M, mesma fechadura 0 e mesmo PIN; o canário vem junto (o cofre v4 exige).
    await db.put('meta', (await from.db.get('meta', VAULT_EPOCH_KEY))!, VAULT_EPOCH_KEY);
    keys = bindSharedLock(await openVaultLock(header, 0, SYNC_PIN));
  } else {
    keys = await openVault(SYNC_PIN, header);
  }
  const session = await Session.open(db, keys, C);
  await session.setOperator('Porteiro B');
  const dev = wire(db, session, server);
  const reg = await server.addDevice();
  const cfg = validSyncConfig({ condoId: server.condoId()!, deviceId: reg.deviceId, token: reg.token, epoch: server.epoch(), apiOrigin: server.origin });
  await session.runSync((h) => activateLocal(h, cfg, dev.clock.now));
  return dev;
}

export const sync = async (d: TestDevice): Promise<void> => void (await d.engine.syncNow({ manual: true }));

/** Igual a `activeDevice`, com cofre v2 (legado): os fluxos que só existem no v2 (troca de chave `v:1`, entrada com dados por `createVaultFromMaster`). */
export async function activeDeviceV2(server = createFakeSyncServer()): Promise<TestDevice> {
  const d = await newDeviceV2(server);
  await activate(d);
  await sync(d);
  return d;
}

/** Aparelho sincronizado sozinho (ativado) num servidor novo. */
export async function activeDevice(server = createFakeSyncServer()): Promise<TestDevice> {
  const d = await newDevice(server);
  await activate(d);
  await sync(d);
  return d;
}
