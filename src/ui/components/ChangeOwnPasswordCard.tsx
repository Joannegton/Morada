import { useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { passwordLength, samePassword, validateNewPassword } from '../../domain/password';
import { syncPinProblem } from '../../domain/sync-pin';
import { UserError } from '../../errors';
import { useNotify } from '../common';
import { setEntryNotice } from '../entry-notice';
import { ConfirmWithPin } from './ConfirmWithPin';
import { HandoverDialog } from './HandoverDialog';
import { ProgressStatus } from './KeyChangeOption';
import { PasswordField, SAVE_PASSWORD_HINT, UsernameField } from './LoginFields';

export const PASSWORD_CHANGED_TEXT = 'Senha trocada. Entre com a senha nova.';
export const PASSWORD_CHANGED_BY_APPROVER_TEXT = 'Senha trocada. Devolva o celular ao porteiro, que entra com a senha nova.';
export const APPROVAL_CANCELLED_TEXT = 'Cancelado. Devolva o celular ao porteiro.';

/**
 * "Trocar minha senha" (ID-058e) de quem entrou com fechadura pessoal.
 * - Administrador: senha atual + nova, sem terceiro. Sendo a única senha do aparelho e sem sincronização, pode trocar a chave junto.
 * - Porteiro: digita a atual (conferida na hora) e a nova; depois entrega o celular a um síndico/subsíndico presente, que confirma com
 *   usuário e senha numa tela cheia sem nenhum dado do porteiro. A ordem (porteiro primeiro) evita que a senha do síndico fique na
 *   tela enquanto o porteiro digita, e nada compara uma senha com a outra. Cancelar volta ao formulário; ao terminar, o app bloqueia.
 */
export function ChangeOwnPasswordCard({ session, onLock }: { session: Session; onLock: () => void }) {
  const notify = useNotify();
  const admin = session.isAdminLock;
  const syncing = session.syncEnabled;
  const only = session.isOnlyLock;
  const canChangeKey = admin && only && !syncing;
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [repeatTouched, setRepeatTouched] = useState(false);
  const [username, setUsername] = useState<string | undefined>(undefined);
  const [changeKey, setChangeKey] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const pwRef = useRef<HTMLInputElement>(null);
  const pw2Ref = useRef<HTMLInputElement>(null);
  const currentRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    alive.current = true;
    session.listStaff().then(
      (list) => {
        if (alive.current) setUsername(list.find((p) => p.id === session.staffId)?.username);
      },
      () => {},
    );
    return () => {
      alive.current = false;
    };
  }, [session]);
  const min = admin ? 12 : /^\d+$/.test(pw) ? 10 : 8;
  const rule = admin ? 'Mínimo de 12 caracteres para administrador. Frase longa também vale.' : 'Mínimo de 8 caracteres (10 se for só números). Frase longa também vale.';
  const length = passwordLength(pw);
  const mismatch = !!pw2 && (repeatTouched || pw2.length >= pw.length) && pw !== pw2;

  const finish = (text: string) => {
    setEntryNotice(text);
    notify(text);
    onLock();
  };

  /** Regras antes de gastar tentativa ou entregar o celular; leva o foco ao campo com problema. */
  const validate = () => {
    const rulePb = validateNewPassword(pw, { admin, username }) ?? (syncing && !admin ? syncPinProblem(pw) : null);
    if (rulePb) {
      pwRef.current?.focus();
      return rulePb;
    }
    if (pw !== pw2) {
      pw2Ref.current?.focus();
      return 'As senhas não conferem.';
    }
    return null;
  };

  return (
    <div class="card stack" data-testid="trocar-minha-senha" aria-busy={busy}>
      <h3>Trocar minha senha</h3>
      <p class="muted" id="own-rule">
        {rule}
      </p>
      <PasswordField label="Senha nova" value={pw} onInput={setPw} inputRef={pwRef} describedBy="own-rule" isNew enterKeyHint="next" disabled={busy} onEnter={() => pw2Ref.current?.focus()} />
      <p class="muted" role="status" aria-live="polite">
        {pw && length < min ? `Faltam ${min - length} caracteres.` : ''}
      </p>
      <PasswordField
        label="Repita a senha nova"
        value={pw2}
        onInput={setPw2}
        inputRef={pw2Ref}
        isNew
        invalid={mismatch}
        enterKeyHint="next"
        disabled={busy}
        onBlur={() => setRepeatTouched(true)}
        onEnter={() => currentRef.current?.focus()}
      />
      {mismatch && (
        <small class="error" role="alert">
          As senhas não conferem.
        </small>
      )}
      <p class="muted">{SAVE_PASSWORD_HINT}</p>
      {canChangeKey && (
        <div class="stack">
          <label class="field field--check">
            <input type="checkbox" checked={changeKey} disabled={busy} onChange={(e) => setChangeKey(e.currentTarget.checked)} />
            Trocar também a chave
          </label>
          <p class="muted">Troca a chave dos dados. Senha antiga e backups antigos não abrem dados novos. Pode demorar.</p>
        </div>
      )}
      {admin && !only && (
        <p class="warning">
          A chave dos dados continua a mesma. Quem viu a senha antiga e copiou o aparelho ainda abre essa cópia. Se a senha vazou, avise o outro administrador; a saída de administrador ainda não está disponível.
        </p>
      )}
      {admin && only && syncing && (
        <p class="warning">Com sincronização ligada, a chave dos dados não muda aqui. Se a senha vazou, troque a chave do condomínio em Ajustes.</p>
      )}
      <ProgressStatus text={progress} busy={busy} />
      {!admin && <p class="muted">Depois de digitar, você entrega o celular ao síndico, que confirma a troca.</p>}
      <ConfirmWithPin
        session={session}
        label={admin ? 'Trocar senha' : 'Continuar'}
        ariaLabel="Senha atual para trocar a senha"
        fieldLabel="Senha atual"
        disabled={!pw || !pw2 || busy}
        selfChecking={admin}
        validate={validate}
        inputRef={currentRef}
        onConfirmed={async (currentPw) => {
          if (!admin) {
            if (samePassword(pw, currentPw)) {
              pwRef.current?.focus();
              throw new UserError('A senha nova precisa ser diferente da atual.');
            }
            setCurrent(currentPw);
            return;
          }
          setBusy(true);
          try {
            await session.changeOwnPassword(currentPw, pw, { changeKey: canChangeKey && changeKey, onProgress: setProgress });
          } catch (e) {
            if (alive.current) {
              setBusy(false);
              setProgress('');
            }
            throw e;
          }
          finish(PASSWORD_CHANGED_TEXT);
        }}
      />
      {current !== null && (
        <Approval
          session={session}
          current={current}
          next={pw}
          onCancel={() => {
            setCurrent(null);
            notify(APPROVAL_CANCELLED_TEXT);
          }}
          onDone={() => {
            setCurrent(null);
            finish(PASSWORD_CHANGED_BY_APPROVER_TEXT);
          }}
        />
      )}
    </div>
  );
}

/** Tela cheia para o síndico: só o que ele precisa. Nada da senha do porteiro aparece; nada do síndico volta ao porteiro. */
function Approval({ session, current, next, onCancel, onDone }: { session: Session; current: string; next: string; onCancel: () => void; onDone: () => void }) {
  const userRef = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const [user, setUser] = useState('');
  const [pw, setPw] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    userRef.current?.focus(); // depois do showModal do HandoverDialog
  }, []);

  const submit = async () => {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await session.changeOwnPassword(current, next, { approver: { username: user, password: pw }, onProgress: setProgress });
    } catch (e) {
      setBusy(false);
      setProgress('');
      setPw('');
      setError(e instanceof UserError ? e.message : 'Não foi possível trocar a senha. Nada foi alterado. Tente de novo.');
      if (!(e instanceof UserError)) console.error(e instanceof Error ? e.name : typeof e); // só o nome do erro
      setTimeout(() => pwRef.current?.focus(), 0); // o campo volta a ficar habilitado no próximo desenho
      return;
    }
    onDone();
  };

  return (
    <HandoverDialog
      title="Entregue o celular ao síndico para confirmar"
      testId="confirmar-sindico"
      busy={busy}
      error={error}
      progress={progress}
      describedBy="aprovar-texto"
      onCancel={onCancel}
      submit={{ label: 'Confirmar troca', disabled: busy || !user || !pw, onClick: () => void submit() }}
    >
      <p id="aprovar-texto">
        Troca de senha de {session.operator}. Síndico ou subsíndico: digite seu usuário e sua senha para confirmar.
      </p>
      <UsernameField label="Usuário do síndico" value={user} onInput={setUser} inputRef={userRef} disabled={busy} onEnter={() => pwRef.current?.focus()} />
      <PasswordField label="Senha do síndico" value={pw} onInput={setPw} inputRef={pwRef} enterKeyHint="go" disabled={busy} onEnter={() => void submit()} />
    </HandoverDialog>
  );
}
