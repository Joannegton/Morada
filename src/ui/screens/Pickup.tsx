import { UserError } from '../../errors';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { parseLabel } from '../../domain/label';
import { decidePickupScan } from '../../domain/pickup-scan';
import { daysWaiting, unitKey, unitLabel } from '../../domain/packages';
import { CARRIER_LABEL } from '../../domain/types';
import { feedback, Scanner } from '../components/Scanner';
import { SignaturePad, type SignaturePadApi } from '../components/SignaturePad';
import { SituationSheet } from '../components/SituationSheet';
import { NoticeActions } from '../components/NoticeActions';
import { AsyncButton, formatDateTime, useNotify, useSessionVersion } from '../common';

export interface PickupTarget {
  block: string;
  unit: string;
}

interface Banner {
  n: number;
  kind: 'ok' | 'warn';
  text: string;
  /** Apto da etiqueta, quando é de outro apto (para o botão "Abrir"). */
  other?: PickupTarget;
}

interface Done extends PickupTarget {
  count: number;
  when: Date;
}

export function Pickup({ session, initial }: { session: Session; initial: PickupTarget | null }) {
  useSessionVersion(session);
  const notify = useNotify();
  const [target, setTarget] = useState<PickupTarget | null>(initial);
  const [block, setBlock] = useState(initial?.block ?? session.settings.lastBlock);
  const [unit, setUnit] = useState(initial?.unit ?? '');
  const [scanning, setScanning] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [name, setName] = useState('');
  const [hasInk, setHasInk] = useState(false);
  // Conferência só em memória: some ao trocar de apto, entregar ou sair da tela.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  // Resultado da última leitura (faixa sobre a câmera + aviso fora dela); `n` novo faz o leitor de tela anunciar de novo.
  const [banner, setBanner] = useState<Banner | null>(null);
  const bannerSeq = useRef(0);
  const [done, setDone] = useState<Done | null>(null);
  const [situation, setSituation] = useState(false);
  const unitInput = useRef<HTMLInputElement>(null);
  const doneTitle = useRef<HTMLHeadingElement>(null);
  const padRef = useRef<SignaturePadApi | null>(null);

  const pending = useMemo(() => {
    if (!target) return [];
    const key = unitKey(target.block, target.unit);
    return session.list().filter((p) => p.status === 'aguardando' && unitKey(p.block, p.unit) === key);
  }, [target, session.list()]);

  // Ao trocar de apartamento, todas as encomendas dele vêm marcadas.
  useEffect(() => {
    setSelected(new Set(pending.map((p) => p.id)));
    setChecked(new Set());
  }, [target]);

  // A faixa some sozinha depois de 5 s.
  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 5000);
    return () => clearTimeout(t);
  }, [banner]);

  const show = (kind: Banner['kind'], text: string, other?: PickupTarget) =>
    setBanner({ n: ++bannerSeq.current, kind, text, other });

  const choose = (t: PickupTarget) => {
    setDone(null);
    setTarget(t);
    setBlock(t.block);
    setUnit(t.unit);
    setName('');
    setBanner(null);
    padRef.current?.clear();
  };

  const onScan = (text: string) => {
    const label = parseLabel(text);
    const found = label ? session.findPendingByCode(label.code) : undefined;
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
    const png = await padRef.current?.toPng();
    if (!png) throw new UserError('Assinatura indisponível.');
    const count = selected.size;
    await session.deliver([...selected], name, png);
    if (target) setDone({ block: target.block, unit: target.unit, count, when: new Date() });
    setTarget(null);
    setUnit('');
    setName('');
    setBanner(null);
  };

  useEffect(() => {
    if (done) doneTitle.current?.focus();
  }, [done]);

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
          if (unit.trim()) choose({ block, unit });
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

      <button type="button" class={target ? 'btn' : 'btn btn--ghost'} onClick={() => {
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
          <NoticeActions
            // A key inclui o instante: duas retiradas seguidas do mesmo apto remontam o componente (texto e links novos).
            key={`${done.block}|${done.unit}|${done.when.getTime()}`}
            session={session}
            block={done.block}
            unit={done.unit}
            count={done.count}
            opts={{ kind: 'pickup', when: done.when }}
          />
          <button type="button" class="btn btn--block btn--ghost" onClick={() => {
              setDone(null);
              unitInput.current?.focus();
            }}>
            Pronto
          </button>
        </section>
      )}

      {target && (
        <div class="card">
          <h2>{unitLabel(target)}</h2>
          <button
            type="button"
            class="btn btn--ghost"
            aria-label={`Situação do ${unitLabel(target)}`}
            aria-haspopup="dialog"
            onClick={() => setSituation(true)}
          >
            Situação do apto
          </button>
          {situation && (
            <SituationSheet session={session} block={target.block} unit={target.unit} onClose={() => setSituation(false)} />
          )}
          {checked.size > 0 && (
            <p class="muted" role="status">
              Conferidos {checked.size} de {pending.length}
              {checked.size === pending.length && ' · tudo conferido'}
            </p>
          )}
          {pending.length === 0 ? (
            <p class="muted">Nenhuma encomenda aguardando para este apartamento.</p>
          ) : (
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
                          {daysWaiting(p, new Date()) >= 7 && <span class="tag tag--warn">parada há dias</span>}
                        </small>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>

              <label class="field">
                Nome de quem está retirando
                <input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={80} autoComplete="off" />
              </label>
              <p class="muted">Assine abaixo com o dedo:</p>
              <SignaturePad apiRef={padRef} onInkChange={setHasInk} />
              <AsyncButton
                class="btn btn--primary btn--block"
                onClick={confirm}
                disabled={selected.size === 0 || !name.trim() || !hasInk}
              >
                Confirmar retirada (
                {checked.size > 0 && checked.size < pending.length
                  ? `${checked.size} de ${pending.length} conferidos`
                  : selected.size}
                )
              </AsyncButton>
            </>
          )}
        </div>
      )}
    </section>
  );
}
