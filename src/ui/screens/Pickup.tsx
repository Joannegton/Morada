import { UserError } from '../../errors';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { parseLabel } from '../../domain/label';
import { daysWaiting, unitKey, unitLabel } from '../../domain/packages';
import { CARRIER_LABEL } from '../../domain/types';
import { feedback, Scanner } from '../components/Scanner';
import { SignaturePad, type SignaturePadApi } from '../components/SignaturePad';
import { AsyncButton, formatDateTime, useNotify, useSessionVersion } from '../common';

export interface PickupTarget {
  block: string;
  unit: string;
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
  const padRef = useRef<SignaturePadApi | null>(null);

  const pending = useMemo(() => {
    if (!target) return [];
    const key = unitKey(target.block, target.unit);
    return session.list().filter((p) => p.status === 'aguardando' && unitKey(p.block, p.unit) === key);
  }, [target, session.list()]);

  // Ao trocar de apartamento, todas as encomendas dele vêm marcadas.
  useEffect(() => {
    setSelected(new Set(pending.map((p) => p.id)));
  }, [target]);

  const choose = (t: PickupTarget) => {
    setTarget(t);
    setBlock(t.block);
    setUnit(t.unit);
    setName('');
    padRef.current?.clear();
  };

  const onScan = (text: string) => {
    const label = parseLabel(text);
    const found = label && session.findPendingByCode(label.code);
    if (!found) {
      feedback('warn');
      notify('Essa encomenda não está aguardando retirada.', 'warn');
      return;
    }
    feedback('ok');
    setScanning(false);
    choose({ block: found.block, unit: found.unit });
  };

  const confirm = async () => {
    const png = await padRef.current?.toPng();
    if (!png) throw new UserError('Assinatura indisponível.');
    const count = selected.size;
    await session.deliver([...selected], name, png);
    notify(`✓ ${count} ${count === 1 ? 'encomenda entregue' : 'encomendas entregues'}`);
    setTarget(null);
    setUnit('');
    setName('');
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
          if (unit.trim()) choose({ block, unit });
        }}
      >
        <label class="field field--grow">
          Apartamento
          <input value={unit} onInput={(e) => setUnit(e.currentTarget.value)} inputMode="numeric" maxLength={10} />
        </label>
        <label class="field field--small">
          Bloco
          <input value={block} onInput={(e) => setBlock(e.currentTarget.value)} maxLength={10} />
        </label>
        <button class="btn btn--primary">Buscar</button>
      </form>

      <button type="button" class="btn btn--ghost" onClick={() => setScanning(!scanning)}>
        {scanning ? 'Fechar câmera' : 'Ou ler a etiqueta do pacote'}
      </button>
      {scanning && <Scanner onScan={onScan} />}

      {target && (
        <div class="card">
          <h2>{unitLabel(target)}</h2>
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
                Confirmar retirada ({selected.size})
              </AsyncButton>
            </>
          )}
        </div>
      )}
    </section>
  );
}
