import { useEffect, useState } from 'preact/hooks';
import { notice as fetchNotice, type Notice } from '../../api/condo';
import { AsyncButton, useNotify } from '../kit';

/** Só abre link do WhatsApp: qualquer outro destino vindo da resposta é descartado. */
const WA_PREFIX = 'https://wa.me/';

/**
 * Botão "Avisar": o servidor devolve o texto (sem nome nem código) e o link do WhatsApp só deste apto. Nada é guardado no aparelho:
 * os links vivem na memória da tela e somem ao fechar. O porteiro nunca recebe a lista de telefones.
 */
export function Avisar({ block, unit, kind }: { block: string; unit: string; kind: 'arrival' | 'pickup' }) {
  const notify = useNotify();
  const [data, setData] = useState<Notice | null>(null);
  useEffect(() => setData(null), [block, unit, kind]);

  const open = async () => setData(await fetchNotice(block, unit, kind));
  const copy = () => {
    if (!data || !navigator.clipboard?.writeText) return notify('Não foi possível copiar. Selecione o texto acima.', 'warn');
    navigator.clipboard.writeText(data.text).then(
      () => notify('Aviso copiado.'),
      () => notify('Não foi possível copiar. Selecione o texto acima.', 'warn'),
    );
  };

  if (!data) {
    return (
      <AsyncButton class="btn btn--block" onClick={open}>
        Avisar o morador
      </AsyncButton>
    );
  }
  return (
    <div class="notice__actions" data-testid="aviso">
      <p class="notice__text">{data.text}</p>
      {data.links
        .filter((l) => l.href.startsWith(WA_PREFIX))
        .map((l) => (
        <a key={l.href} class="btn btn--primary btn--block" href={l.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
          {l.label}
        </a>
      ))}
      <button type="button" class="btn btn--block" onClick={copy}>
        Copiar aviso
      </button>
    </div>
  );
}
