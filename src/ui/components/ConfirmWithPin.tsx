import { useEffect, useState } from 'preact/hooks';
import { WrongPinError } from '../../crypto/vault';
import type { Session } from '../../db/session';
import { handleError, pinErrorText, useCountdown, useNotify } from '../common';
import { PinField } from './PinField';

interface Props {
  session: Session;
  label: string;
  ariaLabel: string;
  /** Recebe o PIN digitado (já conferido); não guarde nem registre. */
  onConfirmed: (pin: string) => Promise<void>;
  /** Roda antes de tocar no PIN; devolve a mensagem de erro ou null. */
  validate?: () => string | null;
  disabled?: boolean;
  /**
   * A própria ação confere o PIN (lança WrongPinError e conta no bloqueio): não confere antes, para não derivar duas vezes.
   */
  selfChecking?: boolean;
  buttonClass?: string;
  /** Texto de aviso (não bloqueia) calculado a partir do PIN digitado; `null` não mostra nada. */
  hint?: (pin: string) => string | null;
  /** Rótulo visível do campo (vira também o `aria-label`, que começa pelo texto visível). */
  fieldLabel?: string;
  autoFocus?: boolean;
  /** Erro de fora (mostrado acima do botão). */
  externalError?: string;
  inputRef?: { current: HTMLInputElement | null };
}

/** Campo "PIN atual" + botão: só executa a ação depois de conferir o PIN. */
export function ConfirmWithPin({ session, label, ariaLabel, onConfirmed, validate, disabled, selfChecking, buttonClass = 'btn', hint, fieldLabel, autoFocus, externalError, inputRef }: Props) {
  const notify = useNotify();
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'running'>('idle');
  const remaining = useCountdown(waitUntil);

  useEffect(() => {
    session.lockedUntil().then(setWaitUntil, () => {});
  }, [session]);

  const submit = async () => {
    if (phase !== 'idle') return;
    setError('');
    const problem = validate?.() ?? null;
    if (problem) return setError(problem);
    const typed = pin;
    setPhase('checking');
    try {
      if (!selfChecking) {
        let result;
        try {
          result = await session.checkPin(typed);
        } finally {
          setPin('');
        }
        if (!result.ok) {
          setError(result.reason === 'wrong' ? pinErrorText(result) : 'Muitas tentativas. Aguarde.');
          setWaitUntil(result.lockedUntil);
          return;
        }
      }
      setPhase('running');
      try {
        await onConfirmed(typed);
      } finally {
        if (selfChecking) setPin('');
      }
    } catch (e) {
      if (selfChecking && e instanceof WrongPinError) {
        setError('Senha incorreta.');
        session.lockedUntil().then(setWaitUntil, () => {});
        return;
      }
      notify(handleError(e), 'error');
    } finally {
      setPhase('idle');
    }
  };

  const text = phase === 'checking' ? 'Verificando…' : phase === 'running' ? 'Aguarde…' : remaining > 0 ? `Aguarde ${remaining}s` : label;

  return (
    <form class="stack" onSubmit={(e) => e.preventDefault()}>
      {fieldLabel && <span>{fieldLabel}</span>}
      <PinField value={pin} onInput={setPin} placeholder="Senha atual" ariaLabel={fieldLabel ?? ariaLabel} autoFocus={autoFocus} inputRef={inputRef} />
      {hint?.(pin) && <p class="warning">{hint(pin)}</p>}
      {(error || externalError) && (
        <p class="error" role="alert">
          {error || externalError}
        </p>
      )}
      <button
        type="submit"
        class={buttonClass}
        disabled={disabled || !pin || phase !== 'idle' || remaining > 0}
        aria-busy={phase !== 'idle'}
        onClick={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {text}
      </button>
    </form>
  );
}
