import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { can, type Role } from '../../../shared/domain/permissions.ts';
import { ApiError } from '../../api/client';
import { listUnits, type UnitItem } from '../../api/condo';
import { receive, summary, undo as undoReceive, type PackageView } from '../../api/packages';
import { createOpTracker, opKey } from '../../domain/client-op';
import { normalizeManualCode, parseLabel, type ParsedLabel } from '../../domain/label';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit, unitLabel } from '../../domain/packages';
import { canUndoReceipt, isRecentReceipt, UNDO_WINDOW_MS } from '../../domain/same-unit';
import { CARRIER_LABEL, type Carrier } from '../../domain/types';
import { Avisar } from '../components/Avisar';
import { feedback, Scanner } from '../components/Scanner';
import { AsyncButton, focusLater, useNotify } from '../kit';

interface Saved {
  id: string;
  block: string;
  unit: string;
  at: number;
}

/**
 * Receber: lê a etiqueta (câmera) ou recebe o código digitado, pede apto, bloco e transportadora e grava no servidor.
 * Só online: sem rede nada é gravado e o formulário fica como está para tentar de novo. O `clientOpId` nasce com a operação
 * e é reenviado igual no retry, então um envio que chegou mas cuja resposta se perdeu não duplica.
 */
export function Receber({ role }: { role: Role }) {
  const notify = useNotify();
  const tracker = useMemo(() => createOpTracker(), []);
  const [draft, setDraft] = useState<ParsedLabel | null>(null);
  const [unit, setUnit] = useState('');
  const [block, setBlock] = useState('');
  const [recipient, setRecipient] = useState('');
  const [manual, setManual] = useState('');
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState<Saved | null>(null);
  const [undoable, setUndoable] = useState(false);
  const [sameUnit, setSameUnit] = useState<{ block: string; unit: string } | null>(null);
  // Lista de aptos do condomínio (vazia = sem exigência) e recebidas hoje: lidas do servidor, só em memória.
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [today, setToday] = useState<number | null>(null);
  const unitInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // Último apto salvo e horário: só em memória.
  const lastReceipt = useRef<Saved | null>(null);

  useEffect(() => {
    let alive = true;
    listUnits().then((u) => alive && setUnits(u), () => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const loadToday = () => {
    const d = new Date();
    summary(new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString()).then((r) => setToday(r.received), () => undefined);
  };
  useEffect(loadToday, []);

  // O "Desfazer" só existe por 10 s (o servidor dá 15 s); o timer some junto com o painel.
  const savedId = justSaved?.id;
  useEffect(() => {
    if (!justSaved || !canUndoReceipt(justSaved.at, Date.now())) {
      setUndoable(false);
      return;
    }
    setUndoable(true);
    const t = setTimeout(() => setUndoable(false), Math.max(0, UNDO_WINDOW_MS - (Date.now() - justSaved.at)));
    return () => clearTimeout(t);
  }, [savedId]);

  const open = (label: ParsedLabel) => {
    feedback('ok');
    tracker.done();
    setJustSaved(null);
    setDraft(label);
    setUnit('');
    setRecipient('');
    const last = lastReceipt.current;
    setSameUnit(last && isRecentReceipt(last.at, Date.now()) ? { block: last.block, unit: last.unit } : null);
    focusLater(() => unitInput.current, 50);
  };

  const useSameUnit = () => {
    if (!sameUnit) return;
    setBlock(sameUnit.block);
    setUnit(sameUnit.unit);
    focusLater(() => form.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null, 50);
  };

  const onScan = (text: string) => {
    const label = parseLabel(text);
    if (!label) {
      feedback('warn');
      notify('Código não reconhecido. Tente o QR code da etiqueta.', 'warn');
      return;
    }
    open(label);
  };

  const save = async () => {
    if (!draft) return;
    const clean = { block: normalizeBlock(block), unit: normalizeUnit(unit), recipientName: cleanText(recipient, LIMITS.name) };
    if (!clean.unit) return;
    const key = opKey(draft.code, draft.carrier, clean.block, clean.unit, clean.recipientName);
    const clientOpId = tracker.idFor(key);
    let saved: PackageView;
    setSaving(true);
    try {
      saved = await receive({ clientOpId, code: draft.code, carrier: draft.carrier, ...clean });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'duplicado_pendente') {
        tracker.done();
        notify('Essa encomenda já está na portaria.', 'warn');
        setDraft(null);
        return;
      }
      throw e; // o AsyncButton avisa; o formulário e o clientOpId ficam para o retry
    } finally {
      setSaving(false);
    }
    tracker.done();
    notify(`✓ ${unitLabel(saved)}`);
    const at = Date.now();
    const done = { id: saved.id, block: saved.block, unit: saved.unit, at };
    setJustSaved(done);
    lastReceipt.current = done;
    setBlock(saved.block);
    setDraft(null);
    loadToday();
  };

  const undo = async () => {
    if (!justSaved) return;
    const id = justSaved.id; // o pacote mostrado no painel, nunca "o último" calculado depois
    try {
      await undoReceive(id);
    } catch (e) {
      setUndoable(false); // já baixada ou passou o prazo: não oferece de novo
      throw e;
    }
    if (lastReceipt.current?.id === id) {
      lastReceipt.current = null;
      setSameUnit(null);
    }
    setJustSaved((cur) => (cur?.id === id ? null : cur));
    notify('Registro desfeito.');
    loadToday();
  };

  const blockKey = normalizeBlock(block);
  const unitKey = normalizeUnit(unit);
  const outside = units.length > 0 && !!unitKey && !units.some((u) => u.block === blockKey && u.unit === unitKey);
  const suggestions = units.filter((u) => u.block === blockKey).slice(0, 300);

  return (
    <section class="screen">
      <Scanner onScan={onScan} paused={draft !== null} />

      {draft ? (
        <form ref={form} class="card sheet" onSubmit={(e) => e.preventDefault()}>
          <p class="sheet__code">
            <span class="tag">{CARRIER_LABEL[draft.carrier]}</span> {draft.code}
          </p>
          {sameUnit && (
            <button type="button" class="btn btn--block same-unit" onClick={useSameUnit}>
              Mesmo apto ({unitLabel(sameUnit)})
            </button>
          )}
          <div class="row">
            <label class="field field--grow">
              Apartamento
              <input ref={unitInput} disabled={saving} value={unit} onInput={(e) => setUnit(e.currentTarget.value)} inputMode="numeric" autoComplete="off" maxLength={10} required list={units.length > 0 ? 'aptos-lista' : undefined} />
              {units.length > 0 && (
                <datalist id="aptos-lista">
                  {suggestions.map((u) => (
                    <option key={`${u.block}|${u.unit}`} value={u.unit} />
                  ))}
                </datalist>
              )}
            </label>
            <label class="field field--small">
              Bloco
              <input disabled={saving} value={block} onInput={(e) => setBlock(e.currentTarget.value)} autoComplete="off" maxLength={10} />
            </label>
          </div>
          {outside && (
            <p class="warning" role="alert">
              Esse apartamento não está na lista do condomínio. Confira o apto e o bloco.
            </p>
          )}
          <label class="field">
            Nome na etiqueta (opcional)
            <input disabled={saving} value={recipient} onInput={(e) => setRecipient(e.currentTarget.value)} autoComplete="off" maxLength={80} />
          </label>
          <label class="field">
            Transportadora
            <select disabled={saving} value={draft.carrier} onChange={(e) => setDraft({ ...draft, carrier: e.currentTarget.value as Carrier })}>
              {Object.entries(CARRIER_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <div class="row">
            <button
              type="button"
              class="btn btn--ghost"
              onClick={() => {
                tracker.done();
                setDraft(null);
              }}
            >
              Descartar
            </button>
            <AsyncButton type="submit" class="btn btn--primary field--grow" onClick={save} disabled={!normalizeUnit(unit) || outside}>
              Salvar
            </AsyncButton>
          </div>
        </form>
      ) : (
        <>
          {justSaved && (
            <section class="card notice">
              <div class="notice__top">
                <strong role="status">✓ Registrado: {unitLabel(justSaved)}</strong>
                {undoable && can(role, 'desfazer') && (
                  <AsyncButton class="btn notice__undo" onClick={undo}>
                    Desfazer
                  </AsyncButton>
                )}
              </div>
              {can(role, 'avisar') && <Avisar block={justSaved.block} unit={justSaved.unit} kind="arrival" />}
              <button type="button" class="btn btn--block btn--ghost" onClick={() => setJustSaved(null)}>
                Pronto
              </button>
            </section>
          )}
          {today !== null && (
            <p class="muted center" data-testid="recebidas-hoje">
              Recebidas hoje: <strong>{today}</strong>
            </p>
          )}
          <details class="card">
            <summary>Etiqueta não lê? Digite o código</summary>
            <form
              class="row"
              onSubmit={(e) => {
                e.preventDefault();
                const label = normalizeManualCode(manual);
                if (!label) return notify('Código inválido (use só letras e números).', 'warn');
                setManual('');
                open(label);
              }}
            >
              <input class="field--grow" value={manual} onInput={(e) => setManual(e.currentTarget.value)} placeholder="Código da etiqueta" autoComplete="off" maxLength={64} />
              <button class="btn">Usar</button>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
