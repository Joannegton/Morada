import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/database';
import { initializeVault, Session } from '../src/db/session';

const abortSyncRequests = vi.hoisted(() => vi.fn());
vi.mock('../src/db/sync-transport', () => ({ abortSyncRequests, resumeSyncRequests: vi.fn() }));

describe('bloquear aborta a sincronização', () => {
  it('Session.dispose (usado por bloquear, auto-bloqueio e troca de janela) aborta as requisições em andamento', async () => {
    const db = await openDatabase('lock-abort');
    const session = await Session.open(db, await initializeVault(db, '482915'));
    expect(abortSyncRequests).not.toHaveBeenCalled();
    session.dispose();
    expect(abortSyncRequests).toHaveBeenCalledTimes(1);
  });
});
