import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { can, type Role } from '../../../shared/domain/permissions.ts';
import { ApiError, errorText } from '../../api/client';
import { deliver, pending as fetchPending, type PackageView } from '../../api/packages';
import { createOpTracker, opKey } from '../../domain/client-op';
import { parseLabel } from '../../domain/label';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit, unitLabel } from '../../domain/packages';
import { pendingOfUnit, waitingDays, STALLED_DAYS } from '../../domain/pending-client';
import { decidePickupScan } from '../../domain/pickup-scan';
import { CARRIER_LABEL } from '../../domain/types';
import { Avisar } from '../components/Avisar';
import { feedback, Scanner } from '../components/Scanner';
import { SituacaoApto } from '../components/SituacaoApto';
import { SignaturePad, type SignaturePadApi } from '../components/SignaturePad';
import { AsyncButton, formatDateTime, useNotify } from '../kit';

export interface PickupTarget {
  block: string;
  unit: string;
}

interface Banner {
  n: number;
  kind: 'ok' | 'warn';
  text: string;
  other?: PickupTarget;
}

interface Done extends PickupTarget {
  count: number;
}

/**
 * Retirar: abre o apto, marca as encomendas, pede o nome de quem retira e a assinatura e grava no servidor (PNG até
 * 600x220 e 128 KiB). Só online. O `clientOpId` é o mesmo no retry do mesmo conteúdo; se o servidor disser que o envio
 * já foi feito com outros dados (409) ou que a encomenda já foi baixada, a operação é descartada e a lista é relida.
 */
export function Retirar({ role, initial }: { role: Role; initial: PickupTarget | null }) {
  const notify = useNotify();
  const tracker = useMemo(() => createOpTracker(), []);
  const [items, setItems] = useState<PackageView[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [target, setTarget] = useState<PickupTarget | null>(initial);
  const [block, setBlock] = useState(initial?.block ?? '');
  const [unit, setUnit] = useState(initial?.unit ?? '');
  const [scanning, setScanning] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [name, setName] = useState('');
  const [hasInk, setHasInk] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<Banner | null>(null);
  const bannerSeq = useRef(0);
  const [done, setDone] = useState<Done | null>(null);
  const unitInput = useRef<HTMLInputElement>(null);
  const doneTitle = useRef<HTMLHeadingElement>(null);
  const padRef = useRef<SignaturePadApi | null>(null);
  // Versão da tinta: muda a cada traço ou limpeza. Assinatura nova = PNG novo = operação nova.
  const ink = useRef(0);

  const load = useCallback(async () => {
    try {
      const r = await fetchPending(null);
      if (r.items) setItems(r.items);
      setLoadError('');
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
    // Como a Portaria: ao voltar para a tela, relê a lista (outra pessoa pode ter baixado).
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  const pending = useMemo(() => (target && items ? pendingOfUnit(items, target.block, target.unit) : []), [target, items]);
  const pendingKey = pending.map((p) => p.id).join(',');

  // Ao trocar de apartamento (ou a lista mudar), as encomendas dele vêm marcadas; marcas que sumiram da lista saem.
  useEffect(() => {
    setSelected(new Set(pending.map((p) => p.id)));
    setChecked((cur) => new Set([...cur].filter((id) => pending.some((p) => p.id === id))));
  }, [target?.block, target?.unit, pendingKey]);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 5000);
    return () => clearTimeout(t);
  }, [banner]);

  useEffect(() => {
    if (done) doneTitle.current?.focus();
  }, [done]);

  const show = (kind: Banner['kind'], text: string, other?: PickupTarget) => setBanner({ n: ++bannerSeq.current, kind, text, other });

  const choose = (t: PickupTarget) => {
    tracker.done();
    setDone(null);
    const clean = { block: normalizeBlock(t.block), unit: normalizeUnit(t.unit) };
    t = clean;
    setTarget(t);
    setBlock(t.block);
    setUnit(t.unit);
    setName('');
    setChecked(new Set());
    setBanner(null);
    padRef.current?.clear();
    void load();
  };

  const onScan = (text: string) => {
    const label = parseLabel(text);
    const found = label ? items?.find((p) => p.code === label.code) : undefined;
    const action = decidePickupScan({ target, name, hasSignature: hasInk, checkedCount: checked.size }, found);
    switch (action.kind) {
      case 'not-pending':
        feedback('warn');
        setBanner(null);
        notify('Essa encomenda não está aguardando retirada.', 'warn');
        return;
      case 'confirm': {
        if (checked.has(action.id)) {
          feedback('warn');
          notify('Já conferido', 'warn');
          return;
        }
        feedback('ok');
        setChecked(new Set(checked).add(action.id));
        const code = pending.find((p) => p.id === action.id)?.code ?? '';
        show('ok', `${code} conferido · ${checked.size + 1} de ${pending.length}`);
        return;
      }
      case 'other-unit': {
        feedback('warn');
        const other = { block: action.block, unit: action.unit };
        show('warn', `Esta etiqueta é do ${unitLabel(other)}, não deste apto. Separe o pacote.`, other);
        return;
      }
      case 'open':
        feedback('ok');
        choose({ block: action.block, unit: action.unit });
        notify(`Abri ${unitLabel(action)}`);
        return;
    }
  };

  const confirm = async () => {
    const ids = [...selected].sort();
    const pickedUpBy = cleanText(name, LIMITS.operator);
    const key = opKey(ids, pickedUpBy, String(ink.current));
    // Os MESMOS bytes do PNG e o mesmo clientOpId no retry; tinta nova muda a chave e gera PNG e id novos.
    const png = await tracker.payloadFor(key, async () => {
      const bytes = await padRef.current?.toPng();
      if (!bytes) throw new ApiError(0, 'assinatura_indisponivel', 'Assinatura indisponível.');
      return bytes;
    });
    const clientOpId = tracker.idFor(key);
    try {
      await deliver({ clientOpId, ids, pickedUpBy, png });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Já baixada por outra pessoa, ou o mesmo envio com outros dados: descarta a operação e relê a lista.
        tracker.done();
        void load();
        if (e.code === 'operacao_divergente') throw new ApiError(409, e.code, 'Essa retirada mudou desde o primeiro envio. Confira a lista e tente de novo.');
      }
      throw e;
    }
    tracker.done();
    if (target) setDone({ block: target.block, unit: target.unit, count: ids.length });
    setTarget(null);
    setUnit('');
    setName('');
    setHasInk(false);
    padRef.current?.clear();
    setChecked(new Set());
    setBanner(null);
    void load();
  };

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  return (
    <section class="screen">
      <form
        class="card row"
        onSubmit={(e) => {
          e.preventDefault();
          if (normalizeUnit(unit)) choose({ block, unit });
        }}
      >
        <label class="field field--grow">
          Apartamento
          <input ref={unitInput} value={unit} onInput={(e) => setUnit(e.currentTarget.value)} inputMode="numeric" maxLength={10} />
        </label>
        <label class="field field--small">
          Bloco
          <input value={block} onInput={(e) => setBlock(e.currentTarget.value)} maxLength={10} />
        </label>
        <button class="btn btn--primary">Buscar</button>
      </form>
      {loadError && (
        <p class="error" role="alert">
          {loadError}
        </p>
      )}

      <button
        type="button"
        class={target ? 'btn' : 'btn btn--ghost'}
        onClick={() => {
          setScanning(!scanning);
          setBanner(null);
        }}
      >
        {scanning ? 'Fechar câmera' : target ? 'Conferir com a câmera' : 'Ou ler a etiqueta do pacote'}
      </button>
      {scanning && (
        <Scanner
          onScan={onScan}
          flash={banner && { kind: banner.kind, n: banner.n }}
          overlay={
            banner && (
              <p class={`scanner__banner scanner__banner--${banner.kind}`} aria-hidden="true">
                {banner.kind === 'ok' ? '✓ ' : ''}
                {banner.text}
              </p>
            )
          }
        />
      )}
      {scanning && banner?.other && (
        <div key={banner.n} class="warning row" role="alert">
          <span class="field--grow">{banner.text}</span>
          <button type="button" class="btn btn--small" onClick={() => banner.other && choose(banner.other)}>
            Abrir {unitLabel(banner.other)}
          </button>
        </div>
      )}

      {done && !target && (
        <section class="card notice" aria-labelledby="pickup-done-title">
          <h2 id="pickup-done-title" ref={doneTitle} tabIndex={-1}>
            Retirada registrada: {unitLabel(done)}, {done.count} {done.count === 1 ? 'encomenda' : 'encomendas'}
          </h2>
          {can(role, 'avisar') && <Avisar block={done.block} unit={done.unit} kind="pickup" />}
          <button
            type="button"
            class="btn btn--block btn--ghost"
            onClick={() => {
              setDone(null);
              unitInput.current?.focus();
            }}
          >
            Pronto
          </button>
        </section>
      )}

      {target && (
        <div class="card">
          <h2>{unitLabel(target)}</h2>
          <SituacaoApto block={target.block} unit={target.unit} />
          {checked.size > 0 && (
            <p class="muted" role="status">
              Conferidos {checked.size} de {pending.length}
              {checked.size === pending.length && ' · tudo conferido'}
            </p>
          )}
          {items === null && !loadError && <p class="muted">Carregando…</p>}
          {items !== null && pending.length === 0 && <p class="muted">Nenhuma encomenda aguardando para este apartamento.</p>}
          {pending.length > 0 && (
            <>
              <ul class="list">
                {pending.map((p) => (
                  <li key={p.id}>
                    <label class="check">
                      <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                      <span>
                        <strong>{p.code}</strong> <span class="tag">{CARRIER_LABEL[p.carrier]}</span>
                        {checked.has(p.id) && <span class="tag tag--ok">✓ Conferido</span>}
                        <br />
                        <small class="muted">
                          {p.recipientName && `${p.recipientName} · `}chegou {formatDateTime(p.receivedAt)}
                          {waitingDays(p.receivedAt, Date.now()) >= STALLED_DAYS && <span class="tag tag--warn">parada há dias</span>}
                        </small>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>

              <label class="field">
                Nome de quem está retirando
                <input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={60} autoComplete="off" />
              </label>
              <p class="muted">Assine abaixo com o dedo:</p>
              <SignaturePad apiRef={padRef} onInkChange={setHasInk} onChange={() => (ink.current += 1)} />
              <AsyncButton class="btn btn--primary btn--block" onClick={confirm} disabled={selected.size === 0 || !cleanText(name, LIMITS.operator) || !hasInk}>
                Confirmar retirada ({checked.size > 0 && checked.size < pending.length ? `${checked.size} de ${pending.length} conferidos` : selected.size})
              </AsyncButton>
            </>
          )}
        </div>
      )}
    </section>
  );
}
