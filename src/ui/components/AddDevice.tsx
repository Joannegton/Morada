import { useEffect, useRef, useState } from 'preact/hooks';
import { SyncAbortedError } from '../../errors';
import type { SyncController } from '../../db/sync-controller';
import { ALREADY_CONFIRMED_TEXT, LOCKED_TEXT, MISMATCH_TEXT, type HostState, type PairingHost } from '../../db/sync-pair-host';
import type { Session } from '../../db/session';
import { AsyncButton, useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { QrCode } from './QrCode';

const POLL_MS = 2_500;

/** Texto contra engenharia social (docs/arquitetura-sync.md, 3.5, passo 4). */
export const SOCIAL_ENGINEERING_TEXT =
  'Digite só o código que aparece no aparelho novo que está na sua mão. Ninguém da administração pede este código por telefone ou mensagem.';

/** O QR contém o segredo do pareamento: quem o tiver entra no condomínio enquanto ele valer. */
export const QR_SECRET_WARNING = 'Não envie nem fotografe este QR. Quem tiver o QR pode entrar no condomínio.';

const clock = (ms: number): string => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

type Kind = 'ok' | 'warn' | 'error';

/** Identificador curto do condomínio deste aparelho (`AB12-CD34`), para o porteiro comparar com o do aparelho novo. */
export function useCondoLabel(sync: SyncController, enabled = true): string | null {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    sync.condoLabel().then(
      (l) => alive && setLabel(l),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [sync, enabled]);
  return label;
}

/** Ajustes > Sincronização > Adicionar aparelho (lado A): QR, status, código de 6 dígitos digitado aqui e "Não fui eu". */
export function AddDevice({ session, sync }: { session: Session; sync: SyncController }) {
  const notify = useNotify();
  const [host, setHost] = useState<PairingHost | null>(null);
  const label = useCondoLabel(sync);

  if (host) {
    return (
      <PairingPanel
        host={host}
        onClose={(message, kind) => {
          setHost(null);
          if (message) notify(message, kind);
        }}
      />
    );
  }
  return (
    <div class="stack" data-testid="add-device">
      <h4>Adicionar aparelho</h4>
      <p class="muted">Mostra um QR para o aparelho novo ler. Vale 5 minutos. Se o aparelho novo já tiver dados, eles são juntados aos do condomínio.</p>
      {label && <p class="muted">Condomínio {label}</p>}
      <ConfirmWithPin
        session={session}
        label="Adicionar aparelho"
        ariaLabel="Senha para adicionar um aparelho"
        selfChecking
        onConfirmed={async (pin) => {
          setHost(await sync.pair(pin));
        }}
      />
    </div>
  );
}

function PairingPanel({ host, onClose }: { host: PairingHost; onClose: (message?: string, kind?: Kind) => void }) {
  const [state, setState] = useState<HostState>('waiting');
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [showText, setShowText] = useState(false);
  const finished = useRef(false);

  /** Idempotente: o primeiro fim vale (poll e botão podem terminar quase juntos). */
  const finish = (message: string, kind?: Kind): void => {
    if (finished.current) return;
    finished.current = true;
    onClose(message, kind);
  };

  useEffect(() => {
    let alive = true;
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || finished.current) return;
      if (Date.now() > host.expiresAt) {
        host.abandon();
        finish('O pareamento venceu. Gere outro QR.', 'error');
        return;
      }
      busy = true;
      try {
        const s = await host.poll();
        if (!alive) return;
        setState(s);
        setCanRetry(host.canRetry());
        if (s === 'confirmed') finish('Aparelho adicionado.');
        else if (s === 'expired') finish('O pareamento venceu. Gere outro QR.', 'error');
      } catch (e) {
        if (e instanceof SyncAbortedError) {
          alive = false; // bloqueou: a tela vai sair
          clearInterval(timer);
        }
        // outras falhas são de rede: tenta de novo no próximo ciclo
      } finally {
        busy = false;
      }
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
      // Saiu da tela sem terminar: cancela (e, se alguém já reivindicou, revoga). Melhor esforço.
      if (!finished.current) host.abandon();
    };
  }, [host]);

  const confirm = async () => {
    setError('');
    try {
      const r = await host.confirm(typed);
      setTyped('');
      if (r.ok) return finish('Aparelho adicionado.');
      if (r.reason === 'locked') return finish(LOCKED_TEXT, 'error');
      if (r.reason === 'already-confirmed') return finish(ALREADY_CONFIRMED_TEXT, 'warn');
      setError(MISMATCH_TEXT);
    } catch (e) {
      setCanRetry(host.canRetry());
      throw e;
    }
  };

  const retry = async () => {
    setError('');
    try {
      await host.retryConfirm();
      finish('Aparelho adicionado.');
    } catch (e) {
      setCanRetry(host.canRetry());
      throw e;
    }
  };

  const reject = async () => {
    await host.reject();
    finish('Pareamento cancelado.', 'warn');
  };

  return (
    <div class="stack" data-testid="add-device">
      <h4>Adicionar aparelho</h4>
      <p class="muted" data-testid="pair-condo-label">
        Condomínio {host.condoLabel}. O aparelho novo mostra o mesmo identificador.
      </p>
      {state === 'waiting' ? (
        <>
          <p>No aparelho novo, toque em Entrar num condomínio e leia este QR. Vale até {clock(host.expiresAt)}.</p>
          <p class="warning">{QR_SECRET_WARNING}</p>
          <QrCode text={host.qr} label="QR para adicionar um aparelho" />
          <details open={showText} onToggle={(e) => setShowText(e.currentTarget.open)}>
            <summary>Sem câmera? Mostrar o texto do QR</summary>
            {showText && (
              <code class="qr-text" data-testid="pair-qr-text">
                {host.qr}
              </code>
            )}
          </details>
          <p class="muted" data-testid="pair-status">
            Aguardando o aparelho novo…
          </p>
          <AsyncButton class="btn" onClick={reject}>
            Cancelar
          </AsyncButton>
        </>
      ) : (
        <>
          <p data-testid="pair-status">
            <strong>Um aparelho novo quer entrar.</strong>
          </p>
          <p class="warning">{SOCIAL_ENGINEERING_TEXT}</p>
          <form class="stack" onSubmit={(e) => e.preventDefault()}>
            <input
              type="text"
              inputMode="numeric"
              maxLength={7}
              autoComplete="off"
              class="pin"
              placeholder="Código do aparelho novo"
              aria-label="Código do aparelho novo"
              value={typed}
              onInput={(e) => setTyped(e.currentTarget.value.replace(/[^\d ]/g, ''))}
            />
            {error && (
              <p class="error" role="alert">
                {error}
              </p>
            )}
            <AsyncButton type="submit" class="btn btn--primary" onClick={confirm} disabled={typed.replace(/\D/g, '').length !== 6}>
              Confirmar
            </AsyncButton>
          </form>
          {canRetry && (
            <AsyncButton class="btn" onClick={retry}>
              Tentar de novo
            </AsyncButton>
          )}
          <AsyncButton class="btn btn--danger" onClick={reject}>
            Não fui eu
          </AsyncButton>
        </>
      )}
    </div>
  );
}
