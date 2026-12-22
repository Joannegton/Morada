import { useEffect, useState } from 'preact/hooks';
import type { Db } from '../../db/database';
import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import { LeaveOfflineError, type RenewalResult } from '../../db/sync-setup';
import { readRemovedNotice } from '../../db/sync-store';
import type { RemovedNotice } from '../../domain/sync-config';
import { removedText, statusText } from '../../domain/sync-status';
import { AsyncButton, useNotify, useSessionVersion } from '../common';
import { AddDevice, useCondoLabel } from './AddDevice';
import { ConfirmWithPin } from './ConfirmWithPin';

function formatTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Ajustes > Sincronização: ligar com o código do administrador, ver o estado, sincronizar agora e sair. */
export function SyncCard({ session, db, sync }: { session: Session; db: Db; sync: SyncController }) {
  useSessionVersion(session);
  const notify = useNotify();
  const [, setTick] = useState(0);
  const [code, setCode] = useState('');
  const [offerLocalOnly, setOfferLocalOnly] = useState(false);
  const [removed, setRemoved] = useState<RemovedNotice | null>(null);
  const enabled = session.syncEnabled;
  const condoLabel = useCondoLabel(sync, enabled);
  const status = sync.engine.status();

  useEffect(() => {
    void sync.engine.refreshStatus().catch(() => undefined);
    return sync.engine.subscribe(() => setTick((n) => n + 1));
  }, [sync, enabled]);

  // O código de ativação não fica na memória depois que o cartão sai da tela.
  useEffect(() => () => setCode(''), []);

  useEffect(() => {
    if (!enabled) readRemovedNotice(db).then(setRemoved, () => setRemoved(null));
  }, [db, enabled]);

  /** Só diz que saiu com sucesso se a troca de chave também deu certo. */
  const notifyLeft = (renewal: RenewalResult): void => {
    if (renewal === 'blocked') notify('Você saiu da sincronização, mas a troca de chave ficou pendente: repare os registros corrompidos em Ajustes.', 'error');
    else notify('Você saiu da sincronização.');
  };

  if (!enabled) {
    return (
      <div class="card stack" data-testid="sync-card">
        <h3>Sincronização</h3>
        {removed && <p class="warning">{removedText(removed)}</p>}
        <p class="muted">Mantém os registros iguais em mais de um aparelho. Precisa do código do administrador do servidor e de um PIN de 8 ou mais dígitos.</p>
        <label class="field">
          Código de ativação
          <input
            type="text"
            value={code}
            maxLength={64}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellcheck={false}
            aria-label="Código de ativação"
            onInput={(e) => setCode(e.currentTarget.value)}
          />
        </label>
        <ConfirmWithPin
          session={session}
          label="Ativar sincronização"
          ariaLabel="PIN para ativar a sincronização"
          selfChecking
          buttonClass="btn btn--primary"
          validate={() => (code.trim() ? null : 'Digite o código de ativação.')}
          hint={(pin) => (pin.length > 0 && pin.length < 8 ? 'Para sincronizar, use um PIN de 8 ou mais dígitos.' : null)}
          onConfirmed={async (pin) => {
            const r = await sync.activate(code, pin);
            setCode('');
            notify(r.skipped > 0 ? `Sincronização ligada. ${r.skipped} encomenda(s) ficam só neste aparelho.` : 'Sincronização ligada.');
          }}
        />
      </div>
    );
  }

  const suspension = status.suspension;
  return (
    <div class="card stack" data-testid="sync-card">
      <h3>Sincronização</h3>
      <p data-testid="sync-status">
        <strong>{statusText({ ...status, state: suspension ? 'suspended' : status.state === 'off' ? 'idle' : status.state })}</strong>
      </p>
      {condoLabel && <p class="muted" data-testid="condo-label">Condomínio {condoLabel}</p>}
      {status.lastSyncAt && <p class="muted">Última sincronização: {formatTime(status.lastSyncAt)}</p>}
      {status.resending !== undefined && status.resending > 0 && <p class="warning">O servidor foi restaurado; reenviando {status.resending} registros.</p>}
      {(status.refused ?? 0) > 0 && <p class="warning">O servidor recusou {status.refused} registro(s) (cota ou tamanho). Eles ficam só neste aparelho.</p>}
      {status.suspicious > 0 && <p class="warning">{status.suspicious} registro(s) recusado(s) por suspeita. Avise o administrador.</p>}
      {status.retentionInGrace && <p class="warning">Outro aparelho reduziu o prazo de retenção. Vale depois de 7 dias.</p>}
      {suspension?.reason === 'restore' && (
        <div class="stack">
          <label class="field">
            Código de recadastro
            <input
              type="text"
              value={code}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellcheck={false}
              aria-label="Código de recadastro"
              onInput={(e) => setCode(e.currentTarget.value)}
            />
          </label>
          <AsyncButton
            class="btn btn--primary"
            disabled={!code.trim()}
            onClick={async () => {
              await sync.reenroll(code);
              setCode('');
              notify('Aparelho recadastrado.');
            }}
          >
            Recadastrar
          </AsyncButton>
        </div>
      )}
      <AsyncButton class="btn" onClick={async () => void (await sync.engine.syncNow({ manual: true }))}>
        Sincronizar agora
      </AsyncButton>
      {!suspension && <AddDevice session={session} sync={sync} />}
      <details>
        <summary>Sair da sincronização</summary>
        <div class="stack">
          <p class="muted">Este aparelho deixa de sincronizar. Os registros daqui ficam. Precisa de conexão e do PIN.</p>
          <ConfirmWithPin
            session={session}
            label="Sair da sincronização"
            ariaLabel="PIN para sair da sincronização"
            selfChecking={false}
            buttonClass="btn btn--danger"
            onConfirmed={async (pin) => {
              try {
                const r = await sync.leave(pin);
                notifyLeft(r.renewal);
              } catch (e) {
                if (e instanceof LeaveOfflineError) setOfferLocalOnly(true);
                throw e;
              }
            }}
          />
          {offerLocalOnly && (
            <>
              <p class="warning">
                Sem conexão com o servidor? Saia só deste aparelho. Ele continua cadastrado no servidor: o administrador precisa revogá-lo pela CLI.
              </p>
              <ConfirmWithPin
                session={session}
                label="Sair só neste aparelho"
                ariaLabel="PIN para sair só neste aparelho"
                buttonClass="btn btn--danger"
                onConfirmed={async (pin) => {
                  const r = await sync.leaveLocalOnly(pin);
                  notifyLeft(r.renewal);
                }}
              />
            </>
          )}
        </div>
      </details>
    </div>
  );
}
