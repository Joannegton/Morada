import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { LIMITS } from '../../domain/packages';
import {
  activeStaff,
  isStaffRole,
  MAX_STAFF_NUMBER,
  MIN_STAFF_NUMBER,
  nextFreeNumber,
  ROLE_LABEL,
  STAFF_ROLES,
  type StaffRecord,
  type StaffRole,
} from '../../domain/staff';
import { useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';

type Mode = { kind: 'closed' } | { kind: 'form'; person?: StaffRecord };

function StaffForm({ session, list, person, onCancel, onSaved }: { session: Session; list: StaffRecord[]; person?: StaffRecord; onCancel: () => void; onSaved: () => void }) {
  const notify = useNotify();
  const [name, setName] = useState(person?.name ?? '');
  const [role, setRole] = useState<StaffRole>(person?.role ?? 'porteiro');
  const [num, setNum] = useState(String(person?.number ?? nextFreeNumber(list) ?? ''));
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  const save = async () => {
    await session.saveStaff({ name, role, number: Number(num) }, person?.id);
    notify(person ? 'Pessoa atualizada.' : 'Pessoa cadastrada.');
    onSaved();
  };

  return (
    <div class="contact-form stack">
      <label class="field">
        Nome
        <input ref={nameRef} value={name} maxLength={LIMITS.operator} autoComplete="off" onInput={(e) => setName(e.currentTarget.value)} />
      </label>
      <label class="field">
        Papel
        <select value={role} onChange={(e) => isStaffRole(e.currentTarget.value) && setRole(e.currentTarget.value)}>
          {STAFF_ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
      </label>
      <label class="field">
        Número na portaria ({MIN_STAFF_NUMBER} a {MAX_STAFF_NUMBER})
        <input value={num} inputMode="numeric" maxLength={2} autoComplete="off" onInput={(e) => setNum(e.currentTarget.value.replace(/\D/g, ''))} />
      </label>
      <ConfirmWithPin
        session={session}
        label="Salvar"
        ariaLabel="PIN atual para salvar a equipe"
        buttonClass="btn btn--primary"
        disabled={!name.trim() || !num}
        onConfirmed={save}
      />
      <button type="button" class="btn" onClick={onCancel}>
        Cancelar
      </button>
    </div>
  );
}

export function StaffCard({ session }: { session: Session }) {
  const notify = useNotify();
  const [all, setAll] = useState<StaffRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [confirming, setConfirming] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const reload = useCallback(async () => {
    try {
      const next = await session.listStaff();
      if (!alive.current) return;
      setAll(next);
      setFailed(false);
    } catch (e) {
      console.error(e instanceof Error ? e.name : 'erro');
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [session]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const list = activeStaff(all);

  return (
    <div class="card stack" data-testid="equipe">
      <h3>Equipe</h3>
      <p class="muted">Só nome e papel. Aparece na lista "Quem está no turno?".</p>
      {failed && (
        <p class="error" role="alert">
          Não foi possível ler a equipe.
        </p>
      )}
      {mode.kind === 'form' ? (
        <StaffForm
          key={mode.person?.id ?? 'novo'}
          session={session}
          list={all}
          person={mode.person}
          onCancel={() => setMode({ kind: 'closed' })}
          onSaved={() => {
            setMode({ kind: 'closed' });
            void reload();
          }}
        />
      ) : (
        <button type="button" class="btn btn--primary" onClick={() => setMode({ kind: 'form' })}>
          Adicionar pessoa
        </button>
      )}
      {!loading && !failed && list.length === 0 && <p class="muted">Ninguém cadastrado. O nome é digitado no turno.</p>}
      {list.map((m) => (
        <div class="contact" key={m.id}>
          <div class="contact__entry">
            <span class="contact__title">
              {m.number} · {m.name} ({ROLE_LABEL[m.role]})
            </span>
            {confirming !== m.id && (
              <div class="contact__actions">
                <button type="button" class="btn" aria-label={`Editar ${m.name}`} onClick={() => { setConfirming(null); setMode({ kind: 'form', person: m }); }}>
                  Editar
                </button>
                <button type="button" class="btn" aria-label={`Remover ${m.name}`} onClick={() => setConfirming(m.id)}>
                  Remover
                </button>
              </div>
            )}
          </div>
          {confirming === m.id && (
            <div class="stack" role="group" aria-label="Confirmar remoção">
              <p>Remover {m.name} da equipe?</p>
              <div class="contact__actions">
                <ConfirmWithPin
                  session={session}
                  label="Remover"
                  ariaLabel={`PIN atual para remover ${m.name}`}
                  buttonClass="btn btn--danger"
                  onConfirmed={async () => {
                    await session.removeStaff(m.id);
                    setConfirming(null);
                    notify('Pessoa removida.');
                    await reload();
                  }}
                />
                <button type="button" class="btn" onClick={() => setConfirming(null)}>
                  Cancelar
                </button>
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
