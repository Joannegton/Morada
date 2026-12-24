import { useEffect, useMemo, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { exportCsv, monthlyReport } from '../../api/condo';
import { isEmptyReport, lastMonths, monthName, reportText, type MonthlyReport } from '../../domain/monthly-report';
import { formatDuration } from '../../domain/summary';
import { AsyncButton, downloadBlob, fileStamp, useNotify } from '../kit';

/** Planilha (CSV gerado no servidor, sem telefone) e relatório do mês (só contagens). */
export function Relatorios({ csv, report }: { csv: boolean; report: boolean }) {
  return (
    <section class="screen" aria-labelledby="relatorios-titulo">
      <h2 id="relatorios-titulo">Relatórios</h2>
      {report && <RelatorioMes />}
      {csv && <Planilha />}
    </section>
  );
}

function Planilha() {
  const notify = useNotify();
  const [days, setDays] = useState(30);
  const download = async () => {
    const blob = await exportCsv(days);
    downloadBlob(blob, `encomendas_${fileStamp()}.csv`);
    notify('Planilha baixada.');
  };
  return (
    <div class="card stack">
      <h3>Planilha</h3>
      <label class="field">
        Período da planilha
        <select value={days} onChange={(e) => setDays(Number(e.currentTarget.value))}>
          <option value={1}>Hoje (24h)</option>
          <option value={7}>Últimos 7 dias</option>
          <option value={30}>Últimos 30 dias</option>
          <option value={366}>Último ano</option>
        </select>
      </label>
      <AsyncButton class="btn btn--primary" onClick={download}>
        Baixar planilha (Excel / CSV)
      </AsyncButton>
      <p class="muted">A planilha não leva telefone e sai sem criptografia. Guarde em local seguro e apague quando não precisar mais. Cada download fica na auditoria.</p>
    </div>
  );
}

function RelatorioMes() {
  const notify = useNotify();
  const months = useMemo(() => lastMonths(Date.now(), 12), []);
  const [sel, setSel] = useState(1); // padrão: mês anterior
  const [data, setData] = useState<MonthlyReport | null>(null);
  const [error, setError] = useState('');
  const m = months[sel] ?? months[0] ?? { ano: 1970, mes: 1 };

  useEffect(() => {
    let alive = true;
    setData(null);
    monthlyReport(m.ano, m.mes).then(
      (r) => {
        if (!alive) return;
        setData(r);
        setError('');
      },
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, [sel]);

  const copy = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(reportText(data, formatDuration));
      notify('Relatório copiado.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };
  const empty = data !== null && isEmptyReport(data);

  return (
    <div class="card stack" data-testid="relatorio-mes">
      <h3>Relatório do mês</h3>
      <label class="field">
        Mês
        <select value={sel} onChange={(e) => setSel(Number(e.currentTarget.value))}>
          {months.map((x, i) => (
            <option key={i} value={i}>
              {monthName(x.ano, x.mes)}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <div aria-live="polite">
        {!data && !error && <p class="muted">Carregando…</p>}
        {empty && <p class="muted">Sem encomendas neste mês</p>}
        {data && !empty && (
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
            <dt>Paradas 7+ dias</dt>
            <dd>{data.stale}</dd>
            <dt>Aguardando no fim do mês</dt>
            <dd>{data.waitingAtEnd}</dd>
          </dl>
        )}
      </div>
      <button type="button" class="btn" disabled={!data || empty} onClick={() => void copy()}>
        Copiar relatório
      </button>
    </div>
  );
}
