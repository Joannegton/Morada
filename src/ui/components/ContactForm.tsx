import { useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { MAX_LABEL, type ContactEntry } from '../../domain/contacts';
import { normalizeBlock, normalizeUnit } from '../../domain/packages';
import { normalizePhoneBR } from '../../domain/phone';
import { AsyncButton, useNotify } from '../common';

interface Props {
  session: Session;
  /** Apto a editar; ausente = cadastro novo. */
  initial?: { block: string; unit: string; entries: ContactEntry[] };
  onCancel: () => void;
  onSaved: () => void;
}

interface Row {
  phone: string;
  label: string;
}

const toRows = (entries: ContactEntry[]): Row[] => entries.map((e) => ({ phone: e.phone, label: e.label ?? '' }));

/** Formulário inline: um apartamento, 1 ou 2 telefones. */
export function ContactForm({ session, initial, onCancel, onSaved }: Props) {
  const notify = useNotify();
  const [block, setBlock] = useState(initial?.block ?? '');
  const [unit, setUnit] = useState(initial?.unit ?? '');
  const [rows, setRows] = useState<Row[]>(initial ? toRows(initial.entries) : [{ phone: '', label: '' }]);
  const [saving, setSaving] = useState(false);
  const [existing, setExisting] = useState(false);
  const [errors, setErrors] = useState<{ unit?: string; phone0?: string; phone1?: string }>({});
  const unitRef = useRef<HTMLInputElement>(null);
  const editing = !!initial;

  useEffect(() => {
    unitRef.current?.focus();
  }, []);

  const setRow = (i: number, patch: Partial<Row>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  /** Só no Salvar de cadastro novo: se o apto já existe, carrega o que há e avisa (não grava). */
  const lookup = async (): Promise<boolean> => {
    if (editing || existing) return false;
    const u = normalizeUnit(unit);
    if (!u) return false;
    const found = await session.getContact(normalizeBlock(block), u); // erro propaga: não grava
    if (!found) return false;
    setRows(toRows(found.entries));
    setErrors({});
    setExisting(true);
    return true;
  };

  const save = async () => {
    const next: typeof errors = {};
    const u = normalizeUnit(unit);
    if (!u) next.unit = 'Informe o apartamento.';
    const phones = rows.map((r) => normalizePhoneBR(r.phone));
    phones.forEach((p, i) => {
      if (!p) next[i === 0 ? 'phone0' : 'phone1'] = 'Telefone inválido. Use DDD + número.';
    });
    if (!next.phone1 && !next.phone0 && phones.length === 2 && phones[0] === phones[1]) {
      next.phone1 = 'Os dois telefones são iguais. Use só um.';
    }
    setErrors(next);
    if (next.unit || next.phone0 || next.phone1) return;
    setSaving(true);
    try {
      // Cadastro novo para apto que já existe: não sobrescreve, deixa conferir e salvar de novo.
      if (await lookup()) return;
      const entries = rows.map((r, i): ContactEntry => {
        const label = r.label.trim();
        return label ? { phone: phones[i] as string, label } : { phone: phones[i] as string };
      });
      await session.saveContact(normalizeBlock(block), u, entries);
      notify('Telefone salvo.');
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="stack" onSubmit={(e) => e.preventDefault()}>
      <fieldset class="contact-form" disabled={saving}>
        {existing && <p class="muted">Este apto já tem cadastro. Você está editando.</p>}
        <div class="row">
          <label class="field field--small">
            Bloco (opcional)
            <input
              value={block}
              maxLength={10}
              autoComplete="off"
              disabled={editing}
              onInput={(e) => setBlock(e.currentTarget.value)}
            />
          </label>
          <label class="field field--grow">
            Apartamento
            <input
              ref={unitRef}
              value={unit}
              maxLength={10}
              inputMode="numeric"
              autoComplete="off"
              disabled={editing}
              aria-invalid={!!errors.unit}
              aria-describedby={errors.unit ? 'cf-unit-err' : undefined}
              onInput={(e) => setUnit(e.currentTarget.value)}
            />
          </label>
        </div>
        {errors.unit && (
          <p class="form-error" id="cf-unit-err" role="alert">
            {errors.unit}
          </p>
        )}
        {rows.map((r, i) => {
          const err = i === 0 ? errors.phone0 : errors.phone1;
          const errId = `cf-phone${i}-err`;
          return (
            <div class="stack" key={i}>
              <label class="field">
                {i === 0 ? 'Telefone' : 'Segundo telefone'}
                <input
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  maxLength={40}
                  value={r.phone}
                  aria-invalid={!!err}
                  aria-describedby={err ? errId : undefined}
                  onInput={(e) => setRow(i, { phone: e.currentTarget.value })}
                />
              </label>
              {err && (
                <p class="form-error" id={errId} role="alert">
                  {err}
                </p>
              )}
              <label class="field">
                Rótulo (opcional) · Ex.: Ana (não coloque o número)
                <input
                  value={r.label}
                  maxLength={MAX_LABEL}
                  autoComplete="off"
                  onInput={(e) => setRow(i, { label: e.currentTarget.value })}
                />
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
        <div class="contact-form__buttons">
          <button type="button" class="btn btn--ghost" onClick={onCancel}>
            Cancelar
          </button>
          <AsyncButton class="btn btn--primary" type="submit" onClick={save}>
            Salvar
          </AsyncButton>
        </div>
      </fieldset>
    </form>
  );
}
