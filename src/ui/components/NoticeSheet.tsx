import { useEffect, useRef } from 'preact/hooks';
import type { Session } from '../../db/session';
import { NoticeActions } from './NoticeActions';

/** Painel modal (colado embaixo) com as opções de aviso de um apartamento. */
export function NoticeSheet({
  session,
  block,
  unit,
  title,
  count,
  onClose,
}: {
  session: Session;
  block: string;
  unit: string;
  title: string;
  count: number;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (!d.open) d.showModal();
    return () => {
      if (d.open) d.close();
    };
  }, []);

  const focusFirst = (link: HTMLAnchorElement | null) => (link ?? heading.current)?.focus();

  return (
    <dialog ref={dialog} class="sheet-modal" aria-labelledby="notice-title" onClose={onClose}>
      <h2 id="notice-title" ref={heading} tabIndex={-1}>{title}</h2>
      <p class="muted">
        {count} {count === 1 ? 'encomenda' : 'encomendas'}
      </p>
      <NoticeActions
        key={`${block}|${unit}`}
        session={session}
        block={block}
        unit={unit}
        count={count}
        onReady={focusFirst}
      />
      <button type="button" class="btn btn--block btn--ghost" onClick={() => dialog.current?.close()}>
        Fechar
      </button>
    </dialog>
  );
}
