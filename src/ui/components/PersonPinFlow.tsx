import { useEffect, useRef, useState } from 'preact/hooks';
import { WrongPinError } from '../../crypto/vault';
import type { Session } from '../../db/session';
import { lockKindForRole } from '../../domain/lock-roster';
import { passwordLength, validateNewPassword } from '../../domain/password';
import { ROLE_LABEL, type StaffRecord } from '../../domain/staff';
import { UserError } from '../../errors';
import { useNotify } from '../common';
import { setEntryNotice } from '../entry-notice';
import { ConfirmWithPin } from './ConfirmWithPin';
import { KeyChangeOption, ProgressStatus } from './KeyChangeOption';
import { PasswordField, SAVE_PASSWORD_HINT } from './LoginFields';

export const STRONG_PASSWORD_WARNING = 'Cada senha abre todos os dados deste aparelho. Use senha forte.';

/**
 * Criar ou redefinir a senha de uma pessoa, "entregue o celular" (ID-058d). Dois passos:
 * 1. o administrador confirma com a própria senha (conta no bloqueio); a senha fica só em memória até o fim do passo 2;
 * 2. tela cheia (`role="dialog"`), sem nenhum dado do administrador: a pessoa digita a senha nova duas vezes. Ao terminar OU
 *    cancelar, a sessão é bloqueada (`onLock`) e o administrador entra de novo com usuário e senha.
 * Nada compara a senha nova com a do administrador (seria um oráculo da senha dele).
 */
export function PersonPinFlow({ session, person, reset, onCancel, onLock }: { session: Session; person: StaffRecord; reset: boolean; onCancel: () => void; onLock: () => void }) {
  const [adminPw, setAdminPw] = useState<string | null>(null);
  if (adminPw !== null) return <Handover session={session} person={person} reset={reset} adminPw={adminPw} onLock={onLock} />;
  return (
    <div class="stack" role="group" aria-label={`${reset ? 'Redefinir' : 'Criar'} senha, ${person.name}`}>
      <p>
        <strong>1. Confirme que é você.</strong> Depois você entrega o celular a {person.name}.
      </p>
      <ConfirmWithPin
        session={session}
        label="Continuar"
        ariaLabel="Digite a sua senha de administrador"
        fieldLabel="Digite a sua senha de administrador"
        buttonClass="btn btn--primary"
        onConfirmed={async (pin) => {
          setAdminPw(pin);
        }}
      />
      <button type="button" class="btn" onClick={onCancel}>
        Cancelar
      </button>
    </div>
  );
}

/**
 * Passo 2: `<dialog>` nativo com `showModal()` (fundo inerte, foco preso). Esc cancela. Qualquer saída bloqueia a sessão (`finish`);
 * se o componente sumir sem `finish` (falha segura), bloqueia ao desmontar: a senha do administrador não fica numa tela aberta.
 */
function Handover({ session, person, reset, adminPw, onLock }: { session: Session; person: StaffRecord; reset: boolean; adminPw: string; onLock: () => void }) {
  const notify = useNotify();
  const dialog = useRef<HTMLDialogElement>(null);
  const finished = useRef(false);
  const lockRef = useRef(onLock);
  lockRef.current = onLock;
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [repeatTouched, setRepeatTouched] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const pw2Ref = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const admin = lockKindForRole(person.role) === 'admin';
  const min = admin ? 12 : 8;
  const length = passwordLength(pw);
  const mismatch = !!pw2 && (repeatTouched || pw2.length >= pw.length) && pw !== pw2;
  const ruleProblem = pw2 ? validateNewPassword(pw, { admin, username: person.username }) : null;
  const rule = admin ? 'Mínimo de 12 caracteres. Frase longa também vale.' : 'Mínimo de 8 caracteres (10 se for só números). Frase longa também vale.';

  useEffect(() => {
    const d = dialog.current;
    if (d && !d.open) d.showModal();
    pwRef.current?.focus();
    return () => {
      if (!finished.current) {
        finished.current = true;
        setEntryNotice('Cancelado. Devolva o celular ao síndico.');
        lockRef.current();
      }
    };
  }, []);

  const finish = (message: string) => {
    finished.current = true;
    setEntryNotice(message);
    notify(message);
    onLock();
  };

  const submit = async () => {
    if (busy) return;
    setError('');
    if (pw !== pw2) {
      setError('As senhas não conferem.');
      return pwRef.current?.focus();
    }
    setBusy(true);
    try {
      if (reset) await session.resetPersonPin(adminPw, person.id, pw, setProgress);
      else await session.createPersonPin(adminPw, person.id, pw, setProgress);
    } catch (e) {
      setBusy(false);
      setProgress('');
      // Celular na mão da pessoa e a senha do síndico não confere: trata como cancelar (bloqueia; ele entra de novo).
      if (e instanceof WrongPinError) return finish('A senha do síndico não confere. Devolva o celular ao síndico.');
      setError(e instanceof UserError ? e.message : 'Não foi possível gravar a senha. Nada foi alterado. Tente de novo.');
      if (!(e instanceof UserError)) console.error(e instanceof Error ? e.name : typeof e); // só o nome do erro
      return pwRef.current?.focus();
    }
    setBusy(false);
    finish('Senha criada. Devolva o celular ao síndico.');
  };

  return (
    <dialog
      ref={dialog}
      class="handover"
      aria-labelledby="handover-title"
      data-testid="fluxo-senha"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) finish('Cancelado. Devolva o celular ao síndico.');
      }}
    >
      <h2 id="handover-title">Entregue o celular a {person.name}</h2>
      <p>
        {ROLE_LABEL[person.role]}, usuário <strong>{person.username}</strong>. Só {person.name} deve saber a senha.
      </p>
      <p class="warning">{STRONG_PASSWORD_WARNING}</p>
      <form class="stack" aria-busy={busy} onSubmit={(e) => e.preventDefault()}>
        <p class="muted" id="senha-regra">
          {rule}
        </p>
        <PasswordField label="Senha nova" value={pw} onInput={setPw} inputRef={pwRef} isNew describedBy="senha-regra" enterKeyHint="next" onEnter={() => pw2Ref.current?.focus()} />
        <p class="muted" role="status" aria-live="polite" id="senha-faltam">
          {pw && length < min ? `Faltam ${min - length} caracteres.` : ''}
        </p>
        <PasswordField
          label="Repita a senha nova"
          value={pw2}
          onInput={setPw2}
          inputRef={pw2Ref}
          isNew
          invalid={mismatch}
          enterKeyHint="go"
          onBlur={() => setRepeatTouched(true)}
          describedBy="senha-faltam"
        />
        {mismatch && (
          <small class="error" role="alert">
            As senhas não conferem.
          </small>
        )}
        {!mismatch && ruleProblem && (
          <small class="error" role="status">
            {ruleProblem}
          </small>
        )}
        <p class="muted">{SAVE_PASSWORD_HINT}</p>
        <ProgressStatus text={progress} busy={busy} />
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" class="btn btn--primary" disabled={busy || !pw || !pw2 || mismatch} aria-busy={busy} aria-describedby="senha-regra" onClick={() => void submit()}>
          {busy ? 'Aguarde…' : reset ? 'Redefinir senha' : 'Criar senha'}
        </button>
      </form>
      <button type="button" class="btn" disabled={busy} onClick={() => finish('Cancelado. Devolva o celular ao síndico.')}>
        Cancelar
      </button>
    </dialog>
  );
}

/** Remover a senha (a pessoa fica na equipe) ou a pessoa que tem senha: texto do R2 e a caixa da troca de chave. */
export function RemovePersonPanel({
  session,
  person,
  whole,
  sharedLives,
  onCancel,
  onDone,
}: {
  session: Session;
  person: StaffRecord;
  /** true: remove a pessoa (senha e registro); false: só a senha. */
  whole: boolean;
  sharedLives: boolean;
  onCancel: () => void;
  onDone: () => void;
}) {
  const notify = useNotify();
  const syncing = session.syncEnabled;
  const [changeKey, setChangeKey] = useState(true);
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const canChange = !syncing && !sharedLives;

  return (
    <div class="stack" role="group" aria-label="Confirmar remoção" aria-busy={busy}>
      <p>{whole ? `Remover ${person.name} da equipe?` : `Remover a senha de ${person.name}?`}</p>
      <p class="warning">
        Quem sai pode ter copiado dados deste aparelho. A troca de chave não apaga essa cópia, mas impede que a senha antiga abra os dados daqui para frente.
      </p>
      <KeyChangeOption checked={changeKey} onChange={setChangeKey} syncing={syncing} sharedLives={sharedLives} disabled={busy} />
      <ProgressStatus text={progress} busy={busy} />
      <div class="contact__actions">
        <ConfirmWithPin
          session={session}
          label={whole ? 'Remover' : 'Remover senha'}
          ariaLabel="Digite a sua senha de administrador"
          fieldLabel="Digite a sua senha de administrador"
          buttonClass="btn btn--danger"
          selfChecking
          onConfirmed={async (pin) => {
            const opt = { changeKey: canChange && changeKey, onProgress: setProgress };
            setBusy(true);
            try {
              if (whole) await session.removeStaff(person.id, pin, opt);
              else await session.removePersonPin(pin, person.id, opt);
            } finally {
              if (alive.current) {
                setBusy(false);
                setProgress('');
              }
            }
            notify(whole ? 'Pessoa removida.' : 'Senha removida.');
            onDone();
          }}
        />
        <button type="button" class="btn" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
