import { useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { needsBackupReminder } from '../../domain/backupReminder';
import { daysWaiting, formatPendingNotice, groupPendingByUnit, unitLabel } from '../../domain/packages';
import { DuplicatesCard } from '../components/DuplicatesCard';
import { NoticeSheet } from '../components/NoticeSheet';
import { useNotify, useSessionVersion } from '../common';
import type { PickupTarget } from './Pickup';

export function Pending({
  session,
  onPickup,
  onGoSettings,
}: {
  session: Session;
  onPickup: (t: PickupTarget) => void;
  onGoSettings: () => void;
}) {
  useSessionVersion(session);
  const notify = useNotify();
  const now = new Date();
  const groups = groupPendingByUnit(session.list());
  const [notifyKey, setNotifyKey] = useState<string | null>(null);
  const notifyGroup = groups.find((g) => g.key === notifyKey);
  const total = groups.reduce((n, g) => n + g.packages.length, 0);

  const copyNotice = async () => {
    try {
      await navigator.clipboard.writeText(formatPendingNotice(groups, now));
      notify('Aviso copiado. Cole no grupo do condomínio.');
    } catch {
      notify('Não foi possível copiar.', 'error');
    }
  };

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
      <div class="card row row--between">
        <p>
          <strong>{total}</strong> {total === 1 ? 'encomenda' : 'encomendas'} em <strong>{groups.length}</strong>{' '}
          {groups.length === 1 ? 'apartamento' : 'apartamentos'}
        </p>
        <button type="button" class="btn" onClick={copyNotice} disabled={total === 0}>
          Copiar lista geral
        </button>
      </div>

      <ul class="list">
        {groups.map((g) => {
          const oldest = Math.max(...g.packages.map((p) => daysWaiting(p, now)));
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
                {oldest >= 7 && <span class="tag tag--warn">há {oldest} dias</span>}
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
      {total === 0 && <p class="muted center">Nenhuma encomenda aguardando retirada.</p>}
    </section>
  );
}
