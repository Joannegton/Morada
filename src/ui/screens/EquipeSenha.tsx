import { useRef, useState } from 'preact/hooks';
import type { Me } from '../../api/auth';
import { passwordRuleText } from '../../domain/password';
import { PasswordField, SAVE_PASSWORD_HINT } from '../components/LoginFields';
import { useNewPasswordPair } from '../components/useNewPasswordPair';
import { tryChangePassword } from './entry-actions';

/** Trocar minha senha: só com a atual. As outras sessões da conta terminam; esta continua com o token novo. */
export function EquipeSenha({ me }: { me: Me }) {
  const admin = me.user.role === 'sindico' || me.user.role === 'subsindico';
  const { pw, setPw, pw2, setPw2, setRepeatTouched, shortfall, mismatch } = useNewPasswordPair(admin, me.user.username);
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const pw2Ref = useRef<HTMLInputElement | null>(null);
  const ready = !!current && !!pw && pw === pw2;

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    setDone(false);
    const r = await tryChangePassword(current, pw);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setCurrent('');
    setPw('');
    setPw2('');
    setRepeatTouched(false);
    setDone(true);
  };

  return (
    <section class="screen" aria-labelledby="senha-titulo">
      <h2 id="senha-titulo">Trocar minha senha</h2>
      <p class="muted">{passwordRuleText(admin)}</p>
      <form class="card stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <PasswordField label="Senha atual" value={current} disabled={busy} onInput={(v) => { setCurrent(v); setError(''); setDone(false); }} enterKeyHint="next" />
        <PasswordField label="Senha nova" value={pw} disabled={busy} isNew onInput={(v) => { setPw(v); setError(''); setDone(false); }} enterKeyHint="next" onEnter={() => pw2Ref.current?.focus()} />
        <p class="muted" role="status" aria-live="polite">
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
        {done && (
          <p class="info" role="status" data-testid="senha-trocada">
            Senha trocada. Suas outras sessões foram encerradas.
          </p>
        )}
        <button type="submit" class="btn btn--primary" disabled={busy || !ready} aria-busy={busy}>
          {busy ? 'Salvando…' : 'Trocar senha'}
        </button>
      </form>
    </section>
  );
}
