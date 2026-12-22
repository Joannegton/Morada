import { useEffect, useState } from 'preact/hooks';
import type { RotationRun } from '../../db/sync-rotation';
import { ROTATION_DONE_TEXT } from '../../db/sync-rotation';
import { AsyncButton, errorMessage, useNotify } from '../common';
import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import { DiscardUnreadableRotation, RotationPanel } from '../components/RotationCard';

/**
 * Desbloqueio com troca de chave pendente: mostra o código novo de novo e confere com o servidor se a troca já valeu.
 * "Continuar" entra no app sem concluir (a sincronização fica pausada).
 */
export function RotationPending({ run, onContinue }: { run: RotationRun; onContinue: () => void }) {
  const notify = useNotify();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let alive = true;
    run.resume().then(
      (r) => {
        if (!alive) return;
        if (r === 'done') {
          notify(ROTATION_DONE_TEXT);
          onContinue();
        } else setChecking(false);
      },
      (e) => {
        if (!alive) return;
        setError(errorMessage(e));
        setChecking(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [run]);

  return (
    <main class="auth" data-testid="rotation-pending">
      <h1>Troca de chave pendente</h1>
      <p>Uma troca de chave do condomínio ficou no meio. Anote o código novo, conclua ou cancele.</p>
      {checking && <p class="muted">Conferindo com o servidor…</p>}
      {error && (
        <p class="warning" role="alert">
          {error}
        </p>
      )}
      {!checking && <RotationPanel run={run} onDone={onContinue} />}
      {!checking && error && (
        <AsyncButton
          class="btn"
          onClick={async () => {
            setError('');
            if ((await run.resume()) === 'done') {
              notify(ROTATION_DONE_TEXT);
              onContinue();
            }
          }}
        >
          Conferir de novo
        </AsyncButton>
      )}
      <button type="button" class="btn btn--ghost" onClick={onContinue}>
        Continuar sem concluir
      </button>
    </main>
  );
}

/** Desbloqueio com troca pendente que não abre: descartar (com o aviso) ou continuar sem mexer. */
export function RotationUnreadable({ session, sync, onContinue }: { session: Session; sync: SyncController; onContinue: () => void }) {
  return (
    <main class="auth" data-testid="rotation-unreadable-screen">
      <h1>Troca de chave pendente</h1>
      <DiscardUnreadableRotation session={session} sync={sync} onDiscarded={onContinue} />
      <button type="button" class="btn btn--ghost" onClick={onContinue}>
        Continuar sem descartar
      </button>
    </main>
  );
}
