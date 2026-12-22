import { useEffect, useRef, useState } from 'preact/hooks';
import { DuplicatePackageError, type Session } from '../../db/session';
import { normalizeManualCode, parseLabel, type ParsedLabel } from '../../domain/label';
import { normalizeBlock, normalizeUnit, unitLabel } from '../../domain/packages';
import { canUndoReceipt, isRecentReceipt, UNDO_WINDOW_MS } from '../../domain/same-unit';
import { isUnitInList } from '../../domain/unit-list';
import { CARRIER_LABEL, type Carrier } from '../../domain/types';
import { feedback, Scanner } from '../components/Scanner';
import { NoticeActions } from '../components/NoticeActions';
import { AsyncButton, useNotify, useSessionVersion } from '../common';

/**
 * Move o foco depois que o formulário renderiza, mas só se o porteiro não tocou em outro
 * campo nesse meio-tempo (senão o texto digitado no Bloco cairia no Apartamento).
 */
function focusLater(target: () => HTMLElement | null, ms: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    if (now !== before && now !== null && now !== document.body) return;
    target()?.focus();
  }, ms);
}

export function Receive({ session }: { session: Session }) {
  useSessionVersion(session);
  const notify = useNotify();
  const [draft, setDraft] = useState<ParsedLabel | null>(null);
  const [unit, setUnit] = useState('');
  const [block, setBlock] = useState(session.settings.lastBlock);
  const [recipient, setRecipient] = useState('');
  const [manual, setManual] = useState('');
  const [justSaved, setJustSaved] = useState<{ id: string; block: string; unit: string; at: number } | null>(null);
  const [undoable, setUndoable] = useState(false);
  const unitInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // Último apto salvo e horário: só em memória, nunca persistido.
  const lastReceipt = useRef<{ id: string; block: string; unit: string; at: number } | null>(null);
  const [askOutside, setAskOutside] = useState(false);
  const fixButton = useRef<HTMLButtonElement>(null);
  const [sameUnit, setSameUnit] = useState<{ block: string; unit: string } | null>(null);

  // Timer só existe enquanto o "Desfazer" está visível; limpo ao trocar de registro ou desmontar.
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

  const today = new Date().toDateString();
  const receivedToday = session.list().filter((p) => new Date(p.receivedAt).toDateString() === today);

  const open = (label: ParsedLabel) => {
    const existing = session.findPendingByCode(label.code);
    if (existing) {
      feedback('warn');
      notify(`Já registrada: ${unitLabel(existing)}`, 'warn');
      return;
    }
    feedback('ok');
    setJustSaved(null);
    setDraft(label);
    setAskOutside(false);
    setUnit('');
    setRecipient('');
    // Janela avaliada na leitura da etiqueta ("recente na hora da leitura"): se o formulário ficar
    // aberto além de 2 min o botão continua; ele só preenche com um toque, então não lança sozinho.
    const last = lastReceipt.current;
    setSameUnit(last && isRecentReceipt(last.at, Date.now()) ? { block: last.block, unit: last.unit } : null);
    focusLater(() => unitInput.current, 50);
  };

  const useSameUnit = () => {
    if (!sameUnit) return;
    setBlock(sameUnit.block);
    setUnit(sameUnit.unit);
    setAskOutside(false);
    focusLater(() => form.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null, 50);
  };

  const undo = async () => {
    if (!justSaved) return;
    const id = justSaved.id; // o pacote mostrado no painel, nunca "o último" calculado depois
    try {
      await session.close(id, 'cancelado', 'Desfeito logo após o registro');
    } catch (e) {
      setUndoable(false); // ex.: outra aba já entregou; não oferece de novo
      throw e; // AsyncButton mostra o erro
    }
    // "Mesmo apto" só some se oferecia justamente o apto desfeito (um novo registro no meio é mantido).
    if (lastReceipt.current?.id === id) {
      lastReceipt.current = null;
      setSameUnit(null);
    }
    setJustSaved((cur) => (cur?.id === id ? null : cur));
    notify('Registro desfeito.');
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

  const list = session.settings.unitList;
  const outside = !!list && list.length > 0 && !isUnitInList(list, block, unit);

  /** Com lista preenchida, apto fora dela pede confirmação antes de gravar. */
  const trySave = async () => {
    if (outside && !askOutside) {
      setAskOutside(true);
      focusLater(() => fixButton.current, 0);
      return;
    }
    await save();
  };

  const fixUnit = () => {
    setAskOutside(false);
    focusLater(() => unitInput.current, 50);
  };

  const save = async () => {
    if (!draft) return;
    setAskOutside(false);
    try {
      const saved = await session.receive({ ...draft, unit, block, recipientName: recipient });
      notify(`✓ ${unitLabel(saved)}`);
      const at = Date.now();
      setJustSaved({ id: saved.id, block: saved.block, unit: saved.unit, at });
      lastReceipt.current = { id: saved.id, block: saved.block, unit: saved.unit, at };
      setDraft(null);
    } catch (e) {
      if (e instanceof DuplicatePackageError) {
        notify(`Já registrada: ${unitLabel(e.existing)}`, 'warn');
        setDraft(null);
        return;
      }
      throw e;
    }
  };

  return (
    <section class="screen">
      <Scanner onScan={onScan} paused={draft !== null} />
      <p class="muted center">
        Recebidas hoje: <strong>{receivedToday.length}</strong>
      </p>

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
                required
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
          <label class="field">
            Nome na etiqueta (opcional)
            <input
              value={recipient}
              onInput={(e) => setRecipient(e.currentTarget.value)}
              autoComplete="off"
              maxLength={80}
            />
          </label>
          <label class="field">
            Transportadora
            <select
              value={draft.carrier}
              onChange={(e) => setDraft({ ...draft, carrier: e.currentTarget.value as Carrier })}
            >
              {Object.entries(CARRIER_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {askOutside && outside ? (
            <div class="stack" role="alert" data-testid="apto-fora">
              <p>
                <strong>{unitLabel({ block: normalizeBlock(block), unit: normalizeUnit(unit) })} não está na lista. Salvar mesmo assim?</strong>
              </p>
              <div class="row">
                <AsyncButton type="button" class="btn btn--ghost" onClick={save}>
                  Salvar mesmo assim
                </AsyncButton>
                <button ref={fixButton} type="button" class="btn btn--primary field--grow" onClick={fixUnit}>
                  Corrigir
                </button>
              </div>
            </div>
          ) : (
            <div class="row">
              <button type="button" class="btn btn--ghost" onClick={() => setDraft(null)}>
                Descartar
              </button>
              <AsyncButton type="submit" class="btn btn--primary field--grow" onClick={trySave} disabled={!unit.trim()}>
                Salvar
              </AsyncButton>
            </div>
          )}
        </form>
      ) : (
        <>
          {justSaved && (
            <section class="card notice">
              <div class="notice__top">
                <strong role="status">✓ Registrado: {unitLabel(justSaved)}</strong>
                {undoable && (
                  <AsyncButton class="btn notice__undo" onClick={undo}>
                    Desfazer
                  </AsyncButton>
                )}
              </div>
              <NoticeActions
                key={`${justSaved.block}|${justSaved.unit}`}
                session={session}
                block={justSaved.block}
                unit={justSaved.unit}
                count={1}
              />
              <button type="button" class="btn btn--block btn--ghost" onClick={() => setJustSaved(null)}>
                Pronto
              </button>
            </section>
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
              <input
                class="field--grow"
                value={manual}
                onInput={(e) => setManual(e.currentTarget.value)}
                placeholder="Código da etiqueta"
                autoComplete="off"
                maxLength={64}
              />
              <button class="btn">Usar</button>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
