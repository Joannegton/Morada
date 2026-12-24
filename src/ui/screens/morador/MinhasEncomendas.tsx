import { useCallback, useEffect, useState } from 'preact/hooks';
import { CARRIER_LABEL, STATUS_LABEL } from '../../../../shared/domain/types.ts';
import { unitLabel } from '../../../../shared/domain/packages.ts';
import type { Me } from '../../../api/auth';
import { errorText } from '../../../api/client';
import { myPackages, type MyPackages } from '../../../api/me';

const MIN = 60_000;
const fmt = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const when = (minutes: number): string => fmt.format(new Date(minutes * MIN));

/** Área do morador: só as encomendas do próprio apto, pendentes primeiro. Sem quem retirou nem assinatura (o servidor não manda). */
export function MinhasEncomendas({ me }: { me: Me }) {
  const [data, setData] = useState<MyPackages | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setData(await myPackages());
      setError('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  const items = data?.items ?? [];
  const waiting = items.filter((i) => i.st === 'aguardando');
  const past = items.filter((i) => i.st !== 'aguardando');
  const unit = me.user.unit ? unitLabel({ block: me.user.block ?? '', unit: me.user.unit }) : '';

  return (
    <main class="content">
      <div class="row row--between">
        <h1>{unit ? `Encomendas do ${unit}` : 'Minhas encomendas'}</h1>
        <button type="button" class="btn btn--ghost btn--small" disabled={busy} aria-busy={busy} onClick={() => void load()}>
          Atualizar
        </button>
      </div>
      {error && (
        <p class="error" role="alert">
          {data ? `Não atualizou: ${error} Os dados abaixo podem estar desatualizados.` : error}
        </p>
      )}
      {data === null && !error && <p class="muted">Carregando…</p>}
      {data && (
        <>
          <h2>Na portaria</h2>
          {waiting.length === 0 ? (
            <p class="muted" data-testid="nada-na-portaria">
              Nada aguardando retirada.
            </p>
          ) : (
            <ul class="list" data-testid="na-portaria">
              {waiting.map((i) => (
                <li key={i.p} class="card">
                  <strong>{CARRIER_LABEL[i.car]}</strong> · chegou {when(i.rcv)}
                  {i.end && <span class="muted"> · final {i.end}</span>}
                  {i.nome && <div>Para: {i.nome}</div>}
                </li>
              ))}
            </ul>
          )}
          <h2>Histórico</h2>
          {past.length === 0 ? (
            <p class="muted">Nada nos últimos 60 dias.</p>
          ) : (
            <ul class="list" data-testid="historico-morador">
              {past.map((i) => (
                <li key={i.p} class="card">
                  <strong>{STATUS_LABEL[i.st]}</strong> · {CARRIER_LABEL[i.car]} · chegou {when(i.rcv)}
                  {i.cls !== undefined && <span> · baixa {when(i.cls)}</span>}
                  {i.end && <span class="muted"> · final {i.end}</span>}
                  {i.nome && <div>Para: {i.nome}</div>}
                </li>
              ))}
            </ul>
          )}
          {data.overflow && <p class="muted">Há mais encomendas do que cabem na tela.</p>}
        </>
      )}
    </main>
  );
}
