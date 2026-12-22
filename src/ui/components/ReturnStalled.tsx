import { useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { daysWaiting, LIMITS, unitLabel, type UnitGroup } from '../../domain/packages';
import { stalledPackages } from '../../domain/pending-view';
import { AsyncButton, errorMessage, useNotify } from '../common';

/** Devolução em lote das paradas: marca por encomenda ou por apto, pede o motivo e confirma com a contagem. */
export function ReturnStalled({
  session,
  groups,
  now,
  onDone,
}: {
  session: Session;
  groups: UnitGroup[];
  now: Date;
  onDone: () => void;
}) {
  const notify = useNotify();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  const done = useRef(false);

  const rows = groups.map((g) => ({ g, packages: stalledPackages(g, now) })).filter((r) => r.packages.length > 0);
  const visibleKey = rows.flatMap((r) => r.packages.map((p) => p.id)).sort().join(',');
  // Só vale o que ainda está na tela (outra aba pode ter baixado ou a busca pode ter escondido).
  const ids = [...selected].filter((id) => visibleKey.split(',').includes(id));

  useEffect(() => {
    const visible = new Set(visibleKey.split(','));
    setSelected((cur) => {
      const next = new Set([...cur].filter((id) => visible.has(id)));
      return next.size === cur.size ? cur : next;
    });
  }, [visibleKey]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (confirming && !d.open) d.showModal();
    if (!confirming && d.open) d.close();
    // Depois de fechar o diálogo (que devolve o foco ao botão), o foco vai para o total.
    if (!confirming && done.current) {
      done.current = false;
      onDone();
    }
  }, [confirming]);

  const toggle = (list: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of list) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  };

  const confirm = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const n = ids.length;
      await session.closeMany(ids, 'devolvido', reason);
      notify(`${n} ${n === 1 ? 'encomenda devolvida' : 'encomendas devolvidas'}.`);
      setSelected(new Set());
      setReason('');
      setError('');
      setConfirming(false);
      done.current = true;
    } catch (err) {
      // O diálogo cobre os avisos da tela: a mensagem fica dentro dele.
      setError(errorMessage(err));
    } finally {
      busy.current = false;
    }
  };

  return (
    <section class="card stack" aria-labelledby="return-title">
      <h2 id="return-title">Devolver paradas</h2>
      {rows.map(({ g, packages }) => {
        const count = packages.filter((p) => selected.has(p.id)).length;
        const all = count === packages.length;
        return (
          <fieldset key={g.key} class="stack">
            <legend>{unitLabel(g)}</legend>
            <label class="check">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => {
                  if (el) el.indeterminate = count > 0 && !all;
                }}
                onChange={(e) => toggle(packages.map((p) => p.id), e.currentTarget.checked)}
              />
              <span>Todas do apto ({packages.length})</span>
            </label>
            {packages.map((p) => (
              <label key={p.id} class="check">
                <input type="checkbox" checked={selected.has(p.id)} onChange={(e) => toggle([p.id], e.currentTarget.checked)} />
                <span>
                  {p.code} · há {daysWaiting(p, now)} dias
                </span>
              </label>
            ))}
          </fieldset>
        );
      })}
      <p role="status">
        Selecionadas: <strong data-testid="return-count">{ids.length}</strong>
      </p>
      <button
        type="button"
        class="btn btn--primary"
        disabled={ids.length === 0}
        aria-haspopup="dialog"
        onClick={() => {
          setError('');
          setConfirming(true);
        }}
      >
        Marcar como devolvidas
      </button>
      <dialog ref={dialog} class="sheet-modal" aria-labelledby="return-confirm-title" onClose={() => setConfirming(false)}>
        <h2 id="return-confirm-title">
          Devolver {ids.length} {ids.length === 1 ? 'encomenda' : 'encomendas'}?
        </h2>
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <label class="field">
            Motivo
            <input
              value={reason}
              maxLength={LIMITS.batchReason}
              onInput={(e) => {
                setReason(e.currentTarget.value);
                setError('');
              }}
            />
          </label>
          {error && (
            <p class="form-error" role="alert">
              {error}
            </p>
          )}
          <div class="row">
            <button type="button" class="btn btn--ghost" onClick={() => setConfirming(false)}>
              Voltar
            </button>
            <AsyncButton type="submit" class="btn btn--primary field--grow" onClick={confirm} disabled={!reason.trim() || ids.length === 0}>
              Devolver
            </AsyncButton>
          </div>
        </form>
      </dialog>
    </section>
  );
}
