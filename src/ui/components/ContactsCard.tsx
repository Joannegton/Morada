import { useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { ContactRecord } from '../../domain/contacts';
import { formatPhoneBR } from '../../domain/phone';
import { AsyncButton, useContacts, useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { ContactForm } from './ContactForm';

const SEARCH_FROM = 9;

const where = (c: { block: string; unit: string }) => (c.block ? `Bl. ${c.block} · Apto ${c.unit}` : `Apto ${c.unit}`);

type Mode = { kind: 'closed' } | { kind: 'form'; contact?: ContactRecord };

export function ContactsCard({ session }: { session: Session }) {
  const notify = useNotify();
  const { list, reload, loading, unreadable, failed } = useContacts(session);
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [confirming, setConfirming] = useState<{ id: string; index: number } | null>(null);
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  const shown = q ? list.filter((c) => where(c).toLowerCase().includes(q)) : list;

  const remove = async (c: ContactRecord, index: number) => {
    const rest = c.entries.filter((_, i) => i !== index);
    if (rest.length === 0) await session.removeContact(c.block, c.unit);
    else await session.saveContact(c.block, c.unit, rest);
    setConfirming(null);
    notify('Telefone apagado.');
    await reload();
  };

  const clearAll = async () => {
    await session.clearContacts();
    setMode({ kind: 'closed' });
    setConfirming(null);
    notify('Telefones apagados.');
    await reload();
  };

  const clearButton = (
    <ConfirmWithPin
      session={session}
      label="Apagar todos os telefones"
      ariaLabel="Senha atual para apagar todos os telefones"
      buttonClass="btn btn--danger"
      onConfirmed={clearAll}
    />
  );

  return (
    <div class={unreadable ? 'card stack card--danger' : 'card stack'}>
      <h3>Telefones dos apartamentos (opcional)</h3>
      <p class="muted">Só use com autorização do morador. Ele pode pedir para remover a qualquer momento.</p>

      {unreadable && (
        <div class="stack">
          <p class="error" role="alert">
            Há telefones ilegíveis. Use "Apagar todos os telefones".
          </p>
          {clearButton}
        </div>
      )}
      {failed && (
        <p class="error" role="alert">
          Não foi possível ler os telefones.
        </p>
      )}

      {mode.kind === 'form' ? (
        <ContactForm
          key={mode.contact?.id ?? 'novo'}
          session={session}
          initial={mode.contact && { block: mode.contact.block, unit: mode.contact.unit, entries: mode.contact.entries }}
          onCancel={() => setMode({ kind: 'closed' })}
          onSaved={() => {
            setMode({ kind: 'closed' });
            void reload();
          }}
        />
      ) : (
        !unreadable && (
          <button type="button" class="btn btn--primary" onClick={() => setMode({ kind: 'form' })}>
            Adicionar telefone
          </button>
        )
      )}

      {!loading && !unreadable && !failed && list.length === 0 && <p class="muted">Nenhum telefone cadastrado.</p>}

      {list.length >= SEARCH_FROM && (
        <label class="field">
          Buscar apto
          <input value={query} autoComplete="off" maxLength={20} onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
      )}

      {shown.map((c) => (
        <div class="contact" key={c.id}>
          <div class="contact__title">{where(c)}</div>
          {c.entries.map((e, i) => {
            const text = e.label ? `${e.label} · ${formatPhoneBR(e.phone)}` : formatPhoneBR(e.phone);
            const name = `${e.label ?? `telefone ${i + 1}`} ${where(c)}`;
            const asking = confirming?.id === c.id && confirming.index === i;
            return (
              <div class="stack" key={e.phone}>
                <div class="contact__entry">
                  <span>{text}</span>
                  {!asking && (
                    <div class="contact__actions">
                      <button
                        type="button"
                        class="btn"
                        aria-label={`Editar ${name}`}
                        onClick={() => {
                          setConfirming(null);
                          setMode({ kind: 'form', contact: c });
                        }}
                      >
                        Editar
                      </button>
                      <button
                        type="button"
                        class="btn"
                        aria-label={`Apagar ${name}`}
                        onClick={() => setConfirming({ id: c.id, index: i })}
                      >
                        Apagar
                      </button>
                    </div>
                  )}
                </div>
                {asking && (
                  <div class="stack" role="group" aria-label="Confirmar exclusão">
                    <p>{c.entries.length === 1 ? 'Apagar este telefone? O apto sai da lista.' : 'Apagar este telefone?'}</p>
                    <div class="contact__actions">
                      <AsyncButton class="btn btn--danger" onClick={() => remove(c, i)}>
                        Apagar
                      </AsyncButton>
                      <button type="button" class="btn" onClick={() => setConfirming(null)}>
                        Cancelar
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}

      {!unreadable && list.length > 0 && (
        <details>
          <summary>Apagar todos os telefones</summary>
          <div class="stack">
            <p class="muted">Remove os telefones de todos os apartamentos.</p>
            {clearButton}
          </div>
        </details>
      )}
    </div>
  );
}
