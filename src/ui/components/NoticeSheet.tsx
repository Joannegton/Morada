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
  const firstLink = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (!d.open) d.showModal();
    const t = setTimeout(() => firstLink.current?.focus(), 80);
    return () => {
      clearTimeout(t);
      if (d.open) d.close();
    };
  }, []);

  return (
    <dialog ref={dialog} class="sheet-modal" aria-labelledby="notice-title" onClose={onClose}>
      <h2 id="notice-title">{title}</h2>
      <p class="muted">
        {count} {count === 1 ? 'encomenda' : 'encomendas'}
      </p>
      <NoticeActions
        session={session}
        block={block}
        unit={unit}
        count={count}
        firstLinkRef={(el) => (firstLink.current = el)}
      />
      <button type="button" class="btn btn--block btn--ghost" onClick={() => dialog.current?.close()}>
        Fechar
      </button>
    </dialog>
  );
}
