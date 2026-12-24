import { useEffect, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { summary as fetchSummary, type SummaryView } from '../../api/packages';
import { formatDuration } from '../../domain/summary';

const DAY_MS = 86_400_000;

/**
 * Resumo calculado no servidor (rota `resumo-turno`, equipe toda; limite de 400 dias). Quem só tem `resumo-turno` vê as
 * últimas 24 h; os períodos longos (7 e 30 dias, último ano) são de quem tem `relatorios` (`long`).
 */
export function Resumo({ long }: { long: boolean }) {
  const [days, setDays] = useState(1);
  const [data, setData] = useState<SummaryView | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setData(null);
    fetchSummary(new Date(Date.now() - days * DAY_MS).toISOString()).then(
      (r) => {
        if (!alive) return;
        setData(r);
        setError('');
      },
      (e) => {
        if (alive) setError(errorText(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [days]);

  return (
    <div class="card stack" data-testid="resumo">
      <h3>Resumo</h3>
      {long ? (
        <label class="field">
          Período do resumo
          <select value={days} onChange={(e) => setDays(Number(e.currentTarget.value))}>
            <option value={1}>Hoje (24h)</option>
            <option value={7}>Últimos 7 dias</option>
            <option value={30}>Últimos 30 dias</option>
            <option value={365}>Último ano</option>
          </select>
        </label>
      ) : (
        <p class="muted">Últimas 24 horas</p>
      )}
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <p class="muted">Carregando…</p>}
      {data && (
        <>
          <h4>No período</h4>
          <dl class="summary">
            <dt>Recebidas</dt>
            <dd>{data.received}</dd>
            <dt>Entregues</dt>
            <dd>{data.delivered}</dd>
            <dt>Devolvidas</dt>
            <dd>{data.returned}</dd>
            <dt>Canceladas</dt>
            <dd>{data.cancelled}</dd>
            <dt>Tempo médio até a retirada</dt>
            <dd>{data.avgPickupMs === null ? '—' : formatDuration(data.avgPickupMs)}</dd>
          </dl>
          <h4>Agora na portaria</h4>
          <dl class="summary">
            <dt>Ainda na portaria</dt>
            <dd>{data.waitingNow}</dd>
            <dt>Paradas há 7+ dias</dt>
            <dd>{data.staleNow}</dd>
          </dl>
        </>
      )}
    </div>
  );
}
