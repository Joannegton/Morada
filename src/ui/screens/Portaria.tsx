import { useEffect, useRef, useState } from 'preact/hooks';
import { pending, type PackageView } from '../../api/packages';
import { errorText } from '../../api/client';
import { cleanPendingQuery, SEARCH_MAX } from '../../domain/pending-view';
import { unitLabel } from '../../domain/packages';
import { groupByUnit, POLL_INTERVAL_MS } from '../../domain/session-guard';

/**
 * "Na portaria": pendentes do condomínio, lidas da API. Atualiza a cada 30 s só com a tela visível e ao voltar o foco,
 * com `ETag` (304 = nada mudou). O polling não renova a sessão (S3): quem renova é a interação, em `ClientApp`.
 */
export function Portaria() {
  const [items, setItems] = useState<PackageView[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const etag = useRef<string | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const r = await pending(etag.current);
        if (!alive) return;
        etag.current = r.etag;
        if (r.items) setItems(r.items);
        setError('');
      } catch (e) {
        if (alive) setError(errorText(e));
      } finally {
        inFlight.current = false;
      }
    };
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
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  const q = cleanPendingQuery(query);
  const groups = groupByUnit(items ?? [], Date.now()).filter(
    (g) => !q || g.unit.toUpperCase().includes(q) || g.block.toUpperCase().includes(q) || `${g.block}${g.unit}`.toUpperCase().includes(q),
  );
  const total = groups.reduce((n, g) => n + g.count, 0);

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
            <p role="status">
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
            </div>
          )}
          <ul class="list">
            {groups.map((g) => (
              <li key={g.key} class="list__row">
                <span class="list__button">
                  <span>
                    <strong>{unitLabel(g)}</strong>
                    <br />
                    <small class="muted">
                      {g.count} {g.count === 1 ? 'encomenda' : 'encomendas'}
                    </small>
                  </span>
                  {g.oldestDays >= 7 && <span class="tag tag--warn">há {g.oldestDays} dias</span>}
                </span>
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
      <p class="muted center">Receber e retirar chegam na próxima versão.</p>
    </section>
  );
}
