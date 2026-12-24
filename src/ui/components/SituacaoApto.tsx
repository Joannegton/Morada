import { useState } from 'preact/hooks';
import { history, pending, type PackageView } from '../../api/packages';
import { pendingOfUnit } from '../../domain/pending-client';
import { sameUnit } from '../../domain/packages';
import { whatsappUrl } from '../../domain/phone';
import { formatUnitSituation, type ProjectedItem } from '../../domain/unit-projection';
import { AsyncButton, useNotify } from '../kit';

const DAY_MS = 86_400_000;
/** Páginas do histórico lidas (200 por página). Passou disso, o texto avisa que pode haver mais. */
const MAX_PAGES = 5;
const minute = (iso: string): number => Math.floor(Date.parse(iso) / 60_000);

/**
 * "Situação do apto": texto curto sem nome, código nem quem retirou, para copiar ou mandar por WhatsApp (pode acabar num grupo).
 * Monta com as pendentes do servidor e as retiradas dos últimos 7 dias; o texto vive só na memória da tela.
 */
export function SituacaoApto({ block, unit }: { block: string; unit: string }) {
  const notify = useNotify();
  const [text, setText] = useState<string | null>(null);
  const [more, setMore] = useState(false);

  const open = async () => {
    const now = new Date();
    const from = new Date(now.getTime() - 7 * DAY_MS).toISOString();
    const pend = await pending(null);
    const delivered: PackageView[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await history({ q: unit, status: 'entregue', block: '', from, cursor });
      delivered.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < MAX_PAGES);
    setMore(cursor !== null);
    const items: ProjectedItem[] = [];
    for (const p of pendingOfUnit(pend.items ?? [], block, unit)) items.push({ p: 'x', st: 'aguardando', rcv: minute(p.receivedAt), car: p.carrier });
    for (const p of delivered) {
      if (sameUnit(p, { block, unit }) && p.deliveredAt) items.push({ p: 'x', st: 'entregue', rcv: minute(p.receivedAt), cls: minute(p.deliveredAt), car: p.carrier });
    }
    setText(formatUnitSituation({ items }, { block, unit }, now));
  };

  const copy = () => {
    if (text === null) return;
    if (!navigator.clipboard?.writeText) return notify('Não foi possível copiar. Selecione o texto acima.', 'warn');
    navigator.clipboard.writeText(text).then(
      () => notify('Texto copiado.'),
      () => notify('Não foi possível copiar. Selecione o texto acima.', 'warn'),
    );
  };

  if (text === null) {
    return (
      <AsyncButton class="btn btn--ghost btn--block" onClick={open}>
        Situação do apto
      </AsyncButton>
    );
  }
  return (
    <div class="notice__actions" data-testid="situacao">
      <p class="notice__text">
        {text}
      </p>
      <a class="btn btn--primary btn--block" href={whatsappUrl(text)} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
        Enviar pelo WhatsApp
      </a>
      {more && <p class="muted">Pode haver mais retiradas na semana do que as contadas.</p>}
      <button type="button" class="btn btn--block" onClick={copy}>
        Copiar texto
      </button>
      <button type="button" class="btn btn--block btn--ghost" onClick={() => setText(null)}>
        Fechar
      </button>
    </div>
  );
}
