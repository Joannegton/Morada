import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { can, type Role } from '../../../shared/domain/permissions.ts';
import { errorText } from '../../api/client';
import { correctPickup } from '../../api/condo';
import {
  cancelPackage,
  changeUnit,
  detail as fetchDetail,
  history,
  returnPackage,
  signature as fetchSignature,
  type EventView,
  type PackageView,
} from '../../api/packages';
import { EVENT_LABEL } from '../../domain/event-label';
import { PERIOD_LABEL, periodStart, type HistoryPeriod } from '../../domain/history-filter';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit, sameUnit, unitLabel } from '../../domain/packages';
import { CARRIER_LABEL, STATUS_LABEL, type PackageStatus } from '../../domain/types';
import { AsyncButton, focusLater, formatDateTime, useNotify } from '../kit';

const SEARCH_DEBOUNCE_MS = 300;

/** Histórico: o servidor filtra e pagina (busca, situação, bloco, período); "Mostrar mais" segue o cursor. */
export function Historico({ role }: { role: Role }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<PackageStatus | ''>('');
  const [block, setBlock] = useState('');
  const [period, setPeriod] = useState<HistoryPeriod>('tudo');
  const [items, setItems] = useState<PackageView[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const seq = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);

  // O campo responde na hora; só a busca no servidor espera a pausa na digitação.
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  const filter = useCallback(
    (cursor: string | null) => {
      const start = periodStart(period, new Date());
      return { q: search, status, block: block.trim(), from: start === null ? '' : new Date(start).toISOString(), cursor };
    },
    [search, status, block, period],
  );

  // Mudou a busca, um filtro ou voltou do detalhe: primeira página de novo. Resposta atrasada de busca antiga é ignorada.
  useEffect(() => {
    const mine = ++seq.current;
    setError('');
    history(filter(null)).then(
      (r) => {
        if (mine !== seq.current) return;
        setItems(r.items);
        setNext(r.nextCursor);
      },
      (e) => {
        if (mine === seq.current) setError(errorText(e));
      },
    );
  }, [filter, refresh]);

  const showMore = async () => {
    if (!next || loadingMore) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const r = await history(filter(next));
      if (mine !== seq.current) return;
      setItems((cur) => {
        const seen = new Set((cur ?? []).map((p) => p.id));
        return [...(cur ?? []), ...r.items.filter((p) => !seen.has(p.id))];
      });
      setNext(r.nextCursor);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingMore(false);
    }
  };

  if (openId) {
    const id = openId;
    const close = () => {
      setOpenId(null);
      setRefresh((n) => n + 1);
      focusLater(
        () => document.querySelector<HTMLElement>(`[data-package-id="${CSS.escape(id)}"]`) ?? document.querySelector<HTMLElement>('.list__button') ?? searchInput.current,
        50,
      );
    };
    return <Detalhe id={id} role={role} onClose={close} />;
  }

  return (
    <section class="screen">
      <div class="card row">
        <input
          ref={searchInput}
          class="field--grow"
          type="search"
          value={query}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder="Código, apto, nome ou quem retirou"
          autoComplete="off"
          maxLength={64}
          aria-label="Buscar no histórico"
        />
        <input aria-label="Bloco" value={block} onInput={(e) => setBlock(e.currentTarget.value)} placeholder="Bloco" maxLength={10} autoComplete="off" size={6} />
        <select aria-label="Situação" value={status} onChange={(e) => setStatus(e.currentTarget.value as PackageStatus | '')}>
          <option value="">Todas</option>
          {Object.entries(STATUS_LABEL).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <select aria-label="Período" value={period} onChange={(e) => setPeriod(e.currentTarget.value as HistoryPeriod)}>
          {Object.entries(PERIOD_LABEL).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {items === null && !error && <p class="muted center">Carregando…</p>}
      <ul class="list">
        {(items ?? []).map((p) => (
          <li key={p.id}>
            <button type="button" class="list__button" data-package-id={p.id} onClick={() => setOpenId(p.id)}>
              <span>
                <strong>{unitLabel(p)}</strong> · {p.code}
                <br />
                <small class="muted">{formatDateTime(p.receivedAt)}</small>
              </span>
              <span class={`tag tag--${p.status}`}>
                <span class="sr-only">Situação: </span>
                {STATUS_LABEL[p.status]}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {next && (
        <div class="stack center">
          <button type="button" class="btn" onClick={() => void showMore()} disabled={loadingMore}>
            {loadingMore ? 'Aguarde…' : 'Mostrar mais'}
          </button>
        </div>
      )}
      {items !== null && items.length === 0 && (
        <p class="muted center" role="status">
          Nada encontrado.
        </p>
      )}
    </section>
  );
}

function Detalhe({ id, role, onClose }: { id: string; role: Role; onClose: () => void }) {
  const notify = useNotify();
  const [pkg, setPkg] = useState<PackageView | null>(null);
  const [events, setEvents] = useState<EventView[]>([]);
  const [error, setError] = useState('');
  const [signatureUrl, setSignatureUrl] = useState<string | null>(null);
  const [action, setAction] = useState<'mover' | 'devolvido' | 'cancelado' | 'retirada' | null>(null);
  const [unit, setUnit] = useState('');
  const [block, setBlock] = useState('');
  const [reason, setReason] = useState('');
  const title = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetchDetail(id);
      setPkg(r.package);
      setEvents(r.events);
      setError('');
    } catch (e) {
      setError(errorText(e));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (pkg) focusLater(() => title.current, 0);
  }, [pkg === null]);

  // A assinatura só é pedida ao abrir o detalhe e só quando o servidor diz que esta pessoa pode ver (S12). A URL é liberada ao sair.
  const showSignature = pkg?.signatureVisible === true;
  useEffect(() => {
    if (!showSignature) {
      setSignatureUrl(null);
      return;
    }
    let url: string | null = null;
    let cancelled = false;
    fetchSignature(id).then(
      (blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSignatureUrl(url);
      },
      () => notify('Não foi possível abrir a assinatura.', 'error'),
    );
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, showSignature]);

  const startAction = (a: 'mover' | 'devolvido' | 'cancelado' | 'retirada') => {
    if (!pkg) return;
    setUnit(pkg.unit);
    setBlock(pkg.block);
    setReason(a === 'retirada' ? (pkg.pickedUpBy ?? '') : '');
    setAction(a);
  };

  const commit = async () => {
    if (!pkg || !action) return;
    const why = cleanText(reason, LIMITS.batchReason);
    if (action === 'retirada') await correctPickup(pkg.id, cleanText(reason, LIMITS.operator));
    else if (action === 'mover') await changeUnit(pkg.id, normalizeBlock(block), normalizeUnit(unit));
    else if (action === 'devolvido') await returnPackage(pkg.id, why);
    else await cancelPackage(pkg.id, why);
    notify('Alteração registrada.');
    setAction(null);
    await load();
  };

  if (!pkg) {
    return (
      <section class="screen">
        <button type="button" class="btn btn--ghost" onClick={onClose}>
          ← Voltar
        </button>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : (
          <p class="muted center">Carregando…</p>
        )}
      </section>
    );
  }

  const open = pkg.status === 'aguardando';
  const canMove = open && can(role, 'corrigir-apto');
  const canReturn = open && can(role, 'devolver');
  const canCancel = open && can(role, 'cancelar');
  const canFixPickup = pkg.status === 'entregue' && can(role, 'corrigir-retirada');
  const sameAsCurrent = sameUnit({ block, unit }, pkg);

  return (
    <section class="screen">
      <button type="button" class="btn btn--ghost" onClick={onClose}>
        ← Voltar
      </button>
      <div class="card">
        <h2 ref={title} tabIndex={-1}>
          {unitLabel(pkg)}
        </h2>
        <dl class="details">
          <dt>Código</dt>
          <dd>{pkg.code}</dd>
          <dt>Transportadora</dt>
          <dd>{CARRIER_LABEL[pkg.carrier]}</dd>
          <dt>Destinatário</dt>
          <dd>{pkg.recipientName || '—'}</dd>
          <dt>Situação</dt>
          <dd>{STATUS_LABEL[pkg.status]}</dd>
          {pkg.pickedUpBy && (
            <>
              <dt>Retirado por</dt>
              <dd>{pkg.pickedUpBy}</dd>
            </>
          )}
          {pkg.closedReason && (
            <>
              <dt>Motivo</dt>
              <dd>{pkg.closedReason}</dd>
            </>
          )}
        </dl>
        {signatureUrl && <img class="signature__image" src={signatureUrl} alt="Assinatura de quem retirou" />}
      </div>

      <div class="card">
        <h3>Histórico</h3>
        <ol class="timeline">
          {events.map((e, i) => (
            <li key={i}>
              <strong>{EVENT_LABEL[e.action] ?? e.action}</strong> · {formatDateTime(e.at)} · {e.by}
              {e.detail && <div class="muted">{e.detail}</div>}
            </li>
          ))}
        </ol>
      </div>

      {(canMove || canReturn || canCancel || canFixPickup) && (
        <div class="card">
          {!action ? (
            <div class="stack">
              {canMove && (
                <button type="button" class="btn" onClick={() => startAction('mover')}>
                  Corrigir apartamento
                </button>
              )}
              {canFixPickup && (
                <button type="button" class="btn" onClick={() => startAction('retirada')}>
                  Corrigir quem retirou
                </button>
              )}
              {canReturn && (
                <button type="button" class="btn" onClick={() => startAction('devolvido')}>
                  Devolvida à transportadora
                </button>
              )}
              {canCancel && (
                <button type="button" class="btn btn--danger" onClick={() => startAction('cancelado')}>
                  Cancelar registro (lançado por engano)
                </button>
              )}
            </div>
          ) : (
            <form class="stack" onSubmit={(e) => e.preventDefault()}>
              {action === 'mover' ? (
                <div class="row">
                  <label class="field field--grow">
                    Apartamento
                    <input value={unit} onInput={(e) => setUnit(e.currentTarget.value)} inputMode="numeric" autoComplete="off" maxLength={10} />
                  </label>
                  <label class="field field--small">
                    Bloco
                    <input value={block} onInput={(e) => setBlock(e.currentTarget.value)} autoComplete="off" maxLength={10} />
                  </label>
                </div>
              ) : action === 'retirada' ? (
                <label class="field">
                  Nome de quem retirou
                  <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} maxLength={60} autoComplete="off" />
                </label>
              ) : (
                <label class="field">
                  Motivo
                  <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} maxLength={80} />
                </label>
              )}
              <div class="row">
                <button type="button" class="btn btn--ghost" onClick={() => setAction(null)}>
                  Voltar
                </button>
                <AsyncButton
                  type="submit"
                  class="btn btn--primary field--grow"
                  onClick={commit}
                  disabled={action === 'mover' ? !normalizeUnit(unit) || sameAsCurrent : action === 'retirada' ? !cleanText(reason, LIMITS.operator) : !cleanText(reason, LIMITS.batchReason)}
                >
                  Confirmar
                </AsyncButton>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
