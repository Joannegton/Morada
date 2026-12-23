import { useEffect, useRef, useState } from 'preact/hooks';
import { WrongPinError } from '../../crypto/vault';
import type { Session } from '../../db/session';
import { passwordRuleText, samePassword } from '../../domain/password';
import { activeStaff, normalizeUsername, usernameProblem, type StaffRecord } from '../../domain/staff';
import { UserError } from '../../errors';
import { AsyncButton, useNotify } from '../common';
import { setEntryNotice } from '../entry-notice';
import { PasswordField, SAVE_PASSWORD_HINT, UsernameField } from './LoginFields';

const NEW_PERSON = '__nova__';
const KEEP_SAME = 'A nova senha da portaria precisa ser diferente da atual.';
const SAME_AS_PORTARIA = 'A senha do síndico não pode ser a senha da portaria.';

/**
 * "Crie o acesso do síndico" (ID-058c): enquanto o cofre só tem a senha da portaria (fechadura 0 de administração), o síndico cria
 * usuário e senha próprios, em três passos. Depois da gravação o app bloqueia e pede usuário + senha (`onDone`). Cada aparelho
 * promove o seu.
 */
export function SindicoPinCard({ session, onDone }: { session: Session; onDone: () => void }) {
  const notify = useNotify();
  const [sindicos, setSindicos] = useState<StaffRecord[] | null>(null);
  const [choice, setChoice] = useState(NEW_PERSON);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [userTouched, setUserTouched] = useState(false);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [sharedPin, setSharedPin] = useState('');
  const [keep, setKeep] = useState(false);
  const [keepPw, setKeepPw] = useState('');
  const [keepPw2, setKeepPw2] = useState('');
  const [error, setError] = useState('');
  const errorRef = useRef<HTMLParagraphElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const keepRef = useRef<HTMLInputElement>(null);
  const keep2Ref = useRef<HTMLInputElement>(null);
  const pw2Ref = useRef<HTMLInputElement>(null);
  const sharedRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const [staffFailed, setStaffFailed] = useState(false);
  const syncing = session.syncEnabled;

  useEffect(() => {
    let alive = true;
    session.listStaff().then(
      (list) => {
        if (!alive) return;
        const s = activeStaff(list).filter((p) => p.role === 'sindico');
        setSindicos(s);
        if (s.length > 0) setChoice(s[0]!.id);
      },
      () => {
        if (!alive) return;
        setSindicos([]);
        setStaffFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [session]);

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView?.({ block: 'center' });
      errorRef.current?.focus();
    }
  }, [error]);

  useEffect(() => {
    if (keep) keepRef.current?.focus();
  }, [keep]);

  if (!session.isSharedAdmin) return null;

  const chosen = sindicos?.find((p) => p.id === choice);
  const needsUsername = chosen === undefined || chosen.username === undefined;
  const typedUser = username.trim();
  const userProblem = needsUsername ? usernameProblem(username) : null;
  const shownUser = chosen?.username ?? (typedUser && !userProblem ? normalizeUsername(typedUser) : '');
  const mismatch = !!pw2 && pw !== pw2;
  const keepMismatch = !!keepPw2 && keepPw !== keepPw2;
  const keepSameAsShared = keep && !!keepPw && !!sharedPin && samePassword(keepPw, sharedPin);
  const sameAsPortaria = !!pw && !!sharedPin && samePassword(pw, sharedPin);

  const missing: string[] = [];
  if (!sharedPin) missing.push('a senha da portaria');
  if (chosen === undefined && !name.trim()) missing.push('o nome do síndico');
  if (needsUsername && (!typedUser || userProblem)) missing.push('o usuário');
  if (!pw) missing.push('a nova senha');
  if (!pw2) missing.push('a repetição da senha');
  else if (mismatch) missing.push('a repetição igual à senha');
  if (keep && !keepPw) missing.push('a nova senha da portaria');
  if (keep && !keepPw2) missing.push('a repetição da senha da portaria');
  else if (keep && keepMismatch) missing.push('a repetição igual à nova senha da portaria');
  if (keepSameAsShared) missing.push('uma nova senha da portaria diferente da atual');
  if (sameAsPortaria) missing.push('uma senha diferente da portaria');
  if (staffFailed) missing.push('carregar a equipe');
  const ready = sindicos !== null && !staffFailed && missing.length === 0;

  const submit = async () => {
    setError('');
    if (pw !== pw2) return setError('As senhas do síndico não conferem.');
    if (sameAsPortaria) return setError(SAME_AS_PORTARIA);
    if (keep && samePassword(keepPw, sharedPin)) return setError(KEEP_SAME);
    if (keep && keepPw !== keepPw2) return setError('As senhas da portaria não conferem.');
    if (keep && samePassword(keepPw, pw)) return setError('A senha da portaria precisa ser diferente da senha do síndico.');
    const target = chosen ? { staffId: chosen.id, ...(needsUsername && { username }) } : { name, username };
    try {
      await session.promoteSindico(sharedPin, target, pw, keep ? { newPin: keepPw } : undefined);
    } catch (e) {
      if (e instanceof WrongPinError) {
        setSharedPin('');
        sharedRef.current?.focus();
        return setError('Senha da portaria incorreta.');
      }
      if (e instanceof UserError) return setError(e.message);
      console.error(e instanceof Error ? e.name : typeof e); // só o nome do erro, nunca o conteúdo
      return setError('Não foi possível criar o acesso. Nada foi alterado. Tente de novo.');
    }
    setSharedPin('');
    setPw('');
    setPw2('');
    setKeepPw('');
    setKeepPw2('');
    setEntryNotice('Acesso do síndico criado. Entre com o usuário e a senha novos.');
    notify('Acesso do síndico criado.');
    onDone();
  };

  return (
    <form class="card stack" data-testid="sindico-pin-card" onSubmit={(e) => e.preventDefault()}>
      <h3>Crie o acesso do síndico</h3>
      <p>
        Hoje todos entram com a mesma senha da portaria. Aqui você cria um usuário e uma senha só seus. Você faz isto uma vez. Ao terminar, o app bloqueia e você
        entra com o usuário e a senha novos.
      </p>
      {!keep && <p class="muted">Sem a opção abaixo, a senha da portaria deixa de valer neste aparelho.</p>}
      {syncing && (
        <p class="warning">
          Este aparelho sincroniza. Faça este mesmo passo nos outros aparelhos da portaria. Quando todos estiverem feitos, troque a chave do condomínio em Ajustes.
        </p>
      )}
      {syncing && keep && <p class="warning">Para trocar a chave do condomínio, primeiro tire a senha da portaria em todos os aparelhos.</p>}
      {syncing && !keep && (
        <p class="warning">Quem sabia a senha antiga ainda conhece a chave; troque a chave do condomínio quando todos os aparelhos estiverem promovidos.</p>
      )}
      {!syncing && keep && <p class="warning">Quem sabia a senha antiga ainda conhece a chave até você aposentar a senha da portaria.</p>}

      <fieldset class="stack">
        <legend>1. Confirme que é você</legend>
        <PasswordField label="Senha da portaria (a que você usa hoje)" value={sharedPin} onInput={setSharedPin} inputRef={sharedRef} enterKeyHint="next" onEnter={() => (chosen === undefined ? nameRef : needsUsername ? userRef : pwRef).current?.focus()} />
      </fieldset>

      <fieldset class="stack">
        <legend>2. Crie seu acesso</legend>
        {sindicos !== null && sindicos.length > 0 && (
          <label class="field">
            Quem é o síndico
            <select value={choice} onChange={(e) => setChoice(e.currentTarget.value)}>
              {sindicos.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              <option value={NEW_PERSON}>Outra pessoa (nome novo)</option>
            </select>
          </label>
        )}
        {chosen === undefined && (
          <label class="field">
            Nome do síndico
            <input
              ref={nameRef}
              value={name}
              maxLength={60}
              autoComplete="off"
              autoCapitalize="words"
              enterKeyHint="next"
              onInput={(e) => setName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  userRef.current?.focus();
                }
              }}
            />
          </label>
        )}
        {needsUsername && (
          <div class="stack">
            <UsernameField
              label="Usuário do síndico"
              value={username}
              onInput={setUsername}
              inputRef={userRef}
              onBlur={() => setUserTouched(true)}
              invalid={userTouched && !!userProblem}
              describedBy="sindico-user-hint sindico-user-error"
              onEnter={() => pwRef.current?.focus()}
            />
            <small id="sindico-user-hint" class="muted">
              3 a 24 letras, números, ponto, hífen ou _. Comece por letra. Não use CPF nem telefone como usuário.
            </small>
            <div id="sindico-user-error" aria-live="polite">
              {userTouched && userProblem && (
                <small class="error" role="alert">
                  {userProblem}
                </small>
              )}
            </div>
          </div>
        )}
        {shownUser && (
          <p data-testid="usuario-normalizado">
            Seu usuário: <strong>{shownUser}</strong>. Anote.
          </p>
        )}
        <p class="muted" id="sindico-rule-hint">
          {passwordRuleText(true)} Não use a senha da portaria. Uma frase é uma boa senha.
        </p>
        <PasswordField label="Nova senha do síndico" value={pw} onInput={setPw} inputRef={pwRef} isNew describedBy="sindico-rule-hint" enterKeyHint="next" onEnter={() => pw2Ref.current?.focus()} />
        {sameAsPortaria && (
          <small class="error" role="alert">
            {SAME_AS_PORTARIA}
          </small>
        )}
        <PasswordField
          label="Repita a nova senha"
          value={pw2}
          onInput={setPw2}
          inputRef={pw2Ref}
          onEnter={keep ? () => keepRef.current?.focus() : undefined}
          isNew
          invalid={mismatch}
          describedBy={mismatch ? 'sindico-mismatch' : 'sindico-rule-hint'}
          enterKeyHint={keep ? 'next' : 'go'}
        />
        {mismatch && (
          <small class="error" id="sindico-mismatch" role="alert">
            As senhas não conferem.
          </small>
        )}
        <p class="muted">{SAVE_PASSWORD_HINT}</p>
      </fieldset>

      <fieldset class="stack">
        <legend>3. Opcional</legend>
        <label class="field field--check">
          <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.currentTarget.checked)} />
          Os porteiros continuam com uma senha da portaria (nova)
        </label>
        {keep && (
          <div class="stack">
            <div class="warning">
              <p>Enquanto existir a senha da portaria, estas ações ficam bloqueadas:</p>
              <ul>
                <li>trocar a chave do condomínio;</li>
                <li>reparar registros;</li>
                <li>restaurar backup.</li>
              </ul>
              <p>Elas voltam quando você tirar a senha da portaria.</p>
            </div>
            <PasswordField label="Nova senha da portaria" value={keepPw} onInput={setKeepPw} inputRef={keepRef} isNew enterKeyHint="next" onEnter={() => keep2Ref.current?.focus()} />
            <PasswordField
              label="Repita a nova senha da portaria"
              inputRef={keep2Ref}
              value={keepPw2}
              onInput={setKeepPw2}
              isNew
              invalid={keepMismatch}
              describedBy={keepMismatch ? 'sindico-keep-mismatch' : undefined}
              enterKeyHint="go"
            />
            {keepMismatch && (
              <small class="error" id="sindico-keep-mismatch" role="alert">
                As senhas não conferem.
              </small>
            )}
          </div>
        )}
      </fieldset>

      {staffFailed && (
        <p class="error" role="alert">
          Não foi possível carregar a equipe. Tente de novo.
        </p>
      )}
      {keepSameAsShared && (
        <small class="error" role="alert">
          {KEEP_SAME}
        </small>
      )}
      {error && (
        <p class="error" role="alert" tabIndex={-1} ref={errorRef}>
          {error}
        </p>
      )}
      <p class="muted" id="sindico-missing" aria-live="polite">
        {ready ? '' : sindicos === null ? 'Carregando…' : `Falta: ${missing.join(', ')}.`}
      </p>
      <AsyncButton type="submit" class="btn btn--primary" disabled={!ready} describedBy="sindico-missing" onClick={submit}>
        Criar acesso do síndico
      </AsyncButton>
    </form>
  );
}
