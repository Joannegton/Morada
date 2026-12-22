import type { SyncConfig } from '../../src/domain/sync-config';

export const SYNC_TEST_ORIGIN = 'https://sync.test';

/** Configuração de sincronização válida para testes (token e ids fixos). */
export function validSyncConfig(patch: Partial<SyncConfig> = {}): SyncConfig {
  return {
    v: 1,
    condoId: '11111111-1111-4111-8111-111111111111',
    deviceId: '22222222-2222-4222-8222-222222222222',
    token: 'A'.repeat(43),
    epoch: '33333333-3333-4333-8333-333333333333',
    cursor: 0,
    jseq: 0,
    apiOrigin: SYNC_TEST_ORIGIN,
    suspicious: 0,
    ...patch,
  };
}
