import { useEffect, useState } from 'preact/hooks';
import { WrongPinError } from '../../crypto/vault';
import type { Session } from '../../db/session';
import { AsyncButton, downloadBlob, fileStamp, useNotify } from '../common';
import { PinField } from './PinField';

/** Aparece só quando há registros corrompidos. Reparar pede o PIN e antes oferece a cópia bruta cifrada. */
export function RepairCard({ session }: { session: Session }) {
  const notify = useNotify();
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      const mark = await session.migrationBlock();
      const n = mark ? mark.count : session.unreadableCount;
      if (alive) setCount(n);
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, [session]);

  if (count === 0) return null;

  const download = async () => {
    downloadBlob(await session.exportUnreadableCopy(), `registros-ilegiveis_${fileStamp()}.json`);
  };

  const repair = async () => {
    setError('');
    const typed = pin;
    try {
      const r = await session.repair(typed);
      setCount(0);
      setOpen(false);
      notify(`Reparado. ${r.dropped.length + r.droppedContacts} registro(s) removido(s).`);
    } catch (e) {
      if (e instanceof WrongPinError) return setError('PIN incorreto.');
      throw e;
    } finally {
      setPin('');
    }
  };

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
          <AsyncButton onClick={download}>Baixar cópia dos registros ilegíveis</AsyncButton>
          <PinField value={pin} onInput={setPin} placeholder="PIN atual" ariaLabel="PIN atual para reparar" />
          {error && (
            <p class="error" role="alert">
              {error}
            </p>
          )}
          <AsyncButton class="btn btn--danger" onClick={repair} disabled={!pin}>
            Apagar ilegíveis e reparar
          </AsyncButton>
        </>
      )}
    </div>
  );
}
