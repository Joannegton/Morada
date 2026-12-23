import { useEffect, useRef, useState } from 'preact/hooks';
import type { VaultKeys } from '../../crypto/vault';
import type { Db } from '../../db/database';
import type { Session } from '../../db/session';
import { EXPIRED_TEXT, startJoin, type JoinReceived } from '../../db/sync-join';
import { planRecoveryJoin, type RecoveryPlan } from '../../db/sync-recovery';
import { buildSyncOrigin, getSyncTransport, resumeSyncRequests } from '../../db/sync-transport';
import { formatConfirmationCode } from '../../domain/pairing-confirm';
import { SYNC_PIN_MESSAGE, syncPinProblem } from '../../domain/sync-pin';
import { AsyncButton, downloadBlob, handleError, fileStamp } from '../common';
import type { ComponentChildren } from 'preact';
import { ConfirmWithPin } from '../components/ConfirmWithPin';
import { PasswordField } from '../components/LoginFields';
import { NewCodePanel, RecoveryInput } from '../components/RecoveryCard';
import { Scanner } from '../components/Scanner';

export const QR_SOURCE_WARNING = 'Só leia o QR de um aparelho da portaria deste prédio, na sua frente. Nunca de foto, mensagem ou pedido por telefone.';
export const CODE_WARNING = 'Digite você mesmo no outro aparelho. Não diga este código por telefone ou mensagem.';
export const LABEL_HINT = 'Confira com o de outro aparelho que você já usa nesta portaria.';

export interface JoinExisting {
  session: Session;
  /** Fase 1 concluída: o aparelho já está no condomínio, só lendo. A revisão e o envio ficam em Ajustes. */
  onDone: () => void;
}

/** Em Ajustes (aparelho com dados) é uma seção; na tela inicial, a tela cheia. */
function Shell({ existing, children }: { existing: boolean; children: ComponentChildren }) {
  return existing ? <section class="screen stack">{children}</section> : <main class="auth">{children}</main>;
}

/**
 * Aparelho entrando num condomínio, em três telas: (1) ler o QR (na tela inicial também dá para colar o texto); (2) o
 * código de 6 dígitos para o porteiro digitar no outro aparelho, enquanto espera; (3) o identificador do condomínio,
 * para comparar com o de outro aparelho já conhecido, e só então o PIN de 8 ou mais dígitos. Nada é gravado até o PIN.
 *
 * Com `existing` (Ajustes > Entrar num condomínio, ID-038) o aparelho já tem cofre e dados: só câmera (sem colar texto),
 * a última tela pede o PIN atual, baixa o backup obrigatório e recifra tudo para o condomínio, SÓ LENDO. O envio dos
 * dados daqui é a revisão em Ajustes.
 */
export function Join({ db, onKey, onCancel, existing }: { db: Db; onKey?: (key: VaultKeys) => Promise<void>; onCancel: () => void; existing?: JoinExisting }) {
  const [qr, setQr] = useState('');
  const [camera, setCamera] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const [received, setReceived] = useState<JoinReceived | null>(null);
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const abort = useRef<AbortController | null>(null);
  /** Recifrando: não dá para cancelar nem o prazo desistir no meio (o commit confere os dois). */
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  /** Entrada com o código de recuperação (3.6): digitar o código, anotar o novo e só então o PIN. */
  const [codeMode, setCodeMode] = useState(false);
  const [recCode, setRecCode] = useState('');
  const [plan, setPlan] = useState<RecoveryPlan | null>(null);
  /** A entrada atual é por código de recuperação (o app avisa antes de fechar a página). */
  const [viaCode, setViaCode] = useState(false);

  useEffect(() => () => abort.current?.abort(), []);

  const start = async () => {
    setError('');
    const origin = buildSyncOrigin();
    const transport = getSyncTransport();
    if (!origin || !transport) return setError('Este app não tem sincronização.');
    resumeSyncRequests(); // um bloqueio anterior pode ter fechado o transporte
    const ctl = new AbortController();
    abort.current = ctl;
    let attempt;
    try {
      attempt = await startJoin(db, { transport, origin }, { qrText: qr, withData: existing !== undefined });
    } catch (e) {
      return setError(handleError(e));
    }
    setQr('');
    setCode(attempt.code);
    try {
      const r = await attempt.receive(ctl.signal);
      if (ctl.signal.aborted) return;
      setReceived(r);
    } catch (e) {
      if (ctl.signal.aborted) return; // cancelou: ignora o que chegou
      setCode(null);
      setError(handleError(e));
    }
  };

  const startRecovery = async () => {
    setError('');
    const origin = buildSyncOrigin();
    const transport = getSyncTransport();
    if (!origin || !transport) return setError('Este app não tem sincronização.');
    resumeSyncRequests();
    abort.current = new AbortController();
    try {
      const p = await planRecoveryJoin(db, { transport, origin }, { codeText: recCode, withData: existing !== undefined });
      setRecCode('');
      setViaCode(true);
      setPlan(p);
    } catch (e) {
      setError(handleError(e));
    }
  };

  const create = async () => {
    setError('');
    if (!received) return;
    if (pin !== pin2) return setError('As senhas não conferem.');
    const ctl = abort.current ?? new AbortController();
    let keys: VaultKeys;
    try {
      keys = await received.create(pin, ctl.signal);
    } catch (e) {
      if (ctl.signal.aborted) return;
      return setError(handleError(e));
    }
    if (ctl.signal.aborted) return;
    setPin('');
    setPin2('');
    try {
      await navigator.storage?.persist?.().catch(() => false);
      await onKey?.(keys);
    } catch (e) {
      console.error(e instanceof Error ? e.name : typeof e);
      setReceived(null);
      setCode(null);
      setError('Aparelho adicionado, mas não foi possível entrar. Feche e abra o app e use a senha nova.');
    }
  };

  // Prazo da tela do PIN: passou, descarta tudo e volta ao início com o aviso.
  useEffect(() => {
    if (!received) return;
    const t = setTimeout(() => {
      if (busyRef.current) return; // o prazo é conferido dentro da operação, antes do commit
      void received.discard();
      abort.current?.abort();
      setReceived(null);
      setCode(null);
      setPin('');
      setPin2('');
      setError(EXPIRED_TEXT);
    }, Math.max(0, received.expiresAt - Date.now()));
    return () => clearTimeout(t);
  }, [received]);

  // Entrada por código em andamento: fechar a página no meio deixaria o código usado e o novo perdido.
  useEffect(() => {
    if (!viaCode || (!plan && !received)) return;
    const warn = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [viaCode, plan, received]);

  const cancel = () => {
    abort.current?.abort();
    const r = received;
    plan?.abandon();
    setPlan(null);
    setViaCode(false);
    setCodeMode(false);
    setReceived(null);
    setCode(null);
    setPin('');
    setPin2('');
    void r?.discard(); // já confirmado no servidor: sai de lá
  };

  if (received && existing) {
    const { session } = existing;
    return (
      <Shell existing>
        <h1>Entrar num condomínio</h1>
        <p>
          Condomínio <strong data-testid="join-condo-label">{received.condoLabel}</strong>
        </p>
        <p class="warning">{LABEL_HINT} Se for outro, toque em Cancelar.</p>
        <p class="muted">
          Antes de entrar, o app baixa um backup deste aparelho. Depois de entrar, ele só lê os dados do condomínio. Você confere
          e só então escolhe enviar os dados daqui.
        </p>
        <p class="warning">Os ajustes do condomínio (prazo de retenção, bloqueio automático e lista de aptos) substituem os deste aparelho.</p>
        <ConfirmWithPin
          session={session}
          label="Baixar backup e entrar"
          ariaLabel="Senha atual para entrar no condomínio"
          selfChecking
          buttonClass="btn btn--primary"
          hint={(p) => (p.length > 0 && syncPinProblem(p) ? SYNC_PIN_MESSAGE + ' Cancele e troque a senha em Ajustes.' : null)}
          onConfirmed={async (pin) => {
            const ctl = abort.current ?? new AbortController();
            busyRef.current = true;
            setBusy(true);
            try {
              await received.joinWithData(session, {
                pin,
                signal: ctl.signal,
                // Só baixa: dentro da seção exclusiva da sessão não dá para gravar ajustes.
                saveBackup: async (backup) => downloadBlob(backup, `backup-portaria_${fileStamp()}.json`),
              });
            } finally {
              busyRef.current = false;
              setBusy(false);
            }
            existing.onDone();
          }}
        />
        <button type="button" class="btn" onClick={cancel} disabled={busy}>
          Cancelar
        </button>
      </Shell>
    );
  }

  if (received) {
    return (
      <Shell existing={false}>
        <h1>Entrar num condomínio</h1>
        <p>
          Condomínio <strong data-testid="join-condo-label">{received.condoLabel}</strong>
        </p>
        <p class="warning">{LABEL_HINT} Se for outro, toque em Cancelar.</p>
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <p class="muted" id="rule-hint">{SYNC_PIN_MESSAGE} Esta senha vale só neste aparelho. Evite datas e sequências.</p>
          <PasswordField label="Nova senha" value={pin} onInput={setPin} describedBy="rule-hint" autoFocus enterKeyHint="next" />
          <PasswordField label="Repita a senha" value={pin2} onInput={setPin2} describedBy="rule-hint" />
          {error && (
            <p class="error" role="alert">
              {error}
            </p>
          )}
          <AsyncButton type="submit" class="btn btn--primary" onClick={create} disabled={!pin || !pin2}>
            Criar senha e entrar
          </AsyncButton>
        </form>
        <button type="button" class="btn" onClick={cancel}>
          Cancelar
        </button>
      </Shell>
    );
  }

  if (plan) {
    return (
      <Shell existing={existing !== undefined}>
        <h1>Código novo</h1>
        <p>Anote o código novo antes de continuar. Só depois o código de recuperação usado é consumido e este aparelho entra.</p>
        {existing && <p class="warning">Não saia do app nesta tela: depois de 30 segundos em segundo plano o app bloqueia e você perde este código.</p>}
        <NewCodePanel
          code={plan.newCode}
          confirmLabel="Anotei, continuar"
          cancelWarning={() =>
            plan.claimed
              ? 'O código antigo já não vale. Use o código novo que você anotou.'
              : plan.attempted
                ? 'Se o código já foi usado, vale o novo que você anotou.'
                : 'O código de recuperação continua valendo. O código novo mostrado aqui é descartado.'
          }
          onCancel={cancel}
          onConfirm={async () => {
            const r = await plan.proceed();
            setPlan(null);
            setReceived(r);
          }}
        />
        <p class="muted">Não feche esta página até terminar a entrada.</p>
      </Shell>
    );
  }

  if (codeMode) {
    return (
      <Shell existing={existing !== undefined}>
        <h1>Código de recuperação</h1>
        <p>Digite o código guardado com o síndico. Ele vale uma vez: em seguida o app mostra um código novo para anotar.</p>
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <RecoveryInput value={recCode} onInput={setRecCode} label="Código de recuperação" />
          {error && (
            <p class="error" role="alert">
              {error}
            </p>
          )}
          <AsyncButton type="submit" class="btn btn--primary" onClick={startRecovery} disabled={recCode.replace(/-/g, '').length !== 28}>
            Usar o código
          </AsyncButton>
        </form>
        <button
          type="button"
          class="btn btn--ghost"
          onClick={() => {
            setCodeMode(false);
            setRecCode('');
            setError('');
          }}
        >
          Voltar
        </button>
      </Shell>
    );
  }

  if (code !== null) {
    return (
      <Shell existing={existing !== undefined}>
        <h1>Entrar num condomínio</h1>
        <p>No aparelho que mostrou o QR, digite este código:</p>
        <p class="join-code" data-testid="join-code">
          {formatConfirmationCode(code)}
        </p>
        <p class="warning">{CODE_WARNING}</p>
        <p class="muted" data-testid="join-status">
          Aguardando a confirmação… O QR vale 5 minutos.
        </p>
        <button type="button" class="btn" onClick={cancel}>
          Cancelar
        </button>
      </Shell>
    );
  }

  return (
    <Shell existing={existing !== undefined}>
      <h1>Entrar num condomínio</h1>
      <p>Num aparelho que já sincroniza, abra Ajustes e toque em Adicionar aparelho. Depois leia o QR aqui.</p>
      <p class="warning">{QR_SOURCE_WARNING}</p>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        {camera ? (
          <>
            <Scanner
              onScan={(text) => {
                setQr(text);
                setCamera(false);
              }}
            />
            <button type="button" class="btn" onClick={() => setCamera(false)}>
              Fechar a câmera
            </button>
          </>
        ) : (
          <button type="button" class="btn" onClick={() => setCamera(true)}>
            Ler o QR com a câmera
          </button>
        )}
        {existing ? (
          qr && <p class="muted">QR lido. Toque em Continuar.</p>
        ) : (
          <input
            type="text"
            value={qr}
            maxLength={256}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellcheck={false}
            placeholder="ou cole o texto do QR"
            aria-label="Texto do QR"
            onInput={(e) => setQr(e.currentTarget.value)}
            />
        )}
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <AsyncButton type="submit" class="btn btn--primary" onClick={start} disabled={!qr.trim()}>
          Continuar
        </AsyncButton>
      </form>
      <button
        type="button"
        class="btn"
        onClick={() => {
          setError('');
          setCodeMode(true);
        }}
      >
        Entrar com o código de recuperação
      </button>
      <button type="button" class="btn btn--ghost" onClick={onCancel}>
        Voltar
      </button>
    </Shell>
  );
}
