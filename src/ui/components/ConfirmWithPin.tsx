import { useEffect, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { errorMessage, pinErrorText, useCountdown, useNotify } from '../common';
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
  buttonClass?: string;
}

/** Campo "PIN atual" + botão: só executa a ação depois de conferir o PIN. */
export function ConfirmWithPin({ session, label, ariaLabel, onConfirmed, validate, disabled, buttonClass = 'btn' }: Props) {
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
      setPhase('running');
      await onConfirmed(typed);
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setPhase('idle');
    }
  };

  const text = phase === 'checking' ? 'Verificando…' : phase === 'running' ? 'Aguarde…' : remaining > 0 ? `Aguarde ${remaining}s` : label;

  return (
    <form class="stack" onSubmit={(e) => e.preventDefault()}>
      <PinField value={pin} onInput={setPin} placeholder="PIN atual" ariaLabel={ariaLabel} />
      {error && (
        <p class="error" role="alert">
          {error}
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
