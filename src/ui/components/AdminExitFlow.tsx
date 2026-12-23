import { useEffect, useRef, useState } from 'preact/hooks';
import { WrongPinError } from '../../crypto/vault';
import type { Session } from '../../db/session';
import { AdminExitPasswordError, type AdminExitPlan } from '../../db/staff-locks';
import { samePassword } from '../../domain/password';
import type { StaffRecord } from '../../domain/staff';
import { UserError } from '../../errors';
import { useNotify } from '../common';
import { setEntryNotice } from '../entry-notice';
import { ConfirmWithPin } from './ConfirmWithPin';
import { HandoverDialog } from './HandoverDialog';
import { ProgressStatus } from './KeyChangeOption';
import { PasswordField, SAVE_PASSWORD_HINT } from './LoginFields';
import { useNewPasswordPair } from './useNewPasswordPair';

type Secret = { current: string; next: string };
type After = 'demote' | 'remove';

const OLD_COPY_TEXT = 'Quem saiu pode ter uma cópia dos dados deste aparelho. Os dados passam a usar uma chave nova, mas a cópia antiga não some.';
const SYNC_TEXT = 'Repita isso em cada aparelho sincronizado. Depois troque a chave do condomínio em Ajustes.';
const FORGET_TEXT = 'Esqueça a senha antiga. Se ela abrir o app, chame o síndico.';
const NO_UNDO_TEXT = 'Isso não pode ser desfeito.';
const RESTART_TEXT = 'Cancelar volta ao começo. As senhas digitadas serão apagadas.';

/** Aviso dos que perdem a senha (porteiros e/ou a senha da portaria), com o peso que a perda tem. */
function losesWarning(plan: AdminExitPlan): string | null {
  const people = plan.loses.length > 0;
  if (people && plan.sharedLoses) return 'Todos os porteiros ficam sem senha, e a senha da portaria também. Você vai criar uma senha nova para cada um depois.';
  if (people) return 'Todos os porteiros ficam sem senha. Você vai criar uma senha nova para cada um depois.';
  if (plan.sharedLoses) return 'A senha da portaria sai. Cada pessoa vai precisar de uma senha própria, que você cria depois.';
  return null;
}

/** Mensagem de erro com foco e rolagem (o leitor de tela anuncia e a pessoa vê, mesmo com o teclado aberto). */
function FocusedError({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!text) return;
    ref.current?.focus();
    ref.current?.scrollIntoView?.({ block: 'center' });
  }, [text]);
  if (!text) return null;
  return (
    <p ref={ref} class="error" role="alert" tabIndex={-1}>
      {text}
    </p>
  );
}

/** "Senha nova" e "Repita" de um administrador que fica, com as mensagens ao vivo. `onValid` recebe a senha nova ou null. */
function NewPair({ person, current, onValid, disabled, onEnter, firstRef }: { person: StaffRecord; current?: string; firstRef?: { current: HTMLInputElement | null }; onValid: (next: string | null) => void; disabled?: boolean; onEnter?: () => void }) {
  const pair = useNewPasswordPair(true, person.username);
  const againRef = useRef<HTMLInputElement>(null);
  const same = !!current && !!pair.pw && samePassword(pair.pw, current);
  const ok = !!pair.pw && pair.pw === pair.pw2 && !pair.problem && !same;
  const next = ok ? pair.pw : null;
  const report = useRef(onValid);
  report.current = onValid;
  useEffect(() => {
    report.current(next);
  }, [next]);
  return (
    <>
      <p class="muted">Mínimo de 12 caracteres para a senha nova. Frase longa também vale.</p>
      <PasswordField label="Senha nova" value={pair.pw} onInput={pair.setPw} inputRef={firstRef} isNew disabled={disabled} enterKeyHint="next" onEnter={() => againRef.current?.focus()} />
      <p class="muted" role="status" aria-live="polite">
        {pair.pw && pair.length < pair.min ? `Faltam ${pair.min - pair.length} caracteres.` : ''}
      </p>
      <PasswordField label="Repita a senha nova" value={pair.pw2} onInput={pair.setPw2} inputRef={againRef} isNew invalid={pair.mismatch} disabled={disabled} enterKeyHint="go" onBlur={() => pair.setRepeatTouched(true)} onEnter={onEnter} />
      {pair.mismatch && (
        <small class="error" role="alert">
          As senhas não conferem.
        </small>
      )}
      {!pair.mismatch && pair.problem && (
        <small class="error" role="status">
          {pair.problem}
        </small>
      )}
      {!pair.problem && same && (
        <small class="error" role="status">
          A senha nova precisa ser diferente da atual.
        </small>
      )}
      <p class="muted">{SAVE_PASSWORD_HINT}</p>
    </>
  );
}

/**
 * "Tirar acesso de administrador" (ID-058f). Mostra quem perde o quê e pede rebaixar ou remover. Quem inicia confere a própria senha
 * ANTES de passar o celular (conferência contada, como no 058e), e cada outro administrador que fica digita a senha atual e uma nova na
 * tela cheia "entregue o celular", uma por vez. Nada mais é conferido nem gravado antes do último; as senhas ficam só em memória. Erro de
 * senha, cancelamento ou falha recomeçam do começo e apagam o que foi digitado. Quem sai não precisa estar presente. Ao fim o app bloqueia.
 */
export function AdminExitFlow({ session, person, onCancel, onLock }: { session: Session; person: StaffRecord; onCancel: () => void; onLock: () => void }) {
  const notify = useNotify();
  const [plan, setPlan] = useState<AdminExitPlan | null>(null);
  const [loadError, setLoadError] = useState('');
  const [after, setAfter] = useState<After>('demote');
  const [mine, setMine] = useState<string | null>(null); // senha nova válida do iniciador
  const [collected, setCollected] = useState<Record<string, Secret>>({});
  const [step, setStep] = useState(0); // 0 = tela do iniciador; i>0 = i-ésimo outro administrador
  const [attempt, setAttempt] = useState(0); // muda a cada recomeço: remonta os campos (senhas apagadas)
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const running = useRef(false);
  const minePw = useRef(''); // senha atual do iniciador, só em memória até o fim
  useEffect(() => {
    alive.current = true;
    session.adminExitPlan(person.id).then(
      (p) => alive.current && setPlan(p),
      (e) => alive.current && setLoadError(e instanceof UserError ? e.message : 'Não foi possível ler a situação. Nada foi alterado.'),
    );
    return () => {
      alive.current = false;
    };
  }, [session, person.id]);

  if (loadError) {
    return (
      <div class="stack" role="group" aria-label="Tirar acesso de administrador">
        <p class="error" role="alert">
          {loadError}
        </p>
        <button type="button" class="btn" onClick={onCancel}>
          Fechar
        </button>
      </div>
    );
  }
  if (!plan) {
    return (
      <div class="stack">
        <p class="muted" role="status">
          Lendo…
        </p>
        <button type="button" class="btn" onClick={onCancel}>
          Cancelar
        </button>
      </div>
    );
  }

  const others = plan.stays.filter((s) => s.id !== session.staffId);
  const myPerson = plan.stays.find((s) => s.id === session.staffId);
  if (!myPerson) {
    return (
      <div class="stack" role="group" aria-label="Tirar acesso de administrador">
        <p class="error" role="alert">
          Não foi possível identificar o seu usuário. Entre de novo e tente outra vez.
        </p>
        <button type="button" class="btn" onClick={onCancel}>
          Fechar
        </button>
      </div>
    );
  }
  const total = plan.stays.length;

  const restart = (text: string, fromHandover = false) => {
    setCollected({});
    minePw.current = '';
    setMine(null);
    setStep(0);
    setAttempt((n) => n + 1);
    setError(fromHandover ? `Devolva o celular a ${myPerson.name}. ${text}` : text);
  };

  const finalText = () => {
    const base = after === 'demote' ? `Acesso de administrador de ${person.name} retirado. Entre com a senha nova.` : `${person.name} saiu da equipe. Entre com a senha nova.`;
    return plan.loses.length > 0 || plan.sharedLoses ? `${base} Os porteiros estão sem senha. Entre e crie uma senha nova para cada um em Equipe.` : base;
  };

  const run = async (current: string, next: string, secrets: Record<string, Secret>) => {
    if (running.current) return; // clique duplo
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await session.adminExit({
        leavingId: person.id,
        after,
        admins: plan.stays.map((s) => {
          const x: Secret | undefined = s.id === session.staffId ? { current, next } : secrets[s.id];
          if (!x) throw new UserError('Faltou a senha de um administrador. Comece de novo.');
          return { staffId: s.id, current: x.current, next: x.next };
        }),
        onProgress: setProgress,
      });
    } catch (e) {
      running.current = false;
      if (!alive.current) return;
      setBusy(false);
      setProgress('');
      let text: string;
      if (e instanceof AdminExitPasswordError) text = `${e.message} Nada foi alterado. Cada administrador precisa digitar de novo.`;
      else if (e instanceof WrongPinError) text = 'A senha atual não confere. Nada foi alterado. Cada administrador precisa digitar de novo.';
      else if (e instanceof UserError) text = e.message;
      else {
        text = 'Não foi possível tirar o acesso. Nada foi alterado. Tente de novo.';
        console.error(e instanceof Error ? e.name : typeof e); // só o nome do erro
      }
      return restart(text, others.length > 0);
    }
    const text = finalText();
    setEntryNotice(text);
    notify('Acesso retirado.');
    onLock();
  };

  const keyText = plan.syncing ? SYNC_TEXT : OLD_COPY_TEXT;
  const warning = losesWarning(plan);

  if (step > 0) {
    const who = others[step - 1];
    if (!who) {
      queueMicrotask(() => restart('Não foi possível continuar. Comece de novo.')); // nunca durante o desenho
      return null;
    }
    const last = step === others.length;
    return (
      <Handover
        key={who.id}
        person={who}
        starter={myPerson.name}
        leavingName={person.name}
        after={after}
        position={step + 1}
        total={total}
        last={last}
        warning={warning}
        busy={busy}
        progress={progress}
        onCancel={() => restart('Cancelado. Nada foi alterado.', true)}
        onSecret={(s) => {
          const all = { ...collected, [who.id]: s };
          setCollected(all);
          if (!last) setStep(step + 1);
          else if (mine !== null) void run(minePw.current, mine, all);
        }}
      />
    );
  }

  return (
    <div class="stack" role="group" aria-label={`Tirar acesso de administrador, ${person.name}`} aria-busy={busy} data-testid="saida-admin" key={attempt}>
      <FocusedError text={error} />
      <p>
        <strong>Tirar o acesso de {person.name}?</strong> {person.name} não precisa estar presente.
      </p>
      <div class="stack">
        <span id="saida-perdem">Perdem a senha neste aparelho:</span>
        <ul aria-labelledby="saida-perdem">
          <li>{person.name} (administrador)</li>
          {plan.loses.map((s) => (
            <li key={s.id}>{s.name}</li>
          ))}
          {plan.sharedLoses && <li>Senha da portaria</li>}
        </ul>
        {warning && (
          <p class="warning" data-testid="saida-aviso-porteiros">
            <strong>{warning}</strong>
          </p>
        )}
        <p class="muted">Ficam como administradores: {plan.stays.map((s) => s.name).join(', ')}. Cada um digita a senha atual e escolhe uma senha nova.</p>
      </div>
      <fieldset class="stack" disabled={busy}>
        <legend>Depois de tirar o acesso</legend>
        <label class="field field--check">
          <input type="radio" name="saida-depois" checked={after === 'demote'} onChange={() => setAfter('demote')} />
          Rebaixar para porteiro (continua na equipe, sem senha)
        </label>
        <label class="field field--check">
          <input type="radio" name="saida-depois" checked={after === 'remove'} onChange={() => setAfter('remove')} />
          Remover da equipe
        </label>
      </fieldset>
      <p class="warning">{keyText}</p>
      <p class="muted">{FORGET_TEXT}</p>
      <div class="stack">
        <strong>Sua senha, {myPerson.name}</strong>
        <p class="muted">Por segurança, quem fica como administrador troca a senha agora.</p>
        <NewPair person={myPerson} onValid={setMine} disabled={busy} />
      </div>
      <ProgressStatus text={progress} busy={busy} />
      <ConfirmWithPin
        session={session}
        label={others.length > 0 ? `Continuar (passo 1 de ${total})` : after === 'demote' ? `Rebaixar ${person.name}` : `Remover ${person.name} da equipe`}
        ariaLabel="Senha atual para tirar o acesso"
        fieldLabel="Senha atual (para confirmar)"
        buttonClass={others.length > 0 ? 'btn btn--primary' : 'btn btn--danger'}
        disabled={mine === null || busy}
        validate={() => (mine === null ? 'Escolha a senha nova e repita igual.' : null)}
        onConfirmed={async (pin) => {
          if (mine === null) return;
          if (samePassword(pin, mine)) throw new UserError('A senha nova precisa ser diferente da atual.');
          minePw.current = pin;
          setError('');
          if (others.length > 0) setStep(1);
          else await run(pin, mine, {});
        }}
      />
      <button type="button" class="btn" disabled={busy} onClick={onCancel}>
        Cancelar
      </button>
    </div>
  );
}

/** Tela cheia de cada outro administrador que fica: senha atual, senha nova e repetição. Nada é conferido aqui (só no último passo). */
function Handover({
  person,
  starter,
  leavingName,
  after,
  position,
  total,
  last,
  warning,
  busy,
  progress,
  onCancel,
  onSecret,
}: {
  person: StaffRecord;
  starter: string;
  leavingName: string;
  after: After;
  position: number;
  total: number;
  last: boolean;
  warning: string | null;
  busy: boolean;
  progress: string;
  onCancel: () => void;
  onSecret: (s: Secret) => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const firstRef = useRef<HTMLInputElement>(null);
  const ready = !!current && next !== null && !samePassword(current, next);
  return (
    <HandoverDialog
      title={`Entregue o celular a ${person.name}`}
      testId="saida-admin-entrega"
      busy={busy}
      error=""
      progress={progress}
      onCancel={onCancel}
      submit={{
        label: last ? `Tirar acesso de ${leavingName}` : 'Continuar',
        disabled: busy || !ready,
        onClick: () => ready && next !== null && onSecret({ current, next }),
      }}
    >
      <p class="muted">
        Administrador {position} de {total}
      </p>
      <p>
        {starter} pediu para tirar o acesso de {leavingName}. Por segurança, quem fica como administrador troca a senha agora. Só {person.name} deve saber as senhas.
      </p>
      <p class="muted">{after === 'demote' ? `${leavingName} vira porteiro.` : `${leavingName} será removido da equipe.`}</p>
      <PasswordField label="Senha atual" value={current} onInput={setCurrent} disabled={busy} enterKeyHint="next" onEnter={() => firstRef.current?.focus()} />
      <NewPair person={person} current={current} onValid={setNext} disabled={busy} firstRef={firstRef} />
      {last && (
        <>
          {warning && (
            <p class="warning">
              <strong>{warning}</strong>
            </p>
          )}
          <p class="warning">{NO_UNDO_TEXT}</p>
        </>
      )}
      <p class="muted">{RESTART_TEXT}</p>
    </HandoverDialog>
  );
}
