import { UserError } from '../../errors';
import { useEffect, useState } from 'preact/hooks';
import { MAX_BACKUP_BYTES, parseBackup, restoreBackup, type ParsedBackup } from '../../db/backup';
import { lockoutDelayMs, readLockout, wipe, writeLockout, type Db } from '../../db/database';
import { initializeVault } from '../../db/session';
import { openVault, validateNewPin, WrongPinError, type VaultHeader } from '../../crypto/vault';
import { LIMITS } from '../../domain/packages';
import { AsyncButton, formatDateTime } from '../common';

type OnKey = (key: CryptoKey) => Promise<void>;

function PinField(props: {
  value: string;
  onInput: (v: string) => void;
  placeholder: string;
  isNew?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <input
      class="pin"
      autoFocus={props.autoFocus}
      type="password"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={12}
      autoComplete={props.isNew ? 'new-password' : 'current-password'}
      placeholder={props.placeholder}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value.replace(/\D/g, ''))}
    />
  );
}

export function Setup({ db, onKey }: { db: Db; onKey: OnKey }) {
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [restoring, setRestoring] = useState(false);

  if (restoring) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} />;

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
    </main>
  );
}

export function Unlock({ db, header, onKey, onWiped }: { db: Db; header: VaultHeader; onKey: OnKey; onWiped: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [forgot, setForgot] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [wipeText, setWipeText] = useState('');

  useEffect(() => {
    readLockout(db).then((s) => setWaitUntil(s.lockedUntil));
  }, []);
  useEffect(() => {
    if (waitUntil <= now) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waitUntil, now]);

  if (restoring) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} />;

  const remaining = Math.ceil((waitUntil - now) / 1000);

  const unlock = async () => {
    const state = await readLockout(db);
    if (state.lockedUntil > Date.now()) return setWaitUntil(state.lockedUntil);
    try {
      const key = await openVault(pin, header);
      await writeLockout(db, { failures: 0, lockedUntil: 0 });
      await onKey(key);
    } catch (e) {
      if (!(e instanceof WrongPinError)) throw e;
      const failures = state.failures + 1;
      const lockedUntil = Date.now() + lockoutDelayMs(failures);
      await writeLockout(db, { failures, lockedUntil });
      setPin('');
      setError(failures >= 5 ? 'PIN incorreto. Aguarde para tentar de novo.' : 'PIN incorreto.');
      setWaitUntil(lockedUntil);
      setNow(Date.now());
    }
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
          <input placeholder="Digite APAGAR" value={wipeText} onInput={(e) => setWipeText(e.currentTarget.value)} />
          <AsyncButton
            class="btn btn--danger"
            disabled={wipeText !== 'APAGAR'}
            onClick={async () => {
              await wipe(db);
              onWiped();
            }}
          >
            Apagar tudo e recomeçar
          </AsyncButton>
        </div>
      )}
    </main>
  );
}

function Restore({ db, onKey, onCancel }: { db: Db; onKey: OnKey; onCancel: () => void }) {
  const [backup, setBackup] = useState<ParsedBackup | null>(null);
  const [error, setError] = useState('');
  const [pin, setPin] = useState('');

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
    let key: CryptoKey;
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
      await writeLockout(db, { failures: 0, lockedUntil: 0 });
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
      <input type="file" accept="application/json,.json" onChange={(e) => pick(e.currentTarget.files?.[0])} />
      {backup && (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <p>
            Backup de {formatDateTime(backup.createdAt)} com {backup.packages.length} encomendas.
          </p>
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

export function Operator({ initial, onDone }: { initial: string; onDone: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  return (
    <main class="auth">
      <h1>Quem está no turno?</h1>
      <p class="muted">Seu nome fica registrado em cada recebimento e entrega.</p>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        <input
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
          maxLength={LIMITS.operator}
          autoComplete="name"
          autoFocus
        />
        <AsyncButton type="submit" class="btn btn--primary" onClick={() => onDone(name)} disabled={!name.trim()}>
          Continuar
        </AsyncButton>
      </form>
    </main>
  );
}
