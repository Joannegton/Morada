import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { activity, hidden, logout, me as fetchMe, ROLE_LABEL, type Me } from '../api/auth';
import { ApiError, errorText, NO_CONNECTION, setSessionHandlers } from '../api/client';
import { cleanLegacyDevice, purgeShellCaches } from '../api/device-cleanup';
import { ensureCurrentServiceWorker } from '../api/sw-guard';
import { BACKGROUND_GRACE_MS, shouldEndAfterBackground, shouldSendActivity, unauthorizedNotice } from '../domain/session-guard';
import { useAccount } from './AccountGate';
import { CreatePassword } from './screens/CreatePassword';
import { Entry } from './screens/Entry';
import { Portaria } from './screens/Portaria';

type Phase =
  | { name: 'loading' }
  | { name: 'offline'; message: string }
  | { name: 'stuck' }
  | { name: 'entry'; notice: string }
  | { name: 'new-password'; me: Me }
  | { name: 'ready'; me: Me };

const BACKGROUND_ENDED = 'Você saiu do app por mais de 1 minuto. Entre de novo.';
const NOT_LEFT = 'Sem conexão. Você ainda não saiu.';

/**
 * Marca (sem dado pessoal) de que a página foi fechada ou recarregada com sessão aberta. O logout keepalive do pagehide pode
 * chegar depois do primeiro `/auth/me` da página nova; com a marca, o boot confirma o logout ANTES de perguntar quem é.
 * Some sozinha ao fechar a aba e é apagada no boot (a limpeza do aparelho também limpa o sessionStorage).
 */
const CLOSED_FLAG = 'portaria:fechada';

function setClosedFlag(on: boolean): void {
  try {
    if (on) sessionStorage.setItem(CLOSED_FLAG, '1');
    else sessionStorage.removeItem(CLOSED_FLAG);
  } catch {
    // sem sessionStorage
  }
}

/** Nome do cache do shell do SW atual (o SW diz no ping); usado para limpar restos antes de recarregar. */
let shellCache: string | null = null;

export function ClientApp() {
  const [phase, setPhase] = useState<Phase>({ name: 'loading' });
  const [leaveError, setLeaveError] = useState('');
  const account = useAccount(phase.name === 'ready' ? phase.me : null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // Logout de bloqueio (60 s) que o servidor ainda não confirmou: tenta de novo quando a rede voltar.
  const logoutPending = useRef(false);

  /** Logout de bloqueio: a marca e o pendente ficam até o servidor confirmar (inclusive nas novas tentativas). */
  const confirmLogout = useCallback(async (markFirst = false) => {
    if (markFirst) setClosedFlag(true);
    const ok = await logout();
    logoutPending.current = !ok;
    setClosedFlag(!ok);
  }, []);

  const boot = useCallback(async () => {
    setPhase({ name: 'loading' });
    let closed = false;
    try {
      closed = sessionStorage.getItem(CLOSED_FLAG) === '1';
    } catch {
      // sem sessionStorage
    }
    const guard = await ensureCurrentServiceWorker(); // antes de QUALQUER chamada à API (S1)
    if (guard.status === 'reload') return;
    if (guard.status === 'stuck') return setPhase({ name: 'stuck' }); // SW antigo teimoso: nada de API
    shellCache = guard.cache;
    await cleanLegacyDevice(guard.cache);
    if (closed) {
      // Recarregou ou voltou depois de fechar: encerra de vez a sessão antiga e pede a senha. A marca (a limpeza acabou de
      // apagá-la) só sai quando o servidor CONFIRMAR o logout; sem rede, vale também para o próximo carregamento.
      await confirmLogout(true);
      setPhase({ name: 'entry', notice: '' });
      return;
    }
    try {
      const me = await fetchMe();
      setPhase(me.mustChangePassword ? { name: 'new-password', me } : { name: 'ready', me });
    } catch (e) {
      // Sem sessão não é falha: vai à entrada. Sem rede, tela própria com "Tentar de novo".
      if (e instanceof ApiError && e.status === 401) setPhase((p) => (p.name === 'loading' ? { name: 'entry', notice: '' } : p));
      else setPhase((p) => (p.name === 'loading' ? { name: 'offline', message: errorText(e) } : p));
    }
  }, []);

  /** Sair de vez (S14): confirma o logout no servidor (que manda Clear-Site-Data) e recarrega no lugar da página. */
  const leave = useCallback(async () => {
    setLeaveError('');
    if (!(await logout())) {
      setLeaveError(NOT_LEFT);
      return;
    }
    await purgeShellCaches(shellCache); // Clear-Site-Data "cache" não limpa o Cache Storage
    location.replace('./');
  }, []);

  const endByBackground = useCallback(() => {
    setPhase({ name: 'entry', notice: BACKGROUND_ENDED }); // some com os dados da tela antes de qualquer rede
    setClosedFlag(true);
    void confirmLogout();
  }, [confirmLogout]);

  // 401 (inatividade, 12 h, derrubada) volta à entrada; 403 troque_a_senha leva a "Crie sua senha".
  useEffect(
    () =>
      setSessionHandlers({
        unauthorized: () =>
          setPhase((p) => {
            const notice = unauthorizedNotice(p.name);
            return notice === null ? p : { name: 'entry', notice };
          }),
        mustChangePassword: () => {
          fetchMe().then(
            (me) => setPhase({ name: 'new-password', me }),
            () => {},
          );
        },
      }),
    [],
  );

  useEffect(() => {
    void boot();
  }, [boot]);

  // Na entrada com logout de bloqueio pendente: tenta de novo quando a rede voltar ou a tela reaparecer.
  useEffect(() => {
    if (phase.name !== 'entry') return;
    const retry = () => {
      if (!logoutPending.current) return;
      void confirmLogout();
    };
    retry();
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [phase.name, confirmLogout]);

  const signedIn = phase.name === 'ready' || phase.name === 'new-password';

  // Interação renova a inatividade (no máximo 1 a cada 30 s, S3). Mais de 60 s em segundo plano pede a senha de novo (S21);
  // o bloqueio vive só na memória, então fechar ou recarregar a página também encerra a sessão (logout keepalive no pagehide).
  useEffect(() => {
    if (!signedIn) return;
    let lastSent: number | null = null;
    // Pedido de 'tela oculta' em voo: a atividade que limpa a marca só sai depois dele (senão o hidden, atrasado, chegaria por último
    // e a marca sobreviveria à volta).
    let hiddenReq: Promise<void> | null = null;
    const sendActivity = () => {
      void (hiddenReq ?? Promise.resolve()).finally(() => activity());
    };
    let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = () => {
      if (hiddenTimer !== undefined) clearTimeout(hiddenTimer);
      hiddenTimer = undefined;
    };
    const touch = () => {
      const now = Date.now();
      if (!shouldSendActivity(lastSent, now)) return;
      lastSent = now;
      sendActivity();
    };
    const keydown = (e: KeyboardEvent) => {
      if (!e.repeat) touch();
    };
    const markHidden = () => {
      if (hiddenAt === null) hiddenReq = hidden(); // o servidor marca o início (cobre o app morto pelo sistema)
      hiddenAt ??= Date.now();
      // Com a aba oculta o navegador pode congelar a página: o timer encerra a sessão mesmo sem voltar a ela.
      hiddenTimer ??= setTimeout(() => {
        hiddenTimer = undefined;
        hiddenAt = null;
        endByBackground();
      }, BACKGROUND_GRACE_MS + 500);
    };
    const returned = () => {
      if (shouldEndAfterBackground(hiddenAt, Date.now())) {
        clearTimer();
        hiddenAt = null;
        return endByBackground();
      }
      if (document.visibilityState !== 'hidden') {
        // Voltou dentro do prazo: interação de fato; limpa a marca do servidor (fora do throttle de 30 s).
        if (hiddenAt !== null) {
          lastSent = Date.now(); // fora do throttle: é a volta à tela
          sendActivity();
        }
        hiddenAt = null;
        clearTimer();
      }
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? markHidden() : returned());
    const onPageHide = (e: PageTransitionEvent) => {
      if (e.persisted) markHidden(); // bfcache: pode voltar; o `pageshow` confere o tempo
      else {
        // fechar ou recarregar: sempre pede a senha de novo
        try {
          sessionStorage.setItem(CLOSED_FLAG, '1');
        } catch {
          // sem sessionStorage
        }
        void logout(true);
      }
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) returned();
    };
    window.addEventListener('pointerdown', touch, { passive: true });
    window.addEventListener('keydown', keydown);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      clearTimer();
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', keydown);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [signedIn, endByBackground]);

  switch (phase.name) {
    case 'loading':
      return <main class="auth">Carregando…</main>;
    case 'stuck':
      return (
        <main class="auth">
          <p class="error" role="alert">
            Feche e abra o app de novo.
          </p>
        </main>
      );
    case 'offline':
      return (
        <main class="auth">
          <p class="error" role="alert">
            {phase.message === NO_CONNECTION ? 'Sem conexão.' : phase.message}
          </p>
          <button type="button" class="btn btn--primary" onClick={() => void boot()}>
            Tentar de novo
          </button>
        </main>
      );
    case 'entry':
      return <Entry notice={phase.notice} onDone={(me) => setPhase(me.mustChangePassword ? { name: 'new-password', me } : { name: 'ready', me })} />;
    case 'new-password':
      return (
        <>
          <CreatePassword me={phase.me} onDone={(me) => setPhase({ name: 'ready', me })} onExit={() => void leave()} />
          {leaveError && (
            <p class="error center" role="alert">
              {leaveError}
            </p>
          )}
        </>
      );
    case 'ready':
      return (
        <div class="app">
          <header class="topbar">
            <span data-testid="chip">
              {phase.me.user.name} · {ROLE_LABEL[phase.me.user.role]}
            </span>
            {account.button}
            <button type="button" class="btn btn--ghost btn--small" onClick={() => void leave()}>
              Trocar de pessoa
            </button>
          </header>
          <main class="content">
            <h1 class="sr-only">Na portaria</h1>
            {leaveError && (
              <p class="error" role="alert">
                {leaveError}
              </p>
            )}
            {account.view ?? <Portaria />}
          </main>
        </div>
      );
  }
}
