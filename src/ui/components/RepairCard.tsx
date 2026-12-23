import { useEffect, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { downloadBlob, fileStamp, useNotify, useSessionVersion } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';

/** Aparece só quando há registros corrompidos. Baixar a cópia e Reparar pedem o PIN. */
export function RepairCard({ session }: { session: Session }) {
  const notify = useNotify();
  const version = useSessionVersion(session); // recalcula quando a sessão muda
  const [open, setOpen] = useState(false);
  const [mark, setMark] = useState(0);

  useEffect(() => {
    let alive = true;
    session.migrationBlock().then(
      (m) => alive && setMark(m ? m.count : 0),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [session, version]);

  const count = Math.max(session.unreadableCount, mark);
  if (count === 0) return null;

  return (
    <div class="card stack card--danger">
      <h3>Registros corrompidos</h3>
      <p>Há {count} registros corrompidos.</p>
      {!open ? (
        <button type="button" class="btn" onClick={() => setOpen(true)}>
          Reparar
        </button>
      ) : (
        <>
          <p class="warning">
            Esses registros não entram no backup e serão apagados deste aparelho. Baixe a cópia antes, se quiser guardá-los.
          </p>
          <ConfirmWithPin
            session={session}
            label="Baixar cópia dos registros ilegíveis"
            ariaLabel="Senha atual para baixar a cópia"
            onConfirmed={async () => {
              downloadBlob(await session.exportUnreadableCopy(), `registros-ilegiveis_${fileStamp()}.json`);
            }}
          />
          <ConfirmWithPin
            session={session}
            label="Apagar ilegíveis e reparar"
            ariaLabel="Senha atual para reparar"
            buttonClass="btn btn--danger"
            selfChecking
            onConfirmed={async (pin) => {
              const r = await session.repair(pin);
              setOpen(false);
              setMark(0);
              notify(`Reparado. ${r.dropped.length + r.droppedContacts + r.droppedStaff} registro(s) removido(s).`);
              if (r.droppedStaff > 0) notify(`${r.droppedStaff} pessoas da equipe ilegíveis foram descartadas.`, 'error');
              if (r.dropped.some((u) => u.store === 'settings')) {
                notify('Os ajustes voltaram ao padrão. Confira o prazo de retenção.', 'error');
              }
            }}
          />
        </>
      )}
    </div>
  );
}
