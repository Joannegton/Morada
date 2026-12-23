import { useMemo } from 'preact/hooks';
import type { Session } from '../../db/session';
import { unitLabel } from '../../domain/packages';
import { formatUnitSituation, projectUnit } from '../../domain/unit-projection';
import { NoticeSheet } from './NoticeSheet';

/** "Situação do apto": texto curto sem nome, para copiar ou mandar pelo WhatsApp. */
export function SituationSheet({
  session,
  block,
  unit,
  onClose,
}: {
  session: Session;
  block: string;
  unit: string;
  onClose: () => void;
}) {
  // Texto fixo enquanto o painel está aberto (a hora não muda a cada render).
  const text = useMemo(() => {
    const now = new Date();
    const pid = () => 'x'; // o texto não usa o id do item
    const proj = projectUnit(session.all(), { block, unit }, now, session.settings.retentionDays, { names: false, pid });
    return formatUnitSituation(proj, { block, unit }, now);
  }, [session, block, unit]);

  return (
    <NoticeSheet
      session={session}
      block={block}
      unit={unit}
      title={`Situação do ${unitLabel({ block, unit })}`}
      opts={{ kind: 'text', text }}
      onClose={onClose}
    />
  );
}
