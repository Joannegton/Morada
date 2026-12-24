import { useRef, useState } from 'preact/hooks';
import type { Me } from '../../api/auth';
import { passwordRuleText } from '../../domain/password';
import { PasswordField, SAVE_PASSWORD_HINT } from '../components/LoginFields';
import { useNewPasswordPair } from '../components/useNewPasswordPair';
import { tryChangePassword } from './entry-actions';

/** Primeiro acesso: troca a senha provisória por uma senha só da pessoa. O servidor aplica a regra; aqui ela aparece ao vivo. */
export function CreatePassword({ me, onDone, onExit }: { me: Me; onDone: (me: Me) => void; onExit: () => void }) {
  const admin = me.user.role === 'sindico' || me.user.role === 'subsindico';
  const { pw, setPw, pw2, setPw2, setRepeatTouched, shortfall, mismatch } = useNewPasswordPair(admin, me.user.username);
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pw2Ref = useRef<HTMLInputElement | null>(null);
  const ready = !!current && !!pw && pw === pw2;

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    const r = await tryChangePassword(current, pw);
    if (!r.ok) {
      setError(r.error);
      setBusy(false);
      return;
    }
    setCurrent('');
    setPw('');
    setPw2('');
    onDone(r.me);
  };

  return (
    <main class="auth">
      <h1>Crie sua senha</h1>
      <p>
        Olá, {me.user.name}. Troque a senha provisória por uma só sua. {passwordRuleText(admin)}
      </p>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <PasswordField label="Senha provisória" value={current} disabled={busy} onInput={(v) => { setCurrent(v); setError(''); }} enterKeyHint="next" autoFocus />
        <PasswordField label="Senha nova" value={pw} disabled={busy} isNew onInput={(v) => { setPw(v); setError(''); }} enterKeyHint="next" onEnter={() => pw2Ref.current?.focus()} />
        <p class="muted" role="status" aria-live="polite" data-testid="falta-senha">
          {shortfall}
        </p>
        <PasswordField label="Repita a senha nova" value={pw2} disabled={busy} isNew inputRef={pw2Ref} invalid={mismatch} onInput={setPw2} onBlur={() => setRepeatTouched(true)} onEnter={() => void submit()} />
        {mismatch && (
          <small class="error" role="alert">
            As senhas não conferem.
          </small>
        )}
        <p class="muted">{SAVE_PASSWORD_HINT}</p>
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" class="btn btn--primary" disabled={busy || !ready} aria-busy={busy}>
          {busy ? 'Salvando…' : 'Salvar senha'}
        </button>
      </form>
      <button type="button" class="btn btn--ghost" disabled={busy} onClick={onExit}>
        Sair
      </button>
    </main>
  );
}
