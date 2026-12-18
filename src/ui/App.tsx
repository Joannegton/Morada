import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { readVaultHeader, type Db } from '../db/database';
import { Session } from '../db/session';
import type { VaultHeader } from '../crypto/vault';
import { ToastProvider, useNotify } from './common';
import { Operator, Setup, Unlock } from './screens/Auth';
import { History } from './screens/History';
import { Pending } from './screens/Pending';
import { Pickup, type PickupTarget } from './screens/Pickup';
import { Receive } from './screens/Receive';
import { Settings } from './screens/Settings';

type Phase =
  | { name: 'loading' }
  | { name: 'setup' }
  | { name: 'locked'; header: VaultHeader }
  | { name: 'operator'; session: Session }
  | { name: 'ready'; session: Session }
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

  const reset = useCallback(async () => {
    const header = await readVaultHeader(db);
    setPhase(header ? { name: 'locked', header } : { name: 'setup' });
  }, [db]);

  useEffect(() => {
    reset().catch(() => setPhase({ name: 'fatal', message: 'Não foi possível abrir o armazenamento do navegador.' }));
  }, [reset]);

  const onKey = async (key: CryptoKey) => {
    const session = await Session.open(db, key);
    const purged = await session.purgeExpired();
    if (purged > 0) notify(`${purged} registros antigos removidos (prazo de retenção).`);
    setPhase({ name: 'operator', session });
  };

  // Ao bloquear, a sessão (chave + dados decifrados) é descartada.
  const lock = useCallback(() => void reset(), [reset]);

  // Auto-lock vale em qualquer fase com sessão aberta (operador e pronto).
  useAutoLock(phase.name === 'operator' || phase.name === 'ready' ? phase.session : null, lock);

  switch (phase.name) {
    case 'loading':
      return <main class="auth">Carregando…</main>;
    case 'fatal':
      return <main class="auth error">{phase.message}</main>;
    case 'setup':
      return <Setup db={db} onKey={onKey} />;
    case 'locked':
      return <Unlock db={db} header={phase.header} onKey={onKey} onWiped={lock} />;
    case 'operator':
      return (
        <Operator
          initial={phase.session.operator}
          onDone={async (name) => {
            await phase.session.setOperator(name);
            setPhase({ name: 'ready', session: phase.session });
          }}
        />
      );
    case 'ready':
      return (
        <Main
          db={db}
          session={phase.session}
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
  onLock,
  onChangeOperator,
}: {
  db: Db;
  session: Session;
  onLock: () => void;
  onChangeOperator: () => void;
}) {
  const [tab, setTab] = useState<Tab>('receber');
  const [pickupTarget, setPickupTarget] = useState<PickupTarget | null>(null);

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
            onPickup={(t) => {
              setPickupTarget(t);
              setTab('retirar');
            }}
          />
        )}
        {tab === 'historico' && <History session={session} />}
        {tab === 'ajustes' && (
          <Settings session={session} db={db} onLock={onLock} onWiped={onLock} onChangeOperator={onChangeOperator} />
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

/** Bloqueia após X minutos sem toque, ou se o app ficou em segundo plano por esse tempo. */
function useAutoLock(session: Session | null, onLock: () => void) {
  const lastActivity = useRef(Date.now());
  useEffect(() => {
    if (!session) return;
    lastActivity.current = Date.now();
    const touch = () => {
      lastActivity.current = Date.now();
    };
    const check = () => {
      // Lê o limite a cada checagem: mudança em Ajustes vale na hora.
      if (Date.now() - lastActivity.current > session.settings.autoLockMinutes * 60_000) onLock();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') check();
    };
    const timer = setInterval(check, 15_000);
    window.addEventListener('pointerdown', touch, { passive: true });
    window.addEventListener('keydown', touch);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session, onLock]);
}
