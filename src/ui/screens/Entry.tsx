import { useRef, useState } from 'preact/hooks';
import type { Me } from '../../api/auth';
import { PasswordField, SAVE_PASSWORD_HINT, UsernameField } from '../components/LoginFields';
import { tryLogin } from './entry-actions';

/** Entrada: só usuário e senha. Nunca lembra nem pré-preenche o último usuário. */
export function Entry({ notice, onDone }: { notice: string; onDone: (me: Me) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const passRef = useRef<HTMLInputElement | null>(null);

  const submit = async () => {
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    setError('');
    const r = await tryLogin(username.trim(), password);
    setPassword('');
    if (r.ok) return onDone(r.me);
    setError(r.error);
    setBusy(false);
  };

  return (
    <main class="auth">
      <h1>Portaria Encomendas</h1>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {notice && (
          <p class="info" role="status" data-testid="aviso-entrada">
            {notice}
          </p>
        )}
        <UsernameField
          label="Usuário"
          value={username}
          disabled={busy}
          onInput={(v) => { setUsername(v); setError(''); }}
          invalid={!!error}
          describedBy={error ? 'entry-error' : undefined}
          onEnter={() => passRef.current?.focus()}
        />
        <PasswordField label="Senha" value={password} disabled={busy} onInput={(v) => { setPassword(v); setError(''); }} inputRef={passRef} invalid={!!error} describedBy={error ? 'entry-error' : undefined} onEnter={() => void submit()} />
        <p class="muted">{SAVE_PASSWORD_HINT}</p>
        {error && (
          <p class="error" role="alert" id="entry-error">
            {error}
          </p>
        )}
        <button type="submit" class="btn btn--primary" disabled={busy || !username.trim() || !password} aria-busy={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
      </form>
    </main>
  );
}
