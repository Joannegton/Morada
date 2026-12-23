import { useEffect, useState } from 'preact/hooks';
import type { SyncController } from '../../db/sync-controller';
import { RECOVERY_NEED_CURRENT_TEXT, RECOVERY_NOT_RESET_TEXT, RECOVERY_WRONG_CURRENT_TEXT, type RecoveryDraft } from '../../db/sync-recovery';
import type { Session } from '../../db/session';
import { displayRecoveryInput } from '../../domain/recovery-code';
import { AsyncButton, useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { PrintSheet } from './PrintSheet';

export const KEEP_SEALED_TEXT = 'Guarde lacrado com o síndico. Quem tem este código acessa todos os dados.';

/** Campo de código de recuperação (digitado): maiúsculas, hífens a cada 4, sem guardar nada além da tela. */
export function RecoveryInput({ value, onInput, label }: { value: string; onInput: (v: string) => void; label: string }) {
  return (
    <label class="field">
      {label}
      <input
        type="text"
        value={value}
        maxLength={40}
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellcheck={false}
        aria-label={label}
        onInput={(e) => onInput(displayRecoveryInput(e.currentTarget.value))}
      />
    </label>
  );
}

/**
 * O código novo na tela: o porteiro anota (ou imprime) e só então ele passa a valer. Não há "copiar": o código não
 * deve passar pela área de transferência. `cancelWarning` faz o Cancelar pedir confirmação com esse texto.
 */
export function NewCodePanel({
  code,
  onConfirm,
  onCancel,
  cancelWarning,
  confirmLabel = 'Anotei, guardar o código',
}: {
  code: string;
  onConfirm: () => Promise<void>;
  onCancel?: () => void;
  cancelWarning?: () => string | null;
  confirmLabel?: string;
}) {
  const [printing, setPrinting] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  if (printing) return <PrintSheet code={code} onClose={() => setPrinting(false)} />;
  return (
    <div class="stack" data-testid="new-recovery-code">
      <p class="recovery-code" data-testid="recovery-code">
        {code}
      </p>
      <p class="warning">{KEEP_SEALED_TEXT} O código só aparece agora.</p>
      <button type="button" class="btn" onClick={() => setPrinting(true)}>
        Imprimir
      </button>
      <AsyncButton class="btn btn--primary" onClick={onConfirm}>
        {confirmLabel}
      </AsyncButton>
      {onCancel && asking === null && (
        <button type="button" class="btn" onClick={() => (cancelWarning?.() ? setAsking(cancelWarning()) : onCancel())}>
          Cancelar
        </button>
      )}
      {onCancel && asking !== null && (
        <div class="stack" data-testid="cancel-confirm">
          <p class="warning">{asking}</p>
          <button type="button" class="btn btn--danger" onClick={onCancel}>
            Descartar o código
          </button>
          <button type="button" class="btn" onClick={() => setAsking(null)}>
            Voltar ao código
          </button>
        </div>
      )}
    </div>
  );
}

/** Segurança > Código de recuperação: gerar (sem código) ou trocar (pede o código atual). `hasCode` é a palavra do servidor. */
export function RecoveryCard({ session, sync, hasCode, onChanged }: { session: Session; sync: SyncController; hasCode: boolean; onChanged: () => void }) {
  const notify = useNotify();
  const [current, setCurrent] = useState('');
  const [draft, setDraft] = useState<RecoveryDraft | null>(null);
  /** O servidor disse que este aparelho não é o que reabriu o código: gerar daqui não adianta. */
  const [notReset, setNotReset] = useState(false);
  // O código nunca fica na memória da tela depois que ela sai.
  useEffect(() => () => setDraft(null), []);

  return (
    <div class="card stack" data-testid="recovery-card">
      <h3>Código de recuperação</h3>
      {!hasCode && !notReset && <p class="warning" data-testid="recovery-missing">Este condomínio está sem código de recuperação. Gere um agora.</p>}
      {!hasCode && notReset && <p class="warning" data-testid="recovery-not-reset">{RECOVERY_NOT_RESET_TEXT}</p>}
      {hasCode && <p class="muted">Há um código de recuperação. Ele entra no condomínio se todos os aparelhos forem perdidos.</p>}
      {draft ? (
        <NewCodePanel
          code={draft.code}
          onCancel={() => setDraft(null)}
          cancelWarning={() => (draft.uncertain ? 'O servidor pode já ter gravado este código. Se você descartar, o código antigo pode ter deixado de valer e este se perde.' : null)}
          onConfirm={async () => {
            try {
              await draft.commit();
            } catch (e) {
              const msg = e instanceof Error ? e.message : '';
              if (msg === RECOVERY_NOT_RESET_TEXT) {
                setDraft(null);
                setNotReset(true);
              } else if (msg === RECOVERY_WRONG_CURRENT_TEXT || msg === RECOVERY_NEED_CURRENT_TEXT) {
                setDraft(null); // o código mostrado nunca valeu: não deixa um rascunho morto na tela
              }
              throw e;
            }
            setDraft(null);
            setCurrent('');
            notify(hasCode ? 'Código de recuperação trocado.' : 'Código de recuperação criado.');
            onChanged();
          }}
        />
      ) : (
        <>
          <p class="muted">{KEEP_SEALED_TEXT}</p>
          {hasCode && <RecoveryInput value={current} onInput={setCurrent} label="Código atual" />}
          <ConfirmWithPin
            session={session}
            label={hasCode ? 'Trocar código' : 'Gerar código'}
            ariaLabel="Senha para gerar o código de recuperação"
            selfChecking
            buttonClass="btn btn--primary"
            validate={() => (hasCode && !current ? 'Digite o código atual para trocar.' : null)}
            onConfirmed={async (pin) => {
              setNotReset(false);
              setDraft(await sync.prepareRecovery(pin, hasCode && current ? current : undefined));
            }}
          />
        </>
      )}
    </div>
  );
}
