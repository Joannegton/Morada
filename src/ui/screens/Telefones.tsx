import { useEffect, useRef, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { deleteContact, listContacts, saveContact, type Contact, type ContactEntry } from '../../api/condo';
import { MAX_LABEL } from '../../domain/contacts';
import { normalizeBlock, normalizeUnit } from '../../domain/packages';
import { formatPhoneBR, normalizePhoneBR } from '../../domain/phone';
import { AsyncButton, useNotify } from '../kit';

const where = (c: { block: string; unit: string }): string => (c.block ? `Bl. ${c.block} · Apto ${c.unit}` : `Apto ${c.unit}`);

interface Row {
  phone: string;
  label: string;
}

/** Cadastro de 1 ou 2 telefones por apartamento. Só a administração vê e edita; o porteiro só recebe o link do aviso. */
function ContactForm({ initial, onCancel, onSaved }: { initial?: Contact; onCancel: () => void; onSaved: () => void }) {
  const notify = useNotify();
  const [block, setBlock] = useState(initial?.block ?? '');
  const [unit, setUnit] = useState(initial?.unit ?? '');
  const [rows, setRows] = useState<Row[]>(initial ? initial.entries.map((e) => ({ phone: formatPhoneBR(e.phone), label: e.label ?? '' })) : [{ phone: '', label: '' }]);
  const [errors, setErrors] = useState<{ unit?: string; phone0?: string; phone1?: string }>({});
  const unitRef = useRef<HTMLInputElement>(null);
  const editing = !!initial;
  useEffect(() => unitRef.current?.focus(), []);
  const setRow = (i: number, patch: Partial<Row>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const save = async () => {
    const next: typeof errors = {};
    const u = normalizeUnit(unit);
    if (!u) next.unit = 'Informe o apartamento.';
    const entries: ContactEntry[] = [];
    rows.forEach((r, i) => {
      const phone = normalizePhoneBR(r.phone);
      if (!phone) {
        next[i === 0 ? 'phone0' : 'phone1'] = 'Telefone inválido. Use DDD + número.';
        return;
      }
      const label = r.label.trim();
      entries.push(label ? { phone, label } : { phone });
    });
    if (!next.phone0 && !next.phone1 && entries.length === 2 && entries[0]?.phone === entries[1]?.phone) next.phone1 = 'Os dois telefones são iguais. Use só um.';
    setErrors(next);
    if (next.unit || next.phone0 || next.phone1) return;
    await saveContact(normalizeBlock(block), u, entries);
    notify('Telefone salvo.');
    onSaved();
  };

  return (
    <form class="card stack" onSubmit={(e) => e.preventDefault()}>
      <div class="row">
        <label class="field field--small">
          Bloco (opcional)
          <input value={block} maxLength={10} autoComplete="off" disabled={editing} onInput={(e) => setBlock(e.currentTarget.value)} />
        </label>
        <label class="field field--grow">
          Apartamento
          <input ref={unitRef} value={unit} maxLength={10} inputMode="numeric" autoComplete="off" disabled={editing} aria-invalid={!!errors.unit} onInput={(e) => setUnit(e.currentTarget.value)} />
        </label>
      </div>
      {errors.unit && (
        <p class="form-error" role="alert">
          {errors.unit}
        </p>
      )}
      {rows.map((r, i) => {
        const err = i === 0 ? errors.phone0 : errors.phone1;
        return (
          <div class="stack" key={i}>
            <label class="field">
              {i === 0 ? 'Telefone' : 'Segundo telefone'}
              <input type="tel" inputMode="tel" autoComplete="off" maxLength={40} value={r.phone} aria-invalid={!!err} onInput={(e) => setRow(i, { phone: e.currentTarget.value })} />
            </label>
            {err && (
              <p class="form-error" role="alert">
                {err}
              </p>
            )}
            <label class="field">
              Rótulo (opcional) · Ex.: Ana (não coloque o número)
              <input value={r.label} maxLength={MAX_LABEL} autoComplete="off" onInput={(e) => setRow(i, { label: e.currentTarget.value })} />
            </label>
          </div>
        );
      })}
      {rows.length < 2 ? (
        <button type="button" class="btn btn--ghost" onClick={() => setRows((r) => [...r, { phone: '', label: '' }])}>
          + Segundo telefone
        </button>
      ) : (
        <button type="button" class="btn btn--ghost" onClick={() => setRows((r) => r.slice(0, 1))}>
          Remover 2º telefone
        </button>
      )}
      <div class="row">
        <button type="button" class="btn btn--ghost" onClick={onCancel}>
          Cancelar
        </button>
        <AsyncButton class="btn btn--primary field--grow" type="submit" onClick={save}>
          Salvar
        </AsyncButton>
      </div>
    </form>
  );
}

type Mode = { kind: 'closed' } | { kind: 'form'; contact?: Contact };

export function Telefones() {
  const notify = useNotify();
  const [list, setList] = useState<Contact[] | null>(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [confirming, setConfirming] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const reload = async () => {
    try {
      setList(await listContacts());
      setError('');
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    void reload();
  }, []);

  const q = query.trim().toLowerCase();
  const shown = (list ?? []).filter((c) => !q || where(c).toLowerCase().includes(q));

  const remove = async (c: Contact) => {
    await deleteContact(c.block, c.unit);
    setConfirming(null);
    notify('Telefones apagados.');
    await reload();
  };

  return (
    <section class="screen" aria-labelledby="telefones-titulo">
      <h2 id="telefones-titulo">Telefones</h2>
      <p class="muted">Só use com autorização do morador. Ele pode pedir para apagar a qualquer momento. O porteiro não vê esta lista: só abre o aviso do apto.</p>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {mode.kind === 'form' ? (
        <ContactForm
          {...(mode.contact ? { initial: mode.contact } : {})}
          onCancel={() => setMode({ kind: 'closed' })}
          onSaved={() => {
            setMode({ kind: 'closed' });
            void reload();
          }}
        />
      ) : (
        <button type="button" class="btn btn--primary" onClick={() => setMode({ kind: 'form' })}>
          Cadastrar telefone
        </button>
      )}
      {list !== null && list.length > 9 && (
        <label class="field">
          Buscar apto
          <input type="search" value={query} maxLength={20} autoComplete="off" onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
      )}
      {list === null && !error && <p class="muted center">Carregando…</p>}
      {list !== null && list.length === 0 && <p class="muted center">Nenhum telefone cadastrado.</p>}
      <ul class="list">
        {shown.map((c) => {
          const key = `${c.block}|${c.unit}`;
          return (
            <li key={key} class="card stack" data-testid="contato" data-apto={where(c)}>
              <strong>{where(c)}</strong>
              {c.entries.map((e) => (
                <span key={e.phone}>
                  {formatPhoneBR(e.phone)}
                  {e.label ? ` · ${e.label}` : ''}
                </span>
              ))}
              {confirming === key ? (
                <div class="row">
                  <button type="button" class="btn btn--ghost" onClick={() => setConfirming(null)}>
                    Cancelar
                  </button>
                  <AsyncButton class="btn btn--danger field--grow" onClick={() => remove(c)}>
                    Apagar de {where(c)}
                  </AsyncButton>
                </div>
              ) : (
                <div class="row">
                  <button type="button" class="btn btn--small" onClick={() => setMode({ kind: 'form', contact: c })}>
                    Editar
                  </button>
                  <button type="button" class="btn btn--small btn--ghost" onClick={() => setConfirming(key)}>
                    Apagar
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
