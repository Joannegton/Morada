import { useCallback, useEffect, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import type { DeviceInfo, SecurityView } from '../../db/sync-devices';
import { ROTATION_APPLIED_TEXT } from '../../domain/rotation';
import { errorMessage } from '../common';
import { DevicesCard } from '../components/DevicesCard';
import { RecoveryCard } from '../components/RecoveryCard';
import { RotationCard } from '../components/RotationCard';
import { SecurityEventsCard } from '../components/SecurityEventsCard';

/** Ajustes > Sincronização > Segurança: código de recuperação, aparelhos e eventos de segurança. */
export function Security({ session, sync, onBack }: { session: Session; sync: SyncController; onBack: () => void }) {
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [hasCode, setHasCode] = useState(false);
  const [view, setView] = useState<SecurityView | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'none' | 'readable' | 'unreadable'>('none');

  const load = useCallback(async () => {
    try {
      const [d, v] = await Promise.all([sync.devices(), sync.security()]);
      setDevices(d.devices);
      setHasCode(d.hasRecovery);
      setView(v);
      setPending(await session.pendingRotationState());
      setError('');
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sync, session]);

  useEffect(() => {
    void load();
  }, [load]);

  const labels = new Map((devices ?? []).map((d) => [d.id, d.label] as const));
  return (
    <section class="screen stack" data-testid="security">
      <h1>Segurança</h1>
      {sync.engine.status().rotationApplied && (
        <p class="warning" role="alert" data-testid="rotation-applied-banner">
          {ROTATION_APPLIED_TEXT}
        </p>
      )}
      <button type="button" class="btn btn--ghost" onClick={onBack}>
        Voltar
      </button>
      {error && (
        <div class="stack">
          <p class="error" role="alert">
            {error}
          </p>
          <button type="button" class="btn" onClick={() => void load()}>
            Tentar de novo
          </button>
        </div>
      )}
      {!error && (devices === null || view === null) && <p class="muted">Carregando…</p>}
      {devices && pending === 'none' && <RecoveryCard session={session} sync={sync} hasCode={hasCode} onChanged={() => void load()} />}
      {devices && <DevicesCard session={session} sync={sync} devices={devices} onChanged={() => void load()} />}
      {devices && <RotationCard session={session} sync={sync} hasCode={hasCode} pending={pending} onChanged={() => void load()} />}
      {view && <SecurityEventsCard view={view} labels={labels} />}
    </section>
  );
}
