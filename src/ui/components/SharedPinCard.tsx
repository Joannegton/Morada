import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import type { StaffRecord } from '../../domain/staff';
import { useNotify } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';
import { KeyChangeOption, ProgressStatus } from './KeyChangeOption';

/**
 * "Aposentar a senha da portaria" (ID-058d): só administração, enquanto a fechadura 0 convive com senhas de pessoas. Mostra quem da
 * equipe ainda não tem senha própria (essas pessoas deixam de entrar). Sem sincronização, troca a chave junto por padrão.
 */
export function SharedPinCard({ session }: { session: Session }) {
  const notify = useNotify();
  const [can, setCan] = useState(false);
  const [without, setWithout] = useState<StaffRecord[]>([]);
  const [changeKey, setChangeKey] = useState(true);
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const syncing = session.syncEnabled;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const reload = useCallback(async () => {
    try {
      const status = await session.retireSharedStatus();
      if (!alive.current) return;
      setCan(status.can);
      setWithout(status.without);
    } catch {
      if (alive.current) setCan(false);
    }
  }, [session]);
  useEffect(() => {
    void reload();
    return session.subscribe(() => void reload());
  }, [session, reload]);

  if (!session.isAdminLock || !can) return null;

  return (
    <div class="card stack" data-testid="aposentar-portaria" aria-busy={busy}>
      <h3>Aposentar a senha da portaria</h3>
      <p>Enquanto ela existir, quem a souber abre todos os dados deste aparelho. Aposente-a quando todos tiverem senha própria.</p>
      {without.length > 0 ? (
        <div class="warning">
          <p>Ainda sem senha própria. Estas pessoas deixam de entrar:</p>
          <ul>
            {without.map((p) => (
              <li key={p.id}>
                {p.name}
                {!p.username && ' (falta cadastrar o usuário)'}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p class="muted">Todos da equipe já têm senha própria.</p>
      )}
      <KeyChangeOption checked={changeKey} onChange={setChangeKey} syncing={syncing} sharedLives={false} disabled={busy} />
      <ProgressStatus text={progress} busy={busy} />
      <ConfirmWithPin
        session={session}
        label="Aposentar a senha da portaria"
        ariaLabel="Digite a sua senha de administrador"
        fieldLabel="Digite a sua senha de administrador"
        buttonClass="btn btn--danger"
        selfChecking
        onConfirmed={async (pin) => {
          setBusy(true);
          try {
            await session.retireSharedPin(pin, { changeKey: changeKey && !syncing, onProgress: setProgress });
          } finally {
            if (alive.current) {
              setBusy(false);
              setProgress('');
            }
          }
          notify('Senha da portaria aposentada.');
          await reload();
        }}
      />
    </div>
  );
}
