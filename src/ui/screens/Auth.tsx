import { UserError } from '../../errors';
import { useEffect, useState } from 'preact/hooks';
import { countUnsentChanges, MAX_BACKUP_BYTES, parseBackup, restoreBackup, type ParsedBackup } from '../../db/backup';
import { wipeAll, type Db } from '../../db/database';
import { attemptPin, lockedUntil, resetLockout } from '../../db/pin';
import { initializeVault, type Session } from '../../db/session';
import { activeStaff, ROLE_LABEL, type StaffRecord } from '../../domain/staff';
import { buildSyncOrigin } from '../../db/sync-transport';
import { validateNewPin, WrongPinError, type VaultKeys } from '../../crypto/vault';
import { WIPE_CONFIRM_DELAY_MS } from '../../domain/countdown';
import { LIMITS } from '../../domain/packages';
import { OLD_BACKUP_WARNING, unsentChangesWarning } from '../../domain/restore-warning';
import { AsyncButton, errorMessage, formatDateTime, pinErrorText, useCountdown, useNotify } from '../common';
import { PinField } from '../components/PinField';
import { Join } from './Join';

/** `pin` só vem do desbloqueio por PIN digitado (troca do M local pendente depois de sair da sincronização). */
type OnKey = (key: VaultKeys, pin?: string) => Promise<void>;

export function Setup({ db, onKey }: { db: Db; onKey: OnKey }) {
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [joining, setJoining] = useState(false);

  if (restoring) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} />;
  if (joining) return <Join db={db} onKey={onKey} onCancel={() => setJoining(false)} />;

  const create = async () => {
    const problem = validateNewPin(pin);
    if (problem) throw new UserError(problem);
    if (pin !== pin2) throw new UserError('Os PINs não conferem.');
    await navigator.storage?.persist?.().catch(() => false);
    await onKey(await initializeVault(db, pin));
  };

  return (
    <main class="auth">
      <h1>Portaria Encomendas</h1>
      <p>Crie um PIN de 6 dígitos ou mais. Ele protege as encomendas e assinaturas guardadas neste aparelho.</p>
      <p class="warning">
        Se o PIN for esquecido, os dados <strong>não podem ser recuperados</strong>. Anote em local seguro e faça
        backups.
      </p>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        <PinField value={pin} onInput={setPin} placeholder="Novo PIN" isNew autoFocus />
        <PinField value={pin2} onInput={setPin2} placeholder="Repita o PIN" isNew />
        <AsyncButton type="submit" class="btn btn--primary" onClick={create} disabled={!pin || !pin2}>
          Começar
        </AsyncButton>
      </form>
      <button type="button" class="btn btn--ghost" onClick={() => setRestoring(true)}>
        Já tenho um backup
      </button>
      {buildSyncOrigin() && (
        <button type="button" class="btn btn--ghost" onClick={() => setJoining(true)}>
          Entrar num condomínio
        </button>
      )}
    </main>
  );
}

export function Unlock({ db, onKey, onWiped }: { db: Db; onKey: OnKey; onWiped: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [forgot, setForgot] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [wipeText, setWipeText] = useState('');
  const [armedAt, setArmedAt] = useState<number | null>(null);
  const remaining = useCountdown(waitUntil);
  const wipeRemaining = useCountdown(armedAt === null ? 0 : armedAt + WIPE_CONFIRM_DELAY_MS);

  useEffect(() => {
    lockedUntil(db).then(setWaitUntil);
  }, []);

  if (restoring) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} />;

  const unlock = async () => {
    const typed = pin;
    let r;
    try {
      r = await attemptPin(db, typed);
    } finally {
      setPin('');
    }
    if (r.ok) return onKey(r.key, typed);
    if (r.reason === 'wrong') setError(pinErrorText(r));
    setWaitUntil(r.lockedUntil);
  };

  const doWipe = async () => {
    await wipeAll(db);
    onWiped();
  };

  return (
    <main class="auth">
      <h1>Portaria Encomendas</h1>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        <PinField value={pin} onInput={setPin} placeholder="PIN" autoFocus />
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <AsyncButton type="submit" class="btn btn--primary" onClick={unlock} disabled={!pin || remaining > 0}>
          {remaining > 0 ? `Aguarde ${remaining}s` : 'Entrar'}
        </AsyncButton>
      </form>

      {!forgot ? (
        <button type="button" class="btn btn--ghost" onClick={() => setForgot(true)}>
          Esqueci o PIN
        </button>
      ) : (
        <div class="card stack">
          <p>
            Sem o PIN não há como abrir os dados (essa é a proteção). Você pode restaurar um backup (com o PIN da época
            dele) ou apagar tudo e começar do zero.
          </p>
          <button type="button" class="btn" onClick={() => setRestoring(true)}>
            Restaurar backup
          </button>
          <input
            placeholder="Digite APAGAR"
            aria-label="Digite APAGAR"
            value={wipeText}
            onInput={(e) => {
              setWipeText(e.currentTarget.value);
              setArmedAt(null);
            }}
          />
          {armedAt === null ? (
            <button
              type="button"
              class="btn btn--danger"
              disabled={wipeText !== 'APAGAR'}
              onClick={() => setArmedAt(Date.now())}
            >
              Apagar tudo e recomeçar
            </button>
          ) : (
            <>
              <p class="warning">
                Isso apaga todas as encomendas e assinaturas deste aparelho. Aguarde 60 s para confirmar.
              </p>
              <AsyncButton class="btn btn--danger" disabled={wipeRemaining > 0 || wipeText !== 'APAGAR'} onClick={doWipe}>
                {wipeRemaining > 0 ? `Apagar tudo (${wipeRemaining}s)` : 'Confirmar e apagar tudo'}
              </AsyncButton>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setArmedAt(null);
                  setWipeText('');
                }}
              >
                Cancelar
              </button>
            </>
          )}
        </div>
      )}
    </main>
  );
}

function Restore({ db, onKey, onCancel }: { db: Db; onKey: OnKey; onCancel: () => void }) {
  const [backup, setBackup] = useState<ParsedBackup | null>(null);
  const [error, setError] = useState('');
  const [pin, setPin] = useState('');
  const [unsent, setUnsent] = useState(0);

  useEffect(() => {
    countUnsentChanges(db).then(setUnsent, () => {});
  }, [db]);

  const pick = async (file: File | undefined) => {
    setError('');
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) return setError('Arquivo grande demais.');
    try {
      setBackup(parseBackup(await file.text()));
    } catch (e) {
      setError(e instanceof UserError ? e.message : 'Arquivo inválido.');
    }
  };

  const restore = async () => {
    if (!backup) return;
    let key: VaultKeys;
    try {
      key = await restoreBackup(db, backup, pin);
    } catch (e) {
      if (e instanceof WrongPinError) return setError('PIN incorreto para este backup.');
      if (e instanceof UserError) return setError(e.message);
      if (e instanceof DOMException && e.name === 'QuotaExceededError') {
        return setError('Sem espaço no aparelho. Libere espaço e tente de novo.');
      }
      console.error(e instanceof Error ? e.name : typeof e);
      return setError('Não foi possível restaurar. Os dados deste aparelho não foram alterados.');
    }
    // Daqui em diante os dados já foram substituídos.
    try {
      await resetLockout(db);
      await onKey(key);
    } catch (e) {
      console.error(e instanceof Error ? e.name : typeof e);
      setError('Backup restaurado, mas não foi possível entrar. Feche e abra o app e use o PIN do backup.');
    }
  };

  return (
    <main class="auth">
      <h1>Restaurar backup</h1>
      <p class="warning">Restaurar substitui todos os dados deste aparelho pelos do backup.</p>
      {unsentChangesWarning(unsent) && (
        <p class="warning" role="alert">
          {unsentChangesWarning(unsent)}
        </p>
      )}
      <input type="file" accept="application/json,.json" onChange={(e) => pick(e.currentTarget.files?.[0])} />
      {backup && (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <p>
            Backup de {formatDateTime(backup.createdAt)} com {backup.packages.length} encomendas (a confirmar).
          </p>
          {backup.header.version !== 3 && <p class="warning">{OLD_BACKUP_WARNING}</p>}
          <PinField value={pin} onInput={setPin} placeholder="PIN do backup" />
          <AsyncButton type="submit" class="btn btn--primary" onClick={restore} disabled={!pin}>
            Restaurar
          </AsyncButton>
        </form>
      )}
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <button type="button" class="btn btn--ghost" onClick={onCancel}>
        Voltar
      </button>
    </main>
  );
}

export function Operator({ session, initial, onDone }: { session: Session; initial: string; onDone: (name: string) => Promise<void> }) {
  const notify = useNotify();
  const [name, setName] = useState(initial);
  const [staff, setStaff] = useState<StaffRecord[] | null>(null);
  const [other, setOther] = useState(false);
  /** Um só estado para todos os botões: enquanto um nome está sendo gravado, nenhum outro toque dispara. */
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    session.listStaff().then(
      (list) => alive && setStaff(activeStaff(list)),
      (e: unknown) => {
        console.error(e instanceof Error ? e.name : 'erro'); // só o nome do erro, nunca o conteúdo
        if (alive) setStaff([]); // equipe ilegível: cai no campo livre
      },
    );
    return () => {
      alive = false;
    };
  }, [session]);

  const pick = async (chosen: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onDone(chosen);
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const listed = staff !== null && staff.length > 0;
  const free = staff !== null && (!listed || other);
  return (
    <main class="auth">
      <h1>Quem está no turno?</h1>
      <p class="muted">Seu nome fica registrado em cada recebimento e entrega.</p>
      {staff === null && <p class="muted">Carregando…</p>}
      {listed && !other && (
        <div class="stack" role="group" aria-label="Equipe">
          {staff.map((m) => (
            <button key={m.id} type="button" class="btn btn--primary staff-pick" disabled={busy} aria-busy={busy} onClick={() => void pick(m.name)}>
              <span>{m.name}</span>
              <small>{ROLE_LABEL[m.role]}</small>
            </button>
          ))}
          <button type="button" class="btn btn--ghost" disabled={busy} onClick={() => setOther(true)}>
            Outro nome (visitante)
          </button>
        </div>
      )}
      {free && (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <input
            value={name}
            onInput={(e) => setName(e.currentTarget.value)}
            maxLength={LIMITS.operator}
            autoComplete="name"
            autoFocus
          />
          <button type="submit" class="btn btn--primary" disabled={busy || !name.trim()} aria-busy={busy} onClick={() => void pick(name)}>
            Continuar
          </button>
          {listed && (
            <button type="button" class="btn btn--ghost" disabled={busy} onClick={() => setOther(false)}>
              Voltar à lista
            </button>
          )}
        </form>
      )}
    </main>
  );
}
