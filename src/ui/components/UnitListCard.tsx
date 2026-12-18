import { useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { MAX_UNIT_LIST_TEXT, parseUnitList, type ParsedUnitList } from '../../domain/unit-list';
import { AsyncButton, useNotify } from '../common';

export function UnitListCard({ session }: { session: Session }) {
  const notify = useNotify();
  const [text, setText] = useState('');
  const [result, setResult] = useState<ParsedUnitList | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const count = session.settings.unitList?.length ?? 0;

  const save = async () => {
    const parsed = parseUnitList(text); // UserError aparece pelo AsyncButton
    setResult(parsed);
    if (parsed.keys.length === 0) {
      notify('Nenhum apartamento válido no texto.', 'warn');
      return;
    }
    await session.updateSettings({ unitList: parsed.keys });
    setText('');
    notify(`${parsed.keys.length} aptos na lista.`);
  };

  const clear = async () => {
    await session.updateSettings({ unitList: [] });
    setConfirmingClear(false);
    setResult(null);
    notify('Lista apagada.');
  };

  return (
    <div class="card stack">
      <h3>Apartamentos do condomínio (opcional)</h3>
      <p class="muted">
        Só bloco e apto, um por linha (ex.: A-101 ou 101). Nenhum dado de morador. Ao receber um apto fora da lista, o
        app pede confirmação.
      </p>
      <p>
        <strong>{count > 0 ? `${count} aptos na lista` : 'Sem lista'}</strong>
      </p>
      <textarea
        rows={6}
        aria-label="Lista de apartamentos"
        value={text}
        maxLength={MAX_UNIT_LIST_TEXT}
        onInput={(e) => setText(e.currentTarget.value)}
        autoComplete="off"
        spellcheck={false}
      />
      <AsyncButton class="btn btn--primary" onClick={save} disabled={!text.trim()}>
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
      {count > 0 &&
        (confirmingClear ? (
          <div class="row">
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
  );
}
