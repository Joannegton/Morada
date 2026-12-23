import { useState } from 'preact/hooks';
import type { DeviceInfo } from '../../db/sync-devices';
import { RevokeLimitError } from '../../db/sync-devices';
import type { SyncController } from '../../db/sync-controller';
import type { Session } from '../../db/session';
import { deviceStatusText } from '../../domain/security';
import { AsyncButton, useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { RecoveryInput } from './RecoveryCard';

/** Segurança > Aparelhos: lista com estado, motivo e data; remover com o PIN; com o limite do dia esgotado, remover com o código. */
export function DevicesCard({ session, sync, devices, onChanged }: { session: Session; sync: SyncController; devices: DeviceInfo[]; onChanged: () => void }) {
  const notify = useNotify();
  const [target, setTarget] = useState<DeviceInfo | null>(null);
  /** O limite do dia acabou para este aparelho: a tela oferece o código de recuperação. */
  const [limited, setLimited] = useState(false);
  const [code, setCode] = useState('');
  const close = (): void => {
    setTarget(null);
    setLimited(false);
    setCode('');
  };

  return (
    <div class="card stack" data-testid="devices-card">
      <h3>Aparelhos</h3>
      <ul class="list-plain">
        {devices.map((d) => (
          <li key={d.id} data-testid="device-row" class="stack">
            <span>
              <strong>{d.label}</strong> <span class="muted">#{d.id.slice(0, 4)}</span>
              {d.self ? ' (este aparelho)' : ''}
            </span>
            <span class="muted">{deviceStatusText(d)}</span>
            {!d.self && !d.pending && !d.revokedOn && target?.id !== d.id && (
              <button type="button" class="btn btn--danger btn--small" onClick={() => { setTarget(d); setLimited(false); setCode(''); }}>
                Remover {d.label}
              </button>
            )}
            {target?.id === d.id && (
              <div class="stack" data-testid="remove-panel">
                {limited ? (
                  <>
                    <p class="warning" data-testid="revoke-limit">Limite de remoções de hoje atingido. Use o código de recuperação para remover mais.</p>
                    <RecoveryInput value={code} onInput={setCode} label="Código de recuperação" />
                    <AsyncButton
                      class="btn btn--danger"
                      disabled={code.replace(/-/g, '').length !== 28}
                      onClick={async () => {
                        await sync.revokeWithCode(code, d.id, d.label);
                        notify('Aparelho removido.');
                        close();
                        onChanged();
                      }}
                    >
                      Remover com o código
                    </AsyncButton>
                  </>
                ) : (
                  <>
                    <p class="muted">O aparelho perde o acesso ao condomínio. Os dados que ele já tem ficam nele.</p>
                    <ConfirmWithPin
                      session={session}
                      label="Remover aparelho"
                      ariaLabel="Senha para remover o aparelho"
                      buttonClass="btn btn--danger"
                      onConfirmed={async (pin) => {
                        try {
                          await sync.removeDevice(pin, d.id, d.label);
                        } catch (e) {
                          if (e instanceof RevokeLimitError) {
                            setLimited(true);
                            return;
                          }
                          throw e;
                        }
                        notify('Aparelho removido.');
                        close();
                        onChanged();
                      }}
                    />
                  </>
                )}
                <button type="button" class="btn" onClick={close}>
                  Cancelar
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
