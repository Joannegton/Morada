import { useMemo, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { isEmptyReport, lastMonths, monthlyReport, monthName, reportText } from '../../domain/monthly-report';
import { formatDuration } from '../../domain/summary';
import { AsyncButton, useNotify, useSessionVersion } from '../common';

/** Relatório do mês fechado para prestação de contas. Só números agregados, sem dado de morador. */
export function MonthlyReportCard({ session }: { session: Session }) {
  const version = useSessionVersion(session);
  const notify = useNotify();
  const [sel, setSel] = useState(1); // padrão: mês anterior
  const now = useMemo(() => Date.now(), [version, sel]);
  const months = useMemo(() => lastMonths(now, 12), [version, sel]);
  const m = months[sel] ?? months[0] ?? { ano: 1970, mes: 1 };
  const report = useMemo(() => monthlyReport(session.list(), m.ano, m.mes, now), [version, sel]);
  const empty = isEmptyReport(report);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reportText(report, formatDuration));
      notify('Relatório copiado.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };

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
      <div aria-live="polite">
        {empty ? (
          <p class="muted" id="relatorio-mes-vazio">
            Sem encomendas neste mês
          </p>
        ) : (
          <dl class="summary">
            <dt>Recebidas</dt>
            <dd>{report.received}</dd>
            <dt>Entregues</dt>
            <dd>{report.delivered}</dd>
            <dt>Devolvidas</dt>
            <dd>{report.returned}</dd>
            <dt>Canceladas</dt>
            <dd>{report.cancelled}</dd>
            <dt>Paradas 7+ dias</dt>
            <dd>{report.stale}</dd>
            <dt>Aguardando no fim do mês</dt>
            <dd>{report.waitingAtEnd}</dd>
          </dl>
        )}
      </div>
      <AsyncButton class="btn" disabled={empty} describedBy={empty ? 'relatorio-mes-vazio' : undefined} onClick={copy}>
        Copiar relatório
      </AsyncButton>
    </div>
  );
}
