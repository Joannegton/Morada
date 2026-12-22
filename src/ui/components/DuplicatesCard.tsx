import { useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { findPendingDuplicates } from '../../domain/duplicates';
import { unitLabel } from '../../domain/packages';
import { AsyncButton, useNotify } from '../common';

const REASON = 'etiqueta repetida';

function formatTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Etiquetas repetidas entre as pendentes (mesma encomenda lançada em dois aparelhos, por exemplo ao juntar dados no
 * pareamento, ID-038). Nada é apagado nem unido sozinho: o porteiro confere e cancela UMA delas, depois de confirmar
 * (continua no Histórico como cancelada). O app não sugere qual cancelar nem mostra quem lançou cada uma: `receivedAt` e
 * o nome no evento são controláveis por quem enviou o registro.
 */
export function DuplicatesCard({ session }: { session: Session }) {
  const notify = useNotify();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const groups = findPendingDuplicates(session.list());
  if (groups.length === 0) return null;
  return (
    <div class="card stack" role="status" data-testid="duplicates">
      <h3>Etiqueta registrada mais de uma vez</h3>
      <p class="muted">Pode ser a mesma encomenda lançada em dois aparelhos. Confira e cancele a repetida. Nada foi apagado.</p>
      <ul class="list">
        {groups.map((g) => (
          <li key={g.code} class="stack" data-testid="duplicate-group">
            <strong>{g.code}</strong>
            <ul class="stack">
              {g.packages.map((p) => (
                <li key={p.id} class="stack">
                  <span>
                    {unitLabel(p)} · {formatTime(p.receivedAt)}
                  </span>
                  {confirmId === p.id ? (
                    <div class="stack">
                      <p class="warning">
                        Cancelar a encomenda de {unitLabel(p)} lançada em {formatTime(p.receivedAt)}?
                      </p>
                      <AsyncButton
                        class="btn btn--danger btn--small"
                        onClick={async () => {
                          await session.close(p.id, 'cancelado', REASON);
                          setConfirmId(null);
                          notify('Repetida cancelada. Ela continua no Histórico.');
                        }}
                      >
                        Sim, cancelar esta
                      </AsyncButton>
                      <button type="button" class="btn btn--small" onClick={() => setConfirmId(null)}>
                        Voltar
                      </button>
                    </div>
                  ) : (
                    <button type="button" class="btn btn--small" onClick={() => setConfirmId(p.id)}>
                      Cancelar esta
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
