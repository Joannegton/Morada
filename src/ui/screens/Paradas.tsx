import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { returnMany, type PackageView } from '../../api/packages';
import { errorText } from '../../api/client';
import { cleanText, LIMITS, unitLabel } from '../../domain/packages';
import { groupWaiting, waitingDays } from '../../domain/pending-client';
import { AsyncButton, useNotify } from '../kit';

/**
 * Devolução em lote das paradas (administração): marca por encomenda ou por apto, pede o motivo e confirma com a contagem.
 * Tudo ou nada no servidor: se alguma já foi baixada, nenhuma é devolvida e a lista é relida.
 */
export function Paradas({ items, onChanged, onDone }: { items: PackageView[]; onChanged: () => void; onDone: () => void }) {
  const notify = useNotify();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const done = useRef(false);
  const now = Date.now();

  const groups = useMemo(() => groupWaiting(items), [items]);
  const visible = useMemo(() => new Set(items.map((p) => p.id)), [items]);
  // Só vale o que ainda está na tela (outra pessoa pode ter baixado, ou a busca pode ter escondido).
  const ids = [...selected].filter((id) => visible.has(id));

  useEffect(() => {
    setSelected((cur) => {
      const next = new Set([...cur].filter((id) => visible.has(id)));
      return next.size === cur.size ? cur : next;
    });
  }, [visible]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (confirming && !d.open) d.showModal();
    if (!confirming && d.open) d.close();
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
    const n = ids.length;
    try {
      await returnMany(ids, cleanText(reason, LIMITS.batchReason));
    } catch (e) {
      // O diálogo cobre os avisos da tela: a mensagem fica dentro dele. Pode ter sido baixada por outra pessoa: relê a lista.
      setError(errorText(e));
      onChanged();
      return;
    }
    notify(`${n} ${n === 1 ? 'encomenda devolvida' : 'encomendas devolvidas'}.`);
    setSelected(new Set());
    setReason('');
    setError('');
    setConfirming(false);
    done.current = true;
    onChanged();
  };

  return (
    <section class="card stack" aria-labelledby="return-title">
      <h2 id="return-title">Devolver paradas</h2>
      {groups.map((g) => {
        const count = g.items.filter((p) => selected.has(p.id)).length;
        const all = count === g.items.length;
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
                onChange={(e) => toggle(g.items.map((p) => p.id), e.currentTarget.checked)}
              />
              <span>Todas do apto ({g.items.length})</span>
            </label>
            {g.items.map((p) => (
              <label key={p.id} class="check">
                <input type="checkbox" checked={selected.has(p.id)} onChange={(e) => toggle([p.id], e.currentTarget.checked)} />
                <span>
                  {p.code} · há {waitingDays(p.receivedAt, now)} dias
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
            <AsyncButton type="submit" class="btn btn--primary field--grow" onClick={confirm} disabled={!cleanText(reason, LIMITS.batchReason) || ids.length === 0}>
              Devolver
            </AsyncButton>
          </div>
        </form>
      </dialog>
    </section>
  );
}
