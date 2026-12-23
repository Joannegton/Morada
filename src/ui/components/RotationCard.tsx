import { useEffect, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import type { RotationRun } from '../../db/sync-rotation';
import { RotationNeedCodeError, RotationUnreadableError, ROTATION_DONE_TEXT } from '../../db/sync-rotation';
import { proofLabel, ROTATION_CANCEL_TEXT, ROTATION_DISCARD_UNREADABLE_WARNING, ROTATION_NEW_CODE_TEXT, ROTATION_REFUSED_TEXT, ROTATION_UNREADABLE_TEXT } from '../../domain/rotation';
import { AsyncButton, useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { PrintSheet } from './PrintSheet';
import { KEEP_SEALED_TEXT, RecoveryInput } from './RecoveryCard';

/**
 * Painel da troca de chave preparada: mostra R′ (sem "copiar"), imprime, e só depois do "Anotei" envia. Serve ao cartão de
 * Segurança e à tela de desbloqueio. `onDone`: 'done' = a troca valeu; 'cancelled' = M′ descartado.
 */
export function RotationPanel({ run, onDone }: { run: RotationRun; onDone: (how: 'done' | 'cancelled') => void }) {
  const notify = useNotify();
  const [, force] = useState(0);
  const [printing, setPrinting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [current, setCurrent] = useState('');
  const refresh = (): void => force((n) => n + 1);
  // R′ e o código atual não ficam na memória da tela depois que ela sai.
  useEffect(() => () => setCurrent(''), []);

  if (printing) return <PrintSheet code={run.code} onClose={() => setPrinting(false)} />;

  const needsCode = !run.hasCurrentCode && !run.refused;
  const finish = (how: 'done' | 'cancelled'): void => {
    setCurrent('');
    onDone(how);
  };

  const commit = async (): Promise<void> => {
    try {
      await run.commit(current);
    } catch (e) {
      if (e instanceof RotationNeedCodeError) setCurrent('');
      refresh();
      throw e;
    }
    notify(ROTATION_DONE_TEXT);
    finish('done');
  };

  return (
    <div class="stack" data-testid="rotation-panel">
      <p class="muted">{ROTATION_NEW_CODE_TEXT}</p>
      <p class="recovery-code" data-testid="rotation-code">
        {run.code}
      </p>
      <p class="warning">{KEEP_SEALED_TEXT} O código só aparece aqui.</p>
      <button type="button" class="btn" onClick={() => setPrinting(true)}>
        Imprimir
      </button>
      {run.uncertain && <p class="warning" data-testid="rotation-uncertain">Sem resposta do servidor. A troca pode já ter valido.</p>}
      {run.refused && (
        <p class="error" role="alert">
          {ROTATION_REFUSED_TEXT}
        </p>
      )}
      {needsCode &&
        (run.need === 'recovery' ? (
          <RecoveryInput value={current} onInput={setCurrent} label={`${proofLabel('recovery')} (para concluir)`} />
        ) : (
          <label class="field">
            {proofLabel('cli')} (para concluir)
            <span class="muted">20 caracteres, gerado pelo administrador na CLI.</span>
            <input
              type="text"
              value={current}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellcheck={false}
              aria-label={proofLabel('cli')}
              onInput={(e) => setCurrent(e.currentTarget.value)}
            />
          </label>
        ))}
      {!run.refused && (
        <AsyncButton class="btn btn--primary" onClick={commit}>
          {run.uncertain ? 'Tentar de novo' : run.posted ? 'Concluir a troca' : 'Anotei, trocar a chave'}
        </AsyncButton>
      )}
      {run.posted && (
        <AsyncButton
          class="btn"
          onClick={async () => {
            if ((await run.resume()) === 'done') {
              notify(ROTATION_DONE_TEXT);
              finish('done');
            } else {
              notify('O servidor ainda não aplicou a troca.');
            }
          }}
        >
          Ver se a troca valeu
        </AsyncButton>
      )}
      {!asking && (
        <button type="button" class="btn" onClick={() => setAsking(true)}>
          Cancelar troca
        </button>
      )}
      {asking && (
        <div class="stack" data-testid="rotation-cancel-confirm">
          <p class="warning">{ROTATION_CANCEL_TEXT}</p>
          <AsyncButton
            class="btn btn--danger"
            onClick={async () => {
              const r = await run.cancel();
              if (r === 'done') {
                notify('O servidor já tinha aplicado a troca. Ela foi concluída.');
                finish('done');
              } else {
                notify('Troca cancelada. O código atual continua valendo.');
                finish('cancelled');
              }
            }}
          >
            Descartar o código novo
          </AsyncButton>
          <button type="button" class="btn" onClick={() => setAsking(false)}>
            Voltar ao código
          </button>
        </div>
      )}
    </div>
  );
}

/** Troca pendente que não abre: oferece descartar, com o aviso de que o código novo anotado pode ser o único acesso. */
export function DiscardUnreadableRotation({ session, sync, onDiscarded }: { session: Session; sync: SyncController; onDiscarded: () => void }) {
  const notify = useNotify();
  return (
    <div class="stack" data-testid="rotation-unreadable">
      <p class="warning">{ROTATION_UNREADABLE_TEXT}</p>
      <p class="warning">{ROTATION_DISCARD_UNREADABLE_WARNING}</p>
      <ConfirmWithPin
        session={session}
        label="Descartar troca ilegível"
        ariaLabel="Senha para descartar a troca ilegível"
        selfChecking
        buttonClass="btn btn--danger"
        onConfirmed={async (pin) => {
          const r = await sync.discardUnreadableRotation(pin);
          notify(r.concluded ? ROTATION_DONE_TEXT : 'Troca descartada.');
          onDiscarded();
        }}
      />
    </div>
  );
}

/** Segurança > Trocar a chave do condomínio. `hasCode` = o servidor tem código de recuperação (define o código atual pedido). */
export function RotationCard({
  session,
  sync,
  hasCode,
  pending,
  onChanged,
}: {
  session: Session;
  sync: SyncController;
  hasCode: boolean;
  pending: 'none' | 'readable' | 'unreadable';
  onChanged: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [run, setRun] = useState<RotationRun | null>(null);
  /** O PIN certo não abriu o conteúdo selado: o pendente não serve mais. */
  const [broken, setBroken] = useState(false);
  useEffect(() => () => setRun(null), []);

  const done = (): void => {
    setRun(null);
    setCurrent('');
    onChanged();
  };

  if (run) {
    return (
      <div class="card stack" data-testid="rotation-card">
        <h3>Trocar a chave do condomínio</h3>
        <RotationPanel run={run} onDone={done} />
      </div>
    );
  }

  if (pending === 'unreadable' || broken) {
    return (
      <div class="card stack" data-testid="rotation-card">
        <h3>Trocar a chave do condomínio</h3>
        <DiscardUnreadableRotation session={session} sync={sync} onDiscarded={() => { setBroken(false); onChanged(); }} />
      </div>
    );
  }

  if (pending === 'readable') {
    const applied = sync.engine.status().rotationApplied === true;
    return (
      <div class="card stack" data-testid="rotation-card">
        <h3>Trocar a chave do condomínio</h3>
        {applied && <p class="warning" data-testid="rotation-applied">Troca aplicada no servidor. Desbloqueie e conclua agora.</p>}
        <p class="warning">Há uma troca de chave pendente. Digite a senha para ver o código novo e concluir ou cancelar.</p>
        <ConfirmWithPin
          session={session}
          label="Retomar a troca"
          ariaLabel="Senha para retomar a troca de chave"
          selfChecking
          buttonClass="btn btn--primary"
          onConfirmed={async (pin) => {
            let r: RotationRun | null;
            try {
              r = await sync.resumeRotation(pin);
            } catch (e) {
              // PIN conferido pelo bloqueio progressivo; se o cofre aceita o PIN e o pendente não abre, ele está quebrado.
              if (e instanceof RotationUnreadableError) setBroken(true);
              throw e;
            }
            if (r) setRun(r);
            else onChanged();
          }}
        />
      </div>
    );
  }

  return (
    <div class="card stack" data-testid="rotation-card">
      <h3>Trocar a chave do condomínio</h3>
      <p class="muted">Gera uma chave nova e um código de recuperação novo. Os outros aparelhos saem da sincronização e entram de novo com o código novo. Use se um aparelho ou o código se perdeu.</p>
      {hasCode ? (
        <RecoveryInput value={current} onInput={setCurrent} label={proofLabel('recovery')} />
      ) : (
        <label class="field">
          {proofLabel('cli')}
          <span class="muted">20 caracteres, gerado pelo administrador na CLI.</span>
          <input
            type="text"
            value={current}
            maxLength={64}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellcheck={false}
            aria-label={proofLabel('cli')}
            onInput={(e) => setCurrent(e.currentTarget.value)}
          />
        </label>
      )}
      <ConfirmWithPin
        session={session}
        label="Trocar a chave"
        ariaLabel="Senha para trocar a chave do condomínio"
        selfChecking
        buttonClass="btn btn--danger"
        validate={() => (current.trim() ? null : `Digite o ${proofLabel(hasCode ? 'recovery' : 'cli').toLowerCase()}.`)}
        onConfirmed={async (pin) => {
          setRun(await sync.prepareRotation(pin, current));
          setCurrent('');
          onChanged();
        }}
      />
    </div>
  );
}

