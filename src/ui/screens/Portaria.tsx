import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { can, type Role } from '../../../shared/domain/permissions.ts';
import { pending, type PackageView } from '../../api/packages';
import { errorText } from '../../api/client';
import { stalled, STALLED_DAYS } from '../../domain/pending-client';
import { cleanPendingQuery, SEARCH_MAX } from '../../domain/pending-view';
import { unitLabel } from '../../domain/packages';
import { groupByUnit, POLL_INTERVAL_MS } from '../../domain/session-guard';
import { Paradas } from './Paradas';
import type { PickupTarget } from './Retirar';
import { Resumo } from './Resumo';

/**
 * "Na portaria": pendentes do condomínio, lidas da API. Atualiza a cada 30 s só com a tela visível e ao voltar o foco,
 * com `ETag` (304 = nada mudou). O polling não renova a sessão (S3): quem renova é a interação, em `ClientApp`.
 */
export function Portaria({ role, onPickup }: { role: Role; onPickup: (t: PickupTarget) => void }) {
  const [items, setItems] = useState<PackageView[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [onlyStalled, setOnlyStalled] = useState(false);
  const totalRef = useRef<HTMLParagraphElement>(null);
  const etag = useRef<string | null>(null);
  const inFlight = useRef(false);

  const alive = useRef(true);
  const load = useCallback(async (force = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const r = await pending(force ? null : etag.current);
      if (!alive.current) return;
      etag.current = r.etag;
      if (r.items) setItems(r.items);
      setError('');
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      alive.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [load]);

  const q = cleanPendingQuery(query);
  const groups = groupByUnit(onlyStalled ? stalled(items ?? [], Date.now()) : (items ?? []), Date.now()).filter(
    (g) => !q || g.unit.toUpperCase().includes(q) || g.block.toUpperCase().includes(q) || `${g.block}${g.unit}`.toUpperCase().includes(q),
  );
  const total = groups.reduce((n, g) => n + g.count, 0);
  const admin = can(role, 'devolver-lote');
  const matches = (p: PackageView) => !q || p.unit.toUpperCase().includes(q) || p.block.toUpperCase().includes(q) || `${p.block}${p.unit}`.toUpperCase().includes(q);
  const stalledItems = onlyStalled ? stalled((items ?? []).filter(matches), Date.now()) : [];

  return (
    <section class="screen">
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {items === null && !error && <p class="muted center">Carregando…</p>}
      {items !== null && (
        <>
          <div class="card row row--between">
            <p role="status" ref={totalRef} tabIndex={-1}>
              <strong data-testid="pending-total">{total}</strong> {total === 1 ? 'encomenda' : 'encomendas'} em <strong>{groups.length}</strong>{' '}
              {groups.length === 1 ? 'apartamento' : 'apartamentos'}
            </p>
          </div>
          {items.length > 0 && (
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
              {admin && (
                <label class="check">
                  <input type="checkbox" checked={onlyStalled} onChange={(e) => setOnlyStalled(e.currentTarget.checked)} />
                  <span>Só paradas há {STALLED_DAYS}+ dias</span>
                </label>
              )}
            </div>
          )}
          {admin && onlyStalled && stalledItems.length > 0 && (
            <Paradas items={stalledItems} onChanged={() => void load(true)} onDone={() => totalRef.current?.focus()} />
          )}
          <ul class="list">
            {groups.map((g) => (
              <li key={g.key} class="list__row">
                <button type="button" class="list__button" disabled={!can(role, 'retirar')} onClick={() => onPickup({ block: g.block, unit: g.unit })}>
                  <span>
                    <strong>{unitLabel(g)}</strong>
                    <br />
                    <small class="muted">
                      {g.count} {g.count === 1 ? 'encomenda' : 'encomendas'}
                    </small>
                  </span>
                  {g.oldestDays >= STALLED_DAYS && <span class="tag tag--warn">há {g.oldestDays} dias</span>}
                </button>
              </li>
            ))}
          </ul>
          {items.length === 0 && (
            <p class="muted center" role="status">
              Nenhuma encomenda aguardando retirada.
            </p>
          )}
          {items.length > 0 && total === 0 && (
            <p class="muted center" role="status">
              Nada encontrado com esse filtro.
            </p>
          )}
        </>
      )}
      {can(role, 'resumo-turno') && <Resumo long={can(role, 'relatorios')} />}
    </section>
  );
}
