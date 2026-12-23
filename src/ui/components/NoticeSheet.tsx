import { useEffect, useRef } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { NoticeOpts } from '../../domain/phone';
import { NoticeActions } from './NoticeActions';

/** Painel modal (colado embaixo) com as opções de aviso de um apartamento. */
export function NoticeSheet({
  session,
  block,
  unit,
  title,
  count,
  opts,
  onClose,
}: {
  session: Session;
  block: string;
  unit: string;
  title: string;
  count?: number;
  /** Texto pronto (situação do apto): esconde a contagem. */
  opts?: NoticeOpts;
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

  const focusFirst = (link: HTMLElement | null) => (link ?? heading.current)?.focus();

  return (
    <dialog ref={dialog} class="sheet-modal" aria-labelledby="notice-title" onClose={onClose}>
      <h2 id="notice-title" ref={heading} tabIndex={-1}>{title}</h2>
      {opts?.kind !== 'text' && (
        <p class="muted">
          {count} {count === 1 ? 'encomenda' : 'encomendas'}
        </p>
      )}
      <NoticeActions
        key={`${block}|${unit}`}
        session={session}
        block={block}
        unit={unit}
        count={count ?? 1}
        opts={opts}
        onReady={focusFirst}
      />
      <button type="button" class="btn btn--block btn--ghost" onClick={() => dialog.current?.close()}>
        Fechar
      </button>
    </dialog>
  );
}
