import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { hasConflictingClosures } from '../../domain/merge';
import { filterHistory, listBlocks } from '../../domain/history-filter';
import { normalizeUnit, sameUnit, unitLabel } from '../../domain/packages';
import { isOutsideList } from '../../domain/unit-list';
import { CARRIER_LABEL, STATUS_LABEL, type PackageRecord, type PackageStatus } from '../../domain/types';
import { AsyncButton, formatDateTime, useNotify, useSessionVersion } from '../common';

const PAGE = 100;

/** Move o foco depois do render, sem roubar de outro campo que o porteiro já tocou. */
function focusLater(target: () => HTMLElement | null, ms: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    if (now !== before && now !== null && now !== document.body) return;
    target()?.focus();
  }, ms);
}

export function History({ session }: { session: Session }) {
  const version = useSessionVersion(session);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<PackageStatus | ''>('');
  const [block, setBlock] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  // Evita refazer a lista e o filtro em renders que não mudam dados nem critérios.
  const all = useMemo(() => session.list(), [session, version]);
  const blocks = useMemo(() => listBlocks(all), [all]);
  const results = useMemo(() => filterHistory(all, { query, status, block }), [all, query, status, block]);

  const opened = openId ? session.get(openId) : undefined;
  if (opened) return <Detail session={session} pkg={opened} onClose={() => setOpenId(null)} />;

  return (
    <section class="screen">
      <div class="card row">
        <input
          class="field--grow"
          type="search"
          value={query}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder="Código, apto, nome ou quem retirou"
          autoComplete="off"
          aria-label="Buscar no histórico"
        />
        {blocks.length > 0 && (
          <select aria-label="Bloco" value={block} onChange={(e) => setBlock(e.currentTarget.value)}>
            <option value="">Todos os blocos</option>
            {blocks.map((b) => (
              <option key={b} value={b}>
                Bloco {b}
              </option>
            ))}
          </select>
        )}
        <select aria-label="Situação" value={status} onChange={(e) => setStatus(e.currentTarget.value as PackageStatus | '')}>
          <option value="">Todas</option>
          {Object.entries(STATUS_LABEL).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      <ul class="list">
        {results.slice(0, PAGE).map((p) => (
          <li key={p.id}>
            <button type="button" class="list__button" onClick={() => setOpenId(p.id)}>
              <span>
                <strong>{unitLabel(p)}</strong> · {p.code}
                <br />
                <small class="muted">{formatDateTime(p.receivedAt)}</small>
              </span>
              <span class={`tag tag--${p.status}`}>{STATUS_LABEL[p.status]}</span>
            </button>
          </li>
        ))}
      </ul>
      {results.length > PAGE && <p class="muted center">Mostrando {PAGE} de {results.length}. Refine a busca.</p>}
      {results.length === 0 && (
        <p class="muted center" role="status">
          Nada encontrado.
        </p>
      )}
    </section>
  );
}

function Detail({ session, pkg, onClose }: { session: Session; pkg: PackageRecord; onClose: () => void }) {
  const notify = useNotify();
  const [signatureUrl, setSignatureUrl] = useState<string | null>(null);
  const [action, setAction] = useState<'mover' | 'devolvido' | 'cancelado' | null>(null);
  const [unit, setUnit] = useState(pkg.unit);
  const [block, setBlock] = useState(pkg.block);
  const [reason, setReason] = useState('');
  const [askOutside, setAskOutside] = useState(false);
  const fixButton = useRef<HTMLButtonElement>(null);
  const unitInput = useRef<HTMLInputElement>(null);

  // A assinatura só é decifrada quando alguém abre o detalhe, e a URL é liberada ao sair.
  useEffect(() => {
    if (!pkg.signatureId) return;
    let url: string | null = null;
    let cancelled = false;
    session
      .loadSignature(pkg.signatureId)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSignatureUrl(url);
      })
      .catch(() => notify('Não foi possível abrir a assinatura.', 'error'));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [pkg.signatureId]);

  const list = session.settings.unitList;
  const sameAsCurrent = sameUnit({ block, unit }, pkg);
  const outside = action === 'mover' && isOutsideList(list, block, unit);

  const commit = async () => {
    if (action === 'mover') await session.moveToUnit(pkg.id, block, unit);
    else if (action) await session.close(pkg.id, action, reason);
    notify('Alteração registrada.');
    setAskOutside(false);
    setAction(null);
  };

  const fixUnit = () => {
    setAskOutside(false);
    focusLater(() => unitInput.current, 50);
  };

  /** Com lista preenchida, apto fora dela pede confirmação antes de gravar. */
  const apply = async () => {
    if (outside && !askOutside) {
      setAskOutside(true);
      focusLater(() => fixButton.current, 0);
      return;
    }
    await commit();
  };

  return (
    <section class="screen">
      <button type="button" class="btn btn--ghost" onClick={onClose}>
        ← Voltar
      </button>
      <div class="card">
        <h2>{unitLabel(pkg)}</h2>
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
        {hasConflictingClosures(pkg) && (
          <p class="warning" data-testid="baixas-conflitantes">
            Duas baixas em aparelhos diferentes. Confira o histórico.
          </p>
        )}
        {signatureUrl && <img class="signature__image" src={signatureUrl} alt="Assinatura de quem retirou" />}
      </div>

      <div class="card">
        <h3>Histórico</h3>
        <ol class="timeline">
          {pkg.events.map((e, i) => (
            <li key={i}>
              <strong>{e.action.replace('_', ' ')}</strong> · {formatDateTime(e.at)} · {e.by}
              {e.detail && <div class="muted">{e.detail}</div>}
            </li>
          ))}
        </ol>
      </div>

      {pkg.status === 'aguardando' && (
        <div class="card">
          {!action ? (
            <div class="stack">
              <button type="button" class="btn" onClick={() => setAction('mover')}>
                Corrigir apartamento
              </button>
              <button type="button" class="btn" onClick={() => setAction('devolvido')}>
                Devolvida à transportadora
              </button>
              <button type="button" class="btn btn--danger" onClick={() => setAction('cancelado')}>
                Cancelar registro (lançado por engano)
              </button>
            </div>
          ) : (
            <form class="stack" onSubmit={(e) => e.preventDefault()}>
              {action === 'mover' ? (
                <div class="row">
                  <label class="field field--grow">
                    Apartamento
                    <input
                      ref={unitInput}
                      value={unit}
                      onInput={(e) => {
                        setUnit(e.currentTarget.value);
                        setAskOutside(false);
                      }}
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={10}
                    />
                  </label>
                  <label class="field field--small">
                    Bloco
                    <input
                      value={block}
                      onInput={(e) => {
                        setBlock(e.currentTarget.value);
                        setAskOutside(false);
                      }}
                      autoComplete="off"
                      maxLength={10}
                    />
                  </label>
                </div>
              ) : (
                <label class="field">
                  Motivo
                  <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} maxLength={200} />
                </label>
              )}
              {askOutside && outside ? (
                <div class="stack" role="alert" data-testid="apto-fora">
                  <p>
                    <strong>Apto fora da lista. Confirmar mesmo assim?</strong>
                  </p>
                  <div class="row">
                    <button ref={fixButton} type="button" class="btn btn--ghost" onClick={fixUnit}>
                      Corrigir
                    </button>
                    <AsyncButton type="button" class="btn btn--primary field--grow" onClick={commit}>
                      Confirmar
                    </AsyncButton>
                  </div>
                </div>
              ) : (
                <div class="row">
                  <button type="button" class="btn btn--ghost" onClick={() => setAction(null)}>
                    Voltar
                  </button>
                  <AsyncButton
                    type="submit"
                    class="btn btn--primary field--grow"
                    onClick={apply}
                    disabled={action === 'mover' ? !normalizeUnit(unit) || sameAsCurrent : !reason.trim()}
                  >
                    Confirmar
                  </AsyncButton>
                </div>
              )}
            </form>
          )}
        </div>
      )}
    </section>
  );
}
