import { useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { ContactEntry } from '../../domain/contacts';
import { noticeLinks } from '../../domain/notice';
import type { NoticeOpts } from '../../domain/phone';
import { useNotify } from '../common';

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ok'; entries: ContactEntry[] };

/** Prévia do aviso + WhatsApp (1 link por telefone), copiar e compartilhar. */
export function NoticeActions({
  session,
  block,
  unit,
  count,
  opts,
  onReady,
}: {
  session: Session;
  block: string;
  unit: string;
  count: number;
  /** Chegada (padrão) ou retirada (com o momento, fixo no painel para o texto não mudar a cada render). */
  opts?: NoticeOpts;
  /** Chamado quando o carregamento termina; recebe o 1º link (null em erro). */
  onReady?: (first: HTMLElement | null) => void;
}) {
  const notify = useNotify();
  const [load, setLoad] = useState<Load>(
    opts?.kind === 'text' ? { state: 'ok', entries: [] } : { state: 'loading' },
  );
  const firstLink = useRef<HTMLAnchorElement>(null);
  const copyBtn = useRef<HTMLButtonElement>(null);
  // Texto pronto (situação do apto): só copiar, compartilhar e um WhatsApp sem contato.
  const textMode = opts?.kind === 'text';
  const readyCb = useRef(onReady);
  readyCb.current = onReady;

  useEffect(() => {
    let alive = true;
    if (textMode) {
      setLoad({ state: 'ok', entries: [] });
      return;
    }
    setLoad({ state: 'loading' });
    session
      .getContact(block, unit)
      .then((c) => alive && setLoad({ state: 'ok', entries: c?.entries ?? [] }))
      .catch(() => alive && setLoad({ state: 'error' }));
    return () => {
      alive = false;
    };
  }, [session, block, unit, textMode]);

  useEffect(() => {
    if (load.state === 'loading') return;
    const first = () => readyCb.current?.(textMode ? copyBtn.current : load.state === 'ok' ? firstLink.current : null);
    if (!textMode) return first();
    // Sem carregamento assíncrono, o filho monta antes de o painel abrir (showModal): foca no próximo ciclo.
    const t = setTimeout(first, 0);
    return () => clearTimeout(t);
  }, [load.state]);

  const entries = load.state === 'ok' ? load.entries : [];
  const notice = noticeLinks(count, block, unit, entries, opts);
  const canShare = typeof navigator.share === 'function';

  // Chamadas direto no onClick, sem await antes (exigência de gesto do usuário no celular).
  const copy = () => {
    if (!navigator.clipboard?.writeText) {
      notify('Não foi possível copiar. Selecione o texto acima.', 'warn');
      return;
    }
    navigator.clipboard.writeText(notice.text).then(
      () => notify(textMode ? 'Texto copiado.' : 'Aviso copiado.'),
      () => notify('Não foi possível copiar. Selecione o texto acima.', 'warn'),
    );
  };
  const share = () => {
    navigator.share({ text: notice.text }).catch((e: unknown) => {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      notify('Não foi possível compartilhar.', 'error');
    });
  };

  return (
    <div class="notice__actions">
      <p class="notice__text">{notice.text}</p>
      {load.state === 'loading' && (
        <button type="button" class="btn btn--primary btn--block" disabled>
          Carregando…
        </button>
      )}
      {load.state === 'error' && <p role="alert">Não foi possível ler o telefone. Use "{textMode ? 'Copiar texto' : 'Copiar aviso'}".</p>}
      {load.state === 'ok' &&
        notice.links.map((l, i) => (
          <a
            key={l.key}
            ref={i === 0 ? firstLink : undefined}
            class="btn btn--primary btn--block"
            href={l.href}
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer"
          >
            {l.label}
          </a>
        ))}
      {load.state === 'ok' && !textMode && entries.length === 0 && (
        <p class="muted">Sem telefone cadastrado. Você escolhe o contato no WhatsApp.</p>
      )}
      <button ref={copyBtn} type="button" class="btn btn--block" onClick={copy}>
        {textMode ? 'Copiar texto' : 'Copiar aviso'}
      </button>
      {canShare && (
        <button type="button" class="btn btn--block" onClick={share}>
          Compartilhar
        </button>
      )}
    </div>
  );
}
