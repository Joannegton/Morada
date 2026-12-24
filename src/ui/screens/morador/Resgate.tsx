import { useRef, useState } from 'preact/hooks';
import type { Me } from '../../../api/auth';
import { redeemInvite } from '../../../api/residents';
import { ApiError, errorText } from '../../../api/client';
import { passwordRuleText } from '../../../domain/password';
import { usernameProblem } from '../../../domain/staff';
import { PasswordField, SAVE_PASSWORD_HINT, UsernameField } from '../../components/LoginFields';
import { useNewPasswordPair } from '../../components/useNewPasswordPair';

const NAME_MAX = 60;

/** Resgate do convite: o morador escolhe nome, usuário e senha. `code` nulo = link malformado. Nada é guardado no aparelho. */
export function Resgate({ code, onDone, onEntry }: { code: string | null; onDone: (me: Me) => void; onEntry: () => void }) {
  const [invalid, setInvalid] = useState(code === null);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const { pw, setPw, pw2, setPw2, setRepeatTouched, shortfall, mismatch } = useNewPasswordPair(false, username.trim() || undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const userRef = useRef<HTMLInputElement | null>(null);
  const passRef = useRef<HTMLInputElement | null>(null);
  const pass2Ref = useRef<HTMLInputElement | null>(null);
  const userProblem = usernameProblem(username);
  const ready = !!name.trim() && !!username.trim() && !userProblem && !!pw && pw === pw2;

  if (invalid || code === null) {
    return (
      <main class="auth">
        <h1>Convite inválido</h1>
        <p>Esse convite não vale mais. Peça outro à administração do condomínio.</p>
        <button type="button" class="btn btn--primary" onClick={onEntry}>
          Já tenho conta
        </button>
      </main>
    );
  }

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      const me = await redeemInvite({ code, username: username.trim(), name: name.trim(), password: pw });
      setPw('');
      setPw2('');
      onDone(me);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'convite_invalido') setInvalid(true);
      else setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <main class="auth">
      <h1>Criar sua conta</h1>
      <p>Você foi convidado para ver as encomendas do seu apartamento. {passwordRuleText(false)}</p>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label class="field">
          Seu nome
          <input type="text" value={name} maxLength={NAME_MAX} disabled={busy} autoComplete="off" enterKeyHint="next" placeholder="Seu nome" onInput={(e) => { setName(e.currentTarget.value); setError(''); }} />
        </label>
        <UsernameField label="Escolha um usuário" value={username} disabled={busy} inputRef={userRef} invalid={!!userProblem} onInput={(v) => { setUsername(v); setError(''); }} onEnter={() => passRef.current?.focus()} />
        {userProblem && (
          <small class="error" role="alert">
            {userProblem}
          </small>
        )}
        <PasswordField label="Senha" value={pw} disabled={busy} isNew inputRef={passRef} onInput={(v) => { setPw(v); setError(''); }} enterKeyHint="next" onEnter={() => pass2Ref.current?.focus()} />
        <p class="muted" role="status" aria-live="polite" data-testid="falta-senha">
          {shortfall}
        </p>
        <PasswordField label="Repita a senha" value={pw2} disabled={busy} isNew inputRef={pass2Ref} invalid={mismatch} onInput={setPw2} onBlur={() => setRepeatTouched(true)} onEnter={() => void submit()} />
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
          {busy ? 'Criando…' : 'Criar conta'}
        </button>
      </form>
    </main>
  );
}
