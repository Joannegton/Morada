import { useMemo, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { needsBackupReminder } from '../../domain/backupReminder';
import { formatPendingNotice, groupPendingByUnit, sameUnit, unitLabel } from '../../domain/packages';
import {
  cleanPendingQuery,
  listedUnitsForQuery,
  formatStalledList,
  oldestDays,
  SEARCH_MAX,
  STALLED_DAYS,
  viewPending,
  type PendingOrder,
} from '../../domain/pending-view';
import { formatShiftSummary, summarizeShift } from '../../domain/summary';
import { DuplicatesCard } from '../components/DuplicatesCard';
import { NoticeSheet } from '../components/NoticeSheet';
import { SituationSheet } from '../components/SituationSheet';
import { ReturnStalled } from '../components/ReturnStalled';
import { useNotify, useSessionVersion } from '../common';
import type { PickupTarget } from './Pickup';

export function Pending({
  session,
  shiftStart,
  onPickup,
  onGoSettings,
}: {
  session: Session;
  shiftStart: number;
  onPickup: (t: PickupTarget) => void;
  onGoSettings: () => void;
}) {
  const version = useSessionVersion(session);
  const notify = useNotify();
  const now = new Date();
  const allGroups = groupPendingByUnit(session.list());
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<PendingOrder>('apto');
  const [onlyStalled, setOnlyStalled] = useState(false);
  const groups = viewPending(allGroups, { query, order, onlyStalled }, now);
  // Apto válido da lista, sem pendência, que a busca nomeia por inteiro: atalho para a situação dele.
  const listed = listedUnitsForQuery(session.settings.unitList, query).filter((u) => !allGroups.some((g) => sameUnit(g, u)));
  const filtering = query !== '' || onlyStalled;
  const [notifyKey, setNotifyKey] = useState<string | null>(null);
  const notifyGroup = groups.find((g) => g.key === notifyKey);
  const [situation, setSituation] = useState<{ block: string; unit: string } | null>(null);
  const totalRef = useRef<HTMLParagraphElement>(null);
  const total = groups.reduce((n, g) => n + g.packages.length, 0);

  const copyNotice = async () => {
    try {
      await navigator.clipboard.writeText(formatPendingNotice(allGroups, now));
      notify('Aviso copiado. Cole no grupo do condomínio.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };

  const copyStalled = async () => {
    try {
      await navigator.clipboard.writeText(formatStalledList(allGroups, now));
      notify('Lista de paradas copiada.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };
  const operator = session.operator;
  // O resumo só recalcula quando a sessão, o porteiro ou o início do turno mudam.
  const shift = useMemo(() => summarizeShift(session.list(), operator, shiftStart, Date.now()), [session, version, operator, shiftStart]);
  const copyShift = async () => {
    try {
      const at = Date.now();
      const fresh = summarizeShift(session.list(), operator, shiftStart, at);
      await navigator.clipboard.writeText(formatShiftSummary(fresh, operator, shiftStart, at));
      notify('Resumo do turno copiado.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };
  const stalledCount = allGroups.filter((g) => oldestDays(g, now) >= STALLED_DAYS).length;

  return (
    <section class="screen">
      {needsBackupReminder(session.settings.lastBackupAt, session.list().length > 0, now) && (
        <div class="card row row--between backup-reminder" role="status">
          <span>Faça o backup semanal</span>
          <button type="button" class="btn btn--small" onClick={onGoSettings}>
            Ir para Ajustes
          </button>
        </div>
      )}
      <DuplicatesCard session={session} />
      <section class="card stack" aria-labelledby="shift-title">
        <h2 id="shift-title">Seu turno</h2>
        <p>
          Recebidas: <strong>{shift.received}</strong> · Entregues: <strong>{shift.delivered}</strong>
        </p>
        <p>
          Na portaria agora: <strong>{shift.waitingNow}</strong> · Encomendas paradas {STALLED_DAYS}+: <strong>{shift.stalledNow}</strong>
        </p>
        <button type="button" class="btn" onClick={copyShift}>
          Copiar resumo do turno
        </button>
      </section>
      <div class="card row row--between">
        <p role="status" ref={totalRef} tabIndex={-1}>
          <strong data-testid="pending-total">{total}</strong> {total === 1 ? 'encomenda' : 'encomendas'} em <strong>{groups.length}</strong>{' '}
          {groups.length === 1 ? 'apartamento' : 'apartamentos'}
        </p>
        <button type="button" class="btn" onClick={copyNotice} disabled={allGroups.length === 0}>
          Copiar lista geral
        </button>
      </div>

      {allGroups.length > 0 && (
        <div class="card stack">
          <label class="field">
            Buscar apto
            <input
              type="search"
              value={query}
              maxLength={SEARCH_MAX}
              autocomplete="off"
              placeholder="Apto ou bloco"
              onInput={(e) => {
                const clean = cleanPendingQuery(e.currentTarget.value);
                e.currentTarget.value = clean;
                setQuery(clean);
              }}
            />
          </label>
          <div class="row">
            <label class="field field--grow">
              Ordem
              <select value={order} onChange={(e) => setOrder(e.currentTarget.value === 'antigas' ? 'antigas' : 'apto')}>
                <option value="apto">Por apto</option>
                <option value="antigas">Mais antigas primeiro</option>
              </select>
            </label>
            <button type="button" class="btn" onClick={copyStalled} disabled={stalledCount === 0}>
              Copiar lista de paradas
            </button>
          </div>
          {stalledCount === 0 && <small class="muted">Nenhuma parada há {STALLED_DAYS}+ dias</small>}
          <label class="check">
            <input type="checkbox" checked={onlyStalled} onChange={(e) => setOnlyStalled(e.currentTarget.checked)} />
            <span>Só paradas há {STALLED_DAYS}+ dias</span>
          </label>
        </div>
      )}

      {onlyStalled && groups.length > 0 && <ReturnStalled session={session} groups={groups} now={now} onDone={() => totalRef.current?.focus()} />}
      <ul class="list">
        {groups.map((g) => {
          const oldest = oldestDays(g, now);
          return (
            <li key={g.key} class="list__row">
              <button type="button" class="list__button" onClick={() => onPickup({ block: g.block, unit: g.unit })}>
                <span>
                  <strong>{unitLabel(g)}</strong>
                  <br />
                  <small class="muted">
                    {g.packages.length} {g.packages.length === 1 ? 'encomenda' : 'encomendas'}
                  </small>
                </span>
                {oldest >= STALLED_DAYS && <span class="tag tag--warn">há {oldest} dias</span>}
              </button>
              <button
                type="button"
                class="btn"
                aria-label={`Avisar ${unitLabel(g)}`}
                aria-haspopup="dialog"
                onClick={() => setNotifyKey(g.key)}
              >
                Avisar
              </button>
            </li>
          );
        })}
      </ul>
      {notifyGroup && (
        <NoticeSheet
          session={session}
          block={notifyGroup.block}
          unit={notifyGroup.unit}
          title={`Avisar ${unitLabel(notifyGroup)}`}
          count={notifyGroup.packages.length}
          onClose={() => setNotifyKey(null)}
        />
      )}
      {situation && (
        <SituationSheet session={session} block={situation.block} unit={situation.unit} onClose={() => setSituation(null)} />
      )}
      {allGroups.length === 0 && <p class="muted center" role="status">Nenhuma encomenda aguardando retirada.</p>}
      {allGroups.length > 0 && total === 0 && filtering && listed.length === 0 && (
        <p class="muted center" role="status">Nada encontrado com esse filtro.</p>
      )}
      {listed.map((u) => (
          <button key={`${u.block}|${u.unit}`} type="button" class="btn btn--block" aria-haspopup="dialog" onClick={() => setSituation(u)}>
            Situação do {unitLabel(u)}
          </button>
        ))}
    </section>
  );
}
