import { useEffect, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { listContacts, listUnits, replaceUnits, type Contact, type UnitItem } from '../../api/condo';
import { unitKey } from '../../domain/packages';
import { MAX_UNIT_LIST_TEXT, parseUnitList, type ParsedUnitList } from '../../domain/unit-list';
import { AsyncButton, useNotify } from '../kit';

const toLine = (u: { block: string; unit: string }): string => (u.block ? `${u.block}-${u.unit}` : u.unit);

/**
 * Lista de aptos (administração). Com lista, o Receber só aceita apto dela (o servidor recusa o resto, 422). Salvar troca a lista
 * inteira pelo texto; lista vazia desliga a exigência. Só números e bloco: nenhum dado de morador.
 */
export function Aptos() {
  const notify = useNotify();
  const [count, setCount] = useState<number | null>(null);
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [text, setText] = useState('');
  const [result, setResult] = useState<ParsedUnitList | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    Promise.all([listUnits(), listContacts()]).then(
      ([list, phones]) => {
        if (!alive) return;
        setUnits(list);
        setContacts(phones);
        setCount(list.length);
        setText(list.map(toLine).join('\n'));
      },
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, []);

  /** Telefones de aptos que saem da lista (o servidor apaga junto). Texto ilegível: não avisa, o Salvar mostra o erro. */
  const phonesLeaving = (keep: ReadonlySet<string> | null): number => {
    if (!keep) return 0;
    const leaving = new Set(units.filter((u) => !keep.has(unitKey(u.block, u.unit))).map((u) => unitKey(u.block, u.unit)));
    return contacts.filter((c) => leaving.has(unitKey(c.block, c.unit))).length;
  };
  let typed: Set<string> | null = null;
  try {
    typed = new Set(parseUnitList(text).keys);
  } catch {
    typed = null;
  }
  const leavingOnSave = typed && typed.size > 0 ? phonesLeaving(typed) : 0;
  const leavingOnClear = phonesLeaving(new Set());

  const save = async () => {
    const parsed = parseUnitList(text); // UserError aparece pelo AsyncButton
    setResult(parsed);
    if (parsed.keys.length === 0) {
      notify('Nenhum apartamento válido no texto.', 'warn');
      return;
    }
    const r = await replaceUnits(parsed.keys);
    const [list, phones] = await Promise.all([listUnits(), listContacts()]);
    setUnits(list);
    setContacts(phones);
    setCount(r.count);
    notify(r.contactsRemoved > 0 ? `${r.count} aptos na lista. ${r.contactsRemoved} telefone(s) apagado(s).` : `${r.count} aptos na lista.`);
  };

  const clear = async () => {
    await replaceUnits([]);
    setUnits([]);
    setContacts([]);
    setCount(0);
    setText('');
    setResult(null);
    setConfirmingClear(false);
    notify('Lista apagada. Qualquer apto vale.');
  };

  return (
    <section class="screen" aria-labelledby="aptos-titulo">
      <h2 id="aptos-titulo">Apartamentos</h2>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <div class="card stack">
        <p class="muted">Um por linha: A-101 (bloco e apto) ou 101 (sem bloco). Com lista, só esses aptos recebem encomenda.</p>
        <p>
          <strong data-testid="aptos-total">{count === null ? 'Carregando…' : count > 0 ? `${count} aptos na lista` : 'Sem lista'}</strong>
        </p>
        <textarea rows={8} aria-label="Lista de apartamentos" disabled={count === null} value={text} maxLength={MAX_UNIT_LIST_TEXT} onInput={(e) => setText(e.currentTarget.value)} autoComplete="off" spellcheck={false} />
        {leavingOnSave > 0 && (
          <p class="warning" role="status" data-testid="aptos-telefones-saem">
            Atenção: {leavingOnSave} telefone(s) de aptos que saem da lista serão apagados ao salvar.
          </p>
        )}
        <AsyncButton class="btn btn--primary" onClick={save} disabled={!text.trim() || count === null}>
          Salvar lista
        </AsyncButton>
        {result && result.ignoredCount > 0 && (
          <div role="status" data-testid="aptos-ignorados">
            <p>
              <strong>{result.ignoredCount} linha(s) ignorada(s):</strong>
            </p>
            <ul>
              {result.ignored.map((i) => (
                <li key={i.line}>
                  Linha {i.line}: {i.text}
                </li>
              ))}
            </ul>
          </div>
        )}
        {!!count &&
          (confirmingClear ? (
            <div class="row">
              {leavingOnClear > 0 && <p class="warning" role="status">{leavingOnClear} telefone(s) serão apagados junto.</p>}
              <button type="button" class="btn btn--ghost" onClick={() => setConfirmingClear(false)}>
                Cancelar
              </button>
              <AsyncButton class="btn btn--danger field--grow" onClick={clear}>
                Apagar a lista
              </AsyncButton>
            </div>
          ) : (
            <button type="button" class="btn btn--ghost" onClick={() => setConfirmingClear(true)}>
              Limpar lista
            </button>
          ))}
      </div>
    </section>
  );
}
