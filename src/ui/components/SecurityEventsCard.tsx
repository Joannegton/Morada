import type { SecurityView } from '../../db/sync-devices';
import type { PairedEvent } from '../../domain/security';
import { dayMonth, eventText } from '../../domain/security';

export const UNPAIRED_TEXT = 'Ação sem registro do aparelho';
export const ORPHAN_TEXT = 'Registro do aparelho sem evento no servidor';
const SHOWN = 50;

function Row({ item, labels }: { item: PairedEvent; labels: Map<string, string> }) {
  const { event, audit, unpaired, suspicious } = item;
  const target = audit?.targetLabel ?? (event.targetDevice ? labels.get(event.targetDevice) : undefined);
  const flagged = unpaired || suspicious !== null;
  return (
    <li key={event.id} class={flagged ? 'event--flag' : undefined} data-testid={flagged ? 'event-unpaired' : 'event'}>
      <strong>
        {dayMonth(event.on)} · {eventText(event.type)}
      </strong>
      {event.viaRecovery && <span class="muted"> (com o código de recuperação)</span>}
      {audit && (
        <span class="muted">
          {' '}
          — {audit.by}, {audit.deviceLabel}
        </span>
      )}
      {target && <span class="muted"> — {target}</span>}
      {unpaired && (
        <p class="warning" role="status">
          {UNPAIRED_TEXT}. Confirme com o síndico se foi alguém da portaria.
        </p>
      )}
      {suspicious && (
        <p class="warning" role="status">
          {suspicious}
        </p>
      )}
    </li>
  );
}

/**
 * Segurança > Eventos: o que o servidor registrou, com quem fez (quando o aparelho deixou o registro cifrado).
 * O que merece atenção (sem par, fora do padrão, registro sem evento) fica sempre no topo, fora do corte dos 50.
 */
export function SecurityEventsCard({ view, labels }: { view: SecurityView; labels: Map<string, string> }) {
  const attention = view.items.filter((i) => i.unpaired || i.suspicious !== null);
  const normal = view.items.filter((i) => !i.unpaired && i.suspicious === null);
  const total = attention.length + view.orphans.length;
  return (
    <div class="card stack" data-testid="events-card">
      <h3>Eventos de segurança</h3>
      {total > 0 && (
        <p class="warning" role="status" data-testid="events-attention">
          {total === 1 ? '1 item pede atenção' : `${total} itens pedem atenção`}.
        </p>
      )}
      <ul class="list-plain">
        {view.orphans.map((a, i) => (
          <li key={`o${i}`} class="event--flag" data-testid="event-orphan">
            <strong>
              {dayMonth(a.at.slice(0, 10))} · {a.type}
            </strong>
            <span class="muted">
              {' '}
              — {a.by}, {a.deviceLabel}
            </span>
            <p class="warning" role="status">
              {ORPHAN_TEXT}. Avise o síndico.
            </p>
          </li>
        ))}
        {attention.map((i) => (
          <Row key={i.event.id} item={i} labels={labels} />
        ))}
        {normal.slice(0, SHOWN).map((i) => (
          <Row key={i.event.id} item={i} labels={labels} />
        ))}
      </ul>
      {view.items.length === 0 && <p class="muted">Nenhum evento.</p>}
      {normal.length > SHOWN && <p class="muted">Mostrando os {SHOWN} mais recentes.</p>}
    </div>
  );
}
