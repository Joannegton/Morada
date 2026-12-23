import { createContext, type ComponentChildren } from 'preact';
import { UnreadableContactsError, UserError } from '../errors';
import type { ContactRecord } from '../domain/contacts';
import { remainingSeconds } from '../domain/countdown';
import { PIN_WAIT_FAILURES } from '../domain/unlock';
import { useCallback, useContext, useEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { Session } from '../db/session';
import { tamperedInfo, type TamperedInfo } from './tampered';

// ---------- avisos (toast) ----------

type ToastKind = 'ok' | 'warn' | 'error';
interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

const ToastContext = createContext<(text: string, kind?: ToastKind) => void>(() => {});

export function ToastProvider({ children }: { children: ComponentChildren }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const notify = useCallback((text: string, kind: ToastKind = 'ok') => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-2), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 3000);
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

export const useNotify = () => useContext(ToastContext);

let tamperedHandler: ((info: TamperedInfo) => void) | undefined;

/** O App registra aqui o que fazer com um cofre alterado descoberto fora do desbloqueio. Devolve quem cancela. */
export function setTamperedHandler(handler: (info: TamperedInfo) => void): () => void {
  tamperedHandler = handler;
  return () => {
    if (tamperedHandler === handler) tamperedHandler = undefined;
  };
}

/**
 * O que as telas usam no `catch`: igual a `errorMessage`, mas um cofre alterado (ou de versão desconhecida) também leva o App à
 * fase `tampered` (sem sessão, sem pedir PIN; `newer` mostra "Recarregar"). O efeito fica aqui, explícito, e não em `errorMessage`.
 */
export function handleError(error: unknown): string {
  const info = tamperedInfo(error);
  if (info) tamperedHandler?.(info);
  return errorMessage(error);
}

/** Mensagem segura para o usuário: nunca mostra stack trace nem detalhes internos. */
export function errorMessage(error: unknown): string {
  const info = tamperedInfo(error);
  if (info) return info.message;
  if (error instanceof UserError) return error.message;
  console.error(error);
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return 'Sem espaço no aparelho. Exporte um backup e reduza o prazo de retenção.';
  }
  return 'Algo deu errado. Tente novamente.';
}

// ---------- sessão ----------

/** Re-renderiza o componente sempre que a sessão mudar. */
/** Re-renderiza quando a sessão muda; devolve um contador útil como dependência de useMemo. */
export function useSessionVersion(session: Session): number {
  const [version, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => session.subscribe(() => force(0)), [session]);
  return version;
}

/**
 * Segundos que faltam até `until` (timestamp em ms), calculados com Date.now() a cada render.
 * O intervalo de 1 s só existe enquanto há espera e para quando a contagem chega a 0.
 */
export function useCountdown(until: number): number {
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const waiting = until > Date.now();
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      tick(0);
      if (Date.now() >= until) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [waiting, until]);
  return remainingSeconds(until, Date.now());
}

export function pinErrorText(r: { failures: number }): string {
  return r.failures >= PIN_WAIT_FAILURES ? 'Senha incorreta. Aguarde para tentar de novo.' : 'Senha incorreta.';
}

// ---------- utilidades ----------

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

export function formatDateTime(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
}

/** Botão que trava enquanto a ação assíncrona roda (evita clique duplo gravando duas vezes). */
export function AsyncButton({
  onClick,
  children,
  class: cls = 'btn',
  disabled,
  describedBy,
  type = 'button',
}: {
  onClick: () => Promise<void>;
  children: ComponentChildren;
  class?: string;
  disabled?: boolean;
  /** id do texto que explica por que o botão está desabilitado. */
  describedBy?: string;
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
      aria-describedby={describedBy}
      onClick={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await onClick();
        } catch (err) {
          notify(handleError(err), 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Aguarde…' : children}
    </button>
  );
}

// ---------- telefones ----------

/** Lista de telefones por apartamento. `unreadable` = há registros que não decifram (a saída é apagar todos). */
export function useContacts(session: Session) {
  const [list, setList] = useState<ContactRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [unreadable, setUnreadable] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const reload = useCallback(async () => {
    try {
      const next = await session.listContacts();
      if (!alive.current) return;
      setList(next);
      setUnreadable(false);
      setFailed(false);
    } catch (e) {
      if (!alive.current) return;
      setList([]);
      setUnreadable(e instanceof UnreadableContactsError);
      setFailed(!(e instanceof UnreadableContactsError));
      if (!(e instanceof UnreadableContactsError)) console.error(e);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [session]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { list, reload, loading, unreadable, failed };
}

/**
 * Move o foco depois que o elemento renderiza, mas só se o porteiro não tocou em outro
 * campo nesse meio-tempo (senão o texto digitado no Bloco cairia no Apartamento).
 */
export function focusLater(target: () => HTMLElement | null, ms: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    if (now !== before && now !== null && now !== document.body) return;
    target()?.focus();
  }, ms);
}
