import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { shouldLockAfterBackground, shouldLockForInactivity } from '../domain/autolock';
import { browserCoordinator, type VaultChange } from '../db/coordination';
import { watchClose, type Db } from '../db/database';
import { readStoredHeader } from '../db/vault-header';
import { migrateVault } from '../db/migration';
import { Session } from '../db/session';
import { sessionSyncController } from '../db/sync-controller';
import { RotationUnreadableError } from '../db/sync-rotation';
import type { SyncController } from '../db/sync-controller';
import type { RotationRun } from '../db/sync-rotation';
import { applyPendingRenewal } from '../db/sync-setup';
import { resumeSyncRequests } from '../db/sync-transport';
import type { VaultKeys } from '../crypto/vault';
import { VaultChangedError } from '../errors';
import { errorMessage, ToastProvider, useNotify } from './common';
import { Operator, Setup, Unlock } from './screens/Auth';
import { History } from './screens/History';
import { Pending } from './screens/Pending';
import { Pickup, type PickupTarget } from './screens/Pickup';
import { Receive } from './screens/Receive';
import { RotationPending, RotationUnreadable } from './screens/RotationPending';
import { Settings } from './screens/Settings';

type Phase =
  | { name: 'loading' }
  | { name: 'setup' }
  | { name: 'locked' }
  | { name: 'rotation'; session: Session; run: RotationRun }
  | { name: 'rotation-unreadable'; session: Session; sync: SyncController }
  | { name: 'operator'; session: Session }
  | { name: 'ready'; session: Session }
  | { name: 'closed' }
  | { name: 'fatal'; message: string };

export function App({ db }: { db: Db }) {
  return (
    <ToastProvider>
      <Root db={db} />
    </ToastProvider>
  );
}

function Root({ db }: { db: Db }) {
  const [phase, setPhase] = useState<Phase>({ name: 'loading' });
  const notify = useNotify();
  // Turno só em memória (nada é gravado): definido ao escolher o porteiro, recomeça ao recarregar.
  const [shift, setShift] = useState({ operator: '', start: Date.now() });

  // Só o reset mais recente vale: um aviso de outra janela durante o carregamento refaz a leitura.
  const resetVersion = useRef(0);
  const reset = useCallback(async () => {
    const version = ++resetVersion.current;
    const header = await readStoredHeader(db);
    if (version !== resetVersion.current) return;
    setPhase(header ? { name: 'locked' } : { name: 'setup' });
  }, [db]);

  useEffect(() => {
    reset().catch(() => setPhase({ name: 'fatal', message: 'Não foi possível abrir o armazenamento do navegador.' }));
  }, [reset]);

  const onKey = async (key: VaultKeys, pin?: string) => {
    // Migração transparente do cofre v1 para o v2 no primeiro desbloqueio depois da atualização.
    const migration = await migrateVault(db, key);
    if (migration.status === 'migrated' && migration.droppedContacts > 0) {
      notify(`${migration.droppedContacts} telefones ilegíveis foram descartados.`, 'error');
    }
    if (migration.status === 'migrated' && migration.droppedStaff > 0) {
      notify(`${migration.droppedStaff} pessoas da equipe ilegíveis foram descartadas.`, 'error');
    }
    resumeSyncRequests(); // o bloqueio anterior fechou o transporte; a sessão nova reabre
    const session = await Session.open(db, migration.keys);
    if (pin !== undefined && (await applyPendingRenewal(session, pin)) === 'blocked') {
      notify('Troca de chave pendente: repare os registros corrompidos em Ajustes.', 'error');
    }
    if (session.unreadableCount > 0) {
      notify(`Há ${session.unreadableCount} registros corrompidos. Veja em Ajustes.`, 'error');
    }
    const purged = await session.purgeExpired();
    if (purged > 0) notify(`${purged} registros antigos removidos (prazo de retenção).`);
    // Troca de chave pendente (ID-040): o PIN digitado abre o pendente agora e não é guardado. R′ aparece de novo.
    if (pin !== undefined && (await session.hasPendingRotation())) {
      try {
        const sync = sessionSyncController(session);
        const run = await sync?.resumeRotation(pin);
        if (run) return setPhase({ name: 'rotation', session, run });
        // Existe pendente e ele não abre (registro quebrado): oferece descartar, com o aviso.
        if (sync && (await session.pendingRotationState()) === 'unreadable') return setPhase({ name: 'rotation-unreadable', session, sync });
      } catch (e) {
        const sync = sessionSyncController(session);
        // O PIN acabou de abrir o cofre: se não abre o conteúdo selado do pendente, ele está quebrado.
        if (sync && e instanceof RotationUnreadableError) return setPhase({ name: 'rotation-unreadable', session, sync });
        notify(errorMessage(e), 'error');
      }
    }
    setPhase({ name: 'operator', session });
  };

  // Ao bloquear, a sessão (chave + dados decifrados) é descartada.
  // A sessão sai da tela de forma síncrona, antes de qualquer await (o IndexedDB pode falhar).
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const lock = useCallback(() => {
    const current = phaseRef.current;
    if (current.name === 'operator' || current.name === 'ready' || current.name === 'rotation' || current.name === 'rotation-unreadable') current.session.dispose();
    phaseRef.current = { name: 'loading' }; // síncrono: um segundo aviso logo em seguida não repete o bloqueio
    setPhase({ name: 'loading' });
    reset().catch(() => setPhase({ name: 'fatal', message: 'Não foi possível abrir o armazenamento do navegador.' }));
  }, [reset]);

  // Outra janela trocou o PIN, restaurou ou apagou: com sessão aberta, bloqueia antes de gravar de novo;
  // na tela de PIN/setup só relê o estado (apagado -> setup, criado -> PIN).
  const changedElsewhere = useCallback((change?: VaultChange) => {
    const current = phaseRef.current;
    if (change === 'data-changed') {
      // O motor de outra aba gravou dados: só recarrega, sem bloquear.
      if (current.name === 'operator' || current.name === 'ready') current.session.refresh().catch(() => undefined);
      return;
    }
    if (current.name === 'operator' || current.name === 'ready' || current.name === 'rotation' || current.name === 'rotation-unreadable') {
      lock();
      notify('O app foi alterado em outra janela. Entre de novo.', 'error');
    } else if (current.name === 'setup' || current.name === 'locked' || current.name === 'loading') {
      reset().catch(() => setPhase({ name: 'fatal', message: 'Não foi possível abrir o armazenamento do navegador.' }));
    }
  }, [lock, reset, notify]);

  useEffect(() => browserCoordinator().listen(changedElsewhere), [changedElsewhere]);

  const openSession = phase.name === 'operator' || phase.name === 'ready' || phase.name === 'rotation' || phase.name === 'rotation-unreadable' ? phase.session : null;
  useEffect(() => openSession?.onInvalidated(changedElsewhere), [openSession, changedElsewhere]);

  // Outra aba atualizou o banco (versionchange) ou o navegador o fechou: só recarregando.
  useEffect(
    () =>
      watchClose(db, () => {
        const current = phaseRef.current;
        if (current.name === 'operator' || current.name === 'ready' || current.name === 'rotation' || current.name === 'rotation-unreadable') current.session.dispose();
        setPhase({ name: 'closed' });
      }),
    [db],
  );

  // O nome do porteiro mudou sem passar pela escolha (restauração, recifragem): recomeça o turno.
  const openOperator = openSession?.operator;
  useEffect(() => {
    if (openOperator !== undefined && phase.name === 'ready' && shift.operator !== openOperator) {
      setShift({ operator: openOperator, start: Date.now() });
    }
  }, [openOperator, phase.name, shift.operator]);

  // Auto-lock vale em qualquer fase com sessão aberta (operador e pronto).
  useAutoLock(phase.name === 'operator' || phase.name === 'ready' || phase.name === 'rotation' || phase.name === 'rotation-unreadable' ? phase.session : null, lock);

  switch (phase.name) {
    case 'loading':
      return <main class="auth">Carregando…</main>;
    case 'closed':
      return (
        <main class="auth">
          <p class="error" role="alert">
            O app foi atualizado em outra janela. Recarregue.
          </p>
          <button type="button" class="btn btn--primary" onClick={() => location.reload()}>
            Recarregar
          </button>
        </main>
      );
    case 'fatal':
      return <main class="auth error">{phase.message}</main>;
    case 'setup':
      return <Setup db={db} onKey={onKey} />;
    case 'locked':
      return <Unlock db={db} onKey={onKey} onWiped={lock} />;
    case 'rotation':
      return <RotationPending run={phase.run} onContinue={() => setPhase({ name: 'operator', session: phase.session })} />;
    case 'rotation-unreadable':
      return <RotationUnreadable session={phase.session} sync={phase.sync} onContinue={() => setPhase({ name: 'operator', session: phase.session })} />;
    case 'operator':
      return (
        <Operator
          session={phase.session}
          initial={phase.session.operator}
          onDone={async (name) => {
            try {
              await phase.session.setOperator(name);
            } catch (e) {
              if (e instanceof VaultChangedError) return; // a sessão já avisou e bloqueou (evita mensagem dupla)
              throw e;
            }
            const s = phase.session;
            setShift({ operator: s.operator, start: Date.now() });
            setPhase((p) => (p.name === 'operator' && p.session === s ? { name: 'ready', session: s } : p));
          }}
        />
      );
    case 'ready':
      return (
        <Main
          db={db}
          session={phase.session}
          shiftStart={shift.operator === phase.session.operator ? shift.start : Date.now()}
          onLock={lock}
          onChangeOperator={() => setPhase({ name: 'operator', session: phase.session })}
        />
      );
  }
}

type Tab = 'receber' | 'retirar' | 'portaria' | 'historico' | 'ajustes';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'receber', label: 'Receber', icon: '📥' },
  { id: 'retirar', label: 'Retirar', icon: '✍️' },
  { id: 'portaria', label: 'Na portaria', icon: '📦' },
  { id: 'historico', label: 'Histórico', icon: '🔎' },
  { id: 'ajustes', label: 'Ajustes', icon: '⚙️' },
];

function Main({
  db,
  session,
  shiftStart,
  onLock,
  onChangeOperator,
}: {
  db: Db;
  session: Session;
  shiftStart: number;
  onLock: () => void;
  onChangeOperator: () => void;
}) {
  const [tab, setTab] = useState<Tab>('receber');
  const [pickupTarget, setPickupTarget] = useState<PickupTarget | null>(null);
  const sync = useMemo(() => sessionSyncController(session), [session]);
  useEffect(() => sync?.start(), [sync]);

  return (
    <div class="app">
      <header class="topbar">
        <span>{TABS.find((t) => t.id === tab)?.label}</span>
        <button type="button" class="btn btn--ghost btn--small" onClick={onLock} aria-label="Bloquear">
          🔒 {session.operator}
        </button>
      </header>
      <main class="content">
        {tab === 'receber' && <Receive session={session} />}
        {tab === 'retirar' && <Pickup key={JSON.stringify(pickupTarget)} session={session} initial={pickupTarget} />}
        {tab === 'portaria' && (
          <Pending
            session={session}
            shiftStart={shiftStart}
            onPickup={(t) => {
              setPickupTarget(t);
              setTab('retirar');
            }}
            onGoSettings={() => setTab('ajustes')}
          />
        )}
        {tab === 'historico' && <History session={session} />}
        {tab === 'ajustes' && (
          <Settings session={session} db={db} sync={sync} onLock={onLock} onWiped={onLock} onChangeOperator={onChangeOperator} />
        )}
      </main>
      <nav class="tabbar">
        {TABS.map((t) => (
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
    </div>
  );
}

/** Bloqueia após X minutos sem toque, ou ao voltar de segundo plano depois de mais de 30 s. */
function useAutoLock(session: Session | null, onLock: () => void) {
  const lastActivity = useRef(Date.now());
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => {
    if (!session) return;
    lastActivity.current = Date.now();
    // Sessão pode abrir com a página já oculta (usuário trocou de app durante o desbloqueio).
    hiddenAt.current = document.visibilityState === 'hidden' ? Date.now() : null;
    const touch = () => {
      lastActivity.current = Date.now();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.repeat) touch();
    };
    const check = () => {
      // Lê o limite a cada checagem: mudança em Ajustes vale na hora.
      if (shouldLockForInactivity(lastActivity.current, Date.now(), session.settings.autoLockMinutes)) onLock();
    };
    const markHidden = () => {
      hiddenAt.current ??= Date.now();
    };
    const markReturned = () => {
      const since = hiddenAt.current;
      if (shouldLockAfterBackground(since, Date.now())) return onLock();
      // 'resume' pode descongelar a página ainda oculta: mantém o horário até ela ficar visível.
      if (document.visibilityState === 'hidden') return;
      hiddenAt.current = null;
      check();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') markHidden();
      else markReturned();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) markReturned();
    };
    const timer = setInterval(check, 15_000);
    window.addEventListener('pointerdown', touch, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', markHidden);
    document.addEventListener('freeze', markHidden);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('resume', markReturned);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', markHidden);
      document.removeEventListener('freeze', markHidden);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('resume', markReturned);
    };
  }, [session, onLock]);
}
