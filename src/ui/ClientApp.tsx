import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { activity, hidden, logout, me as fetchMe, ROLE_LABEL, type Me } from '../api/auth';
import { ApiError, errorText, NO_CONNECTION, setSessionHandlers } from '../api/client';
import { cleanLegacyDevice, purgeShellCaches } from '../api/device-cleanup';
import { ensureCurrentServiceWorker } from '../api/sw-guard';
import { readInviteFragment, withoutFragment } from '../domain/invite-link';
import { BACKGROUND_GRACE_MS, shouldEndAfterBackground, shouldSendActivity, unauthorizedNotice, usesBackgroundGuard } from '../domain/session-guard';
import { useAccount } from './AccountGate';
import { CreatePassword } from './screens/CreatePassword';
import { ToastProvider } from './kit';
import { useLazy } from './lazy';
import { Entry } from './screens/Entry';
import { Historico } from './screens/Historico';
import { Portaria } from './screens/Portaria';
import { Receber } from './screens/Receber';
import { Retirar, type PickupTarget } from './screens/Retirar';
import { can, type Role } from '../../shared/domain/permissions.ts';

type Phase =
  | { name: 'loading' }
  | { name: 'offline'; message: string }
  | { name: 'stuck' }
  | { name: 'entry'; notice: string }
  | { name: 'redeem' }
  | { name: 'new-password'; me: Me }
  | { name: 'ready'; me: Me };

type Tab = 'receber' | 'retirar' | 'portaria' | 'historico';

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'receber', label: 'Receber', icon: '📥' },
  { id: 'retirar', label: 'Retirar', icon: '✍️' },
  { id: 'portaria', label: 'Na portaria', icon: '📦' },
  { id: 'historico', label: 'Histórico', icon: '🔎' },
];

/** Abas que o papel pode usar (a tela só esconde; quem decide é o servidor). */
function tabsFor(role: Role): typeof TABS {
  return TABS.filter((t) => (t.id === 'receber' ? can(role, 'receber') : t.id === 'retirar' ? can(role, 'retirar') : t.id === 'historico' ? can(role, 'historico') : true));
}

/** Telas do dia a dia da portaria, com a barra de abas. Trocar de aba descarta o que estava na tela (nada fica guardado). */
function Main({ role }: { role: Role }) {
  const tabs = tabsFor(role);
  const [tab, setTab] = useState<Tab>('portaria');
  const [pickupTarget, setPickupTarget] = useState<PickupTarget | null>(null);
  return (
    <>
      <main class="content">
        <h1 class="sr-only">{TABS.find((t) => t.id === tab)?.label}</h1>
        {tab === 'receber' && <Receber role={role} />}
        {tab === 'retirar' && <Retirar key={JSON.stringify(pickupTarget)} role={role} initial={pickupTarget} />}
        {tab === 'portaria' && (
          <Portaria
            role={role}
            onPickup={(t) => {
              setPickupTarget(t);
              setTab('retirar');
            }}
          />
        )}
        {tab === 'historico' && <Historico role={role} />}
      </main>
      <nav class="tabbar" aria-label="Abas">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            class={`tabbar__item ${tab === t.id ? 'tabbar__item--active' : ''}`}
            aria-current={tab === t.id ? 'page' : undefined}
            onClick={() => {
              if (t.id === 'retirar') setPickupTarget(null);
              setTab(t.id);
            }}
          >
            <span aria-hidden="true">{t.icon}</span>
            {t.label}
          </button>
        ))}
      </nav>
    </>
  );
}

/** Telas do morador e do resgate: chunk à parte, só baixado por quem usa. */
function ResgateLoader(props: { code: string | null; onDone: (me: Me) => void; onEntry: () => void }) {
  const mod = useLazy(() => import('./screens/morador/Resgate'));
  return mod ? <mod.Resgate {...props} /> : <main class="auth">Carregando…</main>;
}
function MoradorLoader({ me }: { me: Me }) {
  const mod = useLazy(() => import('./screens/morador/MinhasEncomendas'));
  return mod ? <mod.MinhasEncomendas me={me} /> : <main class="content">Carregando…</main>;
}

const INVITE_LOST = 'Abra o link do convite de novo.';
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
  // Código do convite do link (`#convite=`): só na memória; a barra de endereço é limpa assim que o app abre. `undefined` = sem convite;
  // `null` = link malformado.
  const inviteRef = useRef<string | null | undefined>(undefined);
  const inviteRead = useRef(false);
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
    if (!inviteRead.current) {
      inviteRead.current = true;
      const frag = readInviteFragment(location.hash);
      if (frag.found) {
        inviteRef.current = frag.code;
        history.replaceState(null, '', withoutFragment(location.pathname, location.search));
      }
    }
    let closed = false;
    try {
      closed = sessionStorage.getItem(CLOSED_FLAG) === '1';
    } catch {
      // sem sessionStorage
    }
    const guard = await ensureCurrentServiceWorker(); // antes de QUALQUER chamada à API (S1)
    if (guard.status === 'reload') {
      // A página vai recarregar sem o fragmento: o código não é guardado em lugar nenhum, então o convite se perde. Avisa.
      if (inviteRef.current !== undefined) setPhase({ name: 'entry', notice: INVITE_LOST });
      return;
    }
    if (guard.status === 'stuck') return setPhase({ name: 'stuck' }); // SW antigo teimoso: nada de API
    shellCache = guard.cache;
    await cleanLegacyDevice(guard.cache);
    if (closed) {
      // Recarregou ou voltou depois de fechar: encerra de vez a sessão antiga e pede a senha. A marca (a limpeza acabou de
      // apagá-la) só sai quando o servidor CONFIRMAR o logout; sem rede, vale também para o próximo carregamento.
      await confirmLogout(true);
      setPhase(inviteRef.current !== undefined ? { name: 'redeem' } : { name: 'entry', notice: '' });
      return;
    }
    if (inviteRef.current !== undefined) {
      // Link de convite com alguém já logado neste aparelho: encerra a sessão antes (o resgate abre outra, do morador).
      await logout();
      return setPhase({ name: 'redeem' });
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
  const resident = (phase.name === 'ready' || phase.name === 'new-password') && !usesBackgroundGuard(phase.me.user.role);

  // Morador: a sessão dura 90 dias e não cai com a tela oculta nem ao fechar o app (D1). Só avisa o servidor da atividade (a inatividade
  // é de 30 dias): ao abrir e a cada volta à tela. Sem logout no pagehide e sem o prazo de 60 s.
  useEffect(() => {
    if (!resident) return;
    let last = Date.now();
    void activity();
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 30_000) return;
      last = Date.now();
      void activity();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [resident]);

  // Interação renova a inatividade (no máximo 1 a cada 30 s, S3). Mais de 60 s em segundo plano pede a senha de novo (S21);
  // o bloqueio vive só na memória, então fechar ou recarregar a página também encerra a sessão (logout keepalive no pagehide).
  useEffect(() => {
    if (!signedIn || resident) return;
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
  }, [signedIn, resident, endByBackground]);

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
    case 'redeem':
      return (
        <ResgateLoader
          code={inviteRef.current ?? null}
          onDone={(me) => {
            inviteRef.current = undefined;
            setPhase({ name: 'ready', me });
          }}
          onEntry={() => {
            inviteRef.current = undefined;
            setPhase({ name: 'entry', notice: '' });
          }}
        />
      );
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
              {phase.me.user.role === 'morador' ? 'Sair' : 'Trocar de pessoa'}
            </button>
          </header>
          {leaveError && (
            <p class="error" role="alert">
              {leaveError}
            </p>
          )}
          <ToastProvider>
            {account.view ?? (phase.me.user.role === 'morador' ? <MoradorLoader me={phase.me} /> : <Main role={phase.me.user.role} />)}
          </ToastProvider>
        </div>
      );
  }
}
