import { useEffect, useState } from 'preact/hooks';
import type { Session } from '../../db/session';
import { applyPendingRenewal } from '../../db/sync-setup';
import { downloadBlob, fileStamp, useNotify, useSessionVersion } from '../common';
import { ConfirmWithPin } from './ConfirmWithPin';

/**
 * Aparece quando o aparelho saiu da sincronização (ou foi removido) e a troca do M local ainda não aconteceu, em geral
 * porque há registros corrompidos. A troca só vale depois do reparo: baixa a cópia bruta, apaga os ilegíveis e troca.
 */
export function RenewalCard({ session }: { session: Session }) {
  const notify = useNotify();
  const version = useSessionVersion(session);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let alive = true;
    session.hasPendingRenewal().then(
      (p) => alive && setPending(p),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [session, version]);

  if (!pending) return null;
  const broken = session.unreadableCount > 0;

  const run = async (pin: string): Promise<void> => {
    const r = await applyPendingRenewal(session, pin, { dropUnreadable: broken });
    if (r === 'done') {
      setPending(false);
      notify('Chave trocada.');
    } else if (r === 'blocked') {
      notify('Ainda há registros corrompidos. Repare e tente de novo.', 'error');
    } else {
      setPending(false);
    }
  };

  return (
    <div class="card stack card--danger" data-testid="troca-chave-pendente">
      <h3>Troca de chave pendente</h3>
      <p>{broken ? 'Troca de chave pendente: repare os registros corrompidos.' : 'A chave deste aparelho ainda é a do condomínio. Troque agora.'}</p>
      {broken && (
        <>
          <p class="warning">Os registros corrompidos serão apagados deste aparelho. Baixe a cópia antes, se quiser guardá-los.</p>
          <ConfirmWithPin
            session={session}
            label="Baixar cópia dos registros ilegíveis"
            ariaLabel="Senha atual para baixar a cópia"
            onConfirmed={async () => {
              downloadBlob(await session.exportUnreadableCopy(), `registros-ilegiveis_${fileStamp()}.json`);
            }}
          />
        </>
      )}
      <ConfirmWithPin
        session={session}
        label={broken ? 'Apagar ilegíveis e trocar a chave' : 'Trocar a chave agora'}
        ariaLabel="Senha atual para trocar a chave"
        buttonClass="btn btn--danger"
        selfChecking
        onConfirmed={run}
      />
    </div>
  );
}
