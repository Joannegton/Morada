import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import type { JoinReviewInfo } from '../../db/sync-join-review';
import { AsyncButton, useNotify } from '../common';
import { LABEL_HINT } from '../screens/Join';
import { ConfirmWithPin } from './ConfirmWithPin';

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Fase 2 da entrada com dados (ID-038): o aparelho já está no condomínio, só lendo. O porteiro confere o que identifica
 * o condomínio (um QR falso levaria os dados daqui a um estranho) e escolhe enviar ou não enviar e sair.
 */
export function JoinReviewCard({ session, sync, review, onChanged }: { session: Session; sync: SyncController; review: JoinReviewInfo; onChanged: () => void }) {
  const notify = useNotify();
  const { outgoing, condo, retention } = review;
  return (
    <div class="card stack" data-testid="join-review">
      <h3>Conferir o condomínio</h3>
      <p>
        Condomínio <strong data-testid="review-condo-label">{review.condoLabel}</strong>
      </p>
      <p class="warning">{LABEL_HINT}</p>
      {review.incomplete ? (
        <p class="error" role="alert" data-testid="review-incomplete">Não foi possível conferir tudo. Este condomínio é grande demais para a conferência. Não envie seus dados: use Não enviar e sair.</p>
      ) : !review.ready ? (
        <p class="muted" data-testid="review-wait">Baixando os dados do condomínio… Seus dados ainda não foram enviados.</p>
      ) : (
        <>
          <p data-testid="review-condo">
            O condomínio já tem <strong>{plural(condo.packages, 'encomenda', 'encomendas')}</strong>
            {condo.units.length > 0 ? ` em: ${condo.units.join(', ')}.` : '.'}
          </p>
          {retention.now > retention.before && (
            <p class="warning">O condomínio guarda os registros por {retention.now} dias, mais que os {retention.before} dias que este aparelho usava.</p>
          )}
          <p class="warning" data-testid="review-outgoing">
            Serão enviadas {plural(outgoing.packages, 'encomenda', 'encomendas')}, {plural(outgoing.signatures, 'assinatura', 'assinaturas')} e{' '}
            {plural(outgoing.phones, 'telefone', 'telefones')} para todos os aparelhos deste condomínio.
          </p>
          <AsyncButton
            class="btn btn--primary"
            onClick={async () => {
              await sync.approveJoin(outgoing);
              onChanged();
              notify('Enviando seus dados ao condomínio.');
            }}
          >
            Enviar meus dados
          </AsyncButton>
        </>
      )}
      <details>
        <summary>Não é este condomínio? Não enviar e sair</summary>
        <div class="stack">
          <p class="muted">Seus dados continuam neste aparelho e nada é enviado. Nada do condomínio foi gravado aqui. O app troca a chave local, para a chave do condomínio não abrir mais nada daqui.</p>
          <ConfirmWithPin
            session={session}
            label="Não enviar e sair"
            ariaLabel="Senha para sair do condomínio"
            selfChecking={false}
            buttonClass="btn btn--danger"
            onConfirmed={async (pin) => {
              const r = await sync.leave(pin);
              onChanged();
              if (r.renewal === 'blocked') notify('Você saiu e nada foi enviado, mas a troca de chave ficou pendente: repare os registros corrompidos em Ajustes (Troca de chave pendente).', 'error');
              else notify('Você saiu do condomínio. Seus dados não foram enviados.');
            }}
          />
        </div>
      </details>
    </div>
  );
}
