import { createContext, type ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useState, useRef } from 'preact/hooks';
import { errorText } from '../api/client';

/**
 * Cópia enxuta de `common.tsx` sem db/crypto; `common.tsx` some no PR 9 e este fica.
 * Peças de tela do cliente da API: avisos (toast), botão que trava durante a gravação e utilidades.
 * Sem sessão local, sem cofre: erros vêm do cliente da API (`ApiError`) já em português.
 */

type ToastKind = 'ok' | 'warn' | 'error';
interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

const ToastContext = createContext<(text: string, kind?: ToastKind) => void>(() => {});
export const useNotify = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ComponentChildren }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const alive = useRef(true);
  // O provedor vive só com a sessão aberta (ramo "ready"): ao bloquear ou cair a sessão, os avisos somem e
  // uma gravação que termina depois disso não notifica ninguém.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const notify = useCallback((text: string, kind: ToastKind = 'ok') => {
    if (!alive.current) return;
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-2), { id, kind, text }]);
    setTimeout(() => {
      if (alive.current) setToasts((t) => t.filter((x) => x.id !== id));
    }, kind === 'error' ? 6000 : 3000);
  }, []);
  return (
    <ToastContext.Provider value={notify}>
      {children}
      <div class="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} class={`toast toast--${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Botão que trava enquanto a ação roda (evita clique duplo gravando duas vezes). O erro vira aviso; o formulário fica como está. */
export function AsyncButton({
  onClick,
  children,
  class: cls = 'btn',
  disabled,
  type = 'button',
}: {
  onClick: () => Promise<void>;
  children: ComponentChildren;
  class?: string;
  disabled?: boolean;
  type?: 'button' | 'submit';
}) {
  const [busy, setBusy] = useState(false);
  const notify = useNotify();
  return (
    <button
      type={type}
      class={cls}
      disabled={disabled || busy}
      aria-busy={busy}
      onClick={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
          await onClick();
        } catch (err) {
          notify(errorText(err), 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Aguarde…' : children}
    </button>
  );
}

export function formatDateTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
}

/** Move o foco depois que o elemento renderiza, mas só se a pessoa não tocou em outro campo nesse meio-tempo. */
export function focusLater(target: () => HTMLElement | null, ms: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    if (now !== before && now !== null && now !== document.body) return;
    target()?.focus();
  }, ms);
}

/** Baixa um arquivo gerado agora (blob em memória; nada é guardado no aparelho). */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function fileStamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}`;
}
