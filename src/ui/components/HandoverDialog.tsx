import { useEffect, useRef } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { ProgressStatus } from './KeyChangeOption';

/**
 * "Entregue o celular": `<dialog>` nativo com `showModal()` (fundo inerte, foco preso). Esc e o botão chamam `onCancel` (some enquanto
 * `busy`). Mostra o progresso, o erro e o botão de envio abaixo dos campos (`children`). Cada tela decide o que acontece ao cancelar.
 */
export function HandoverDialog({
  title,
  testId,
  busy,
  error,
  progress,
  onCancel,
  describedBy,
  submit,
  children,
}: {
  title: string;
  testId: string;
  busy: boolean;
  error: string;
  progress: string;
  onCancel: () => void;
  describedBy?: string;
  submit: { label: string; disabled: boolean; onClick: () => void };
  children: ComponentChildren;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      class="handover"
      aria-labelledby="handover-title"
      aria-describedby={describedBy}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id="handover-title">{title}</h2>
      <form class="stack" aria-busy={busy} onSubmit={(e) => e.preventDefault()}>
        {children}
        <ProgressStatus text={progress} busy={busy} />
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" class="btn btn--primary" disabled={submit.disabled} aria-busy={busy} onClick={() => submit.onClick()}>
          {busy ? 'Aguarde…' : submit.label}
        </button>
      </form>
      <button type="button" class="btn" disabled={busy} onClick={onCancel}>
        Cancelar
      </button>
    </dialog>
  );
}
