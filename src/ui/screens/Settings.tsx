import { useEffect, useState } from 'preact/hooks';
import type { Db } from '../../db/database';
import type { Session } from '../../db/session';
import type { SyncController } from '../../db/sync-controller';
import { validateNewPassword } from '../../domain/password';
import { syncPinProblem } from '../../domain/sync-pin';
import { toCsv } from '../../domain/csv';
import { shortPinBackupWarning } from '../../domain/restore-warning';
import { formatDuration, summarize } from '../../domain/summary';
import { AsyncButton, downloadBlob, fileStamp, useNotify, useSessionVersion } from '../common';
import { ConfirmWithPin } from '../components/ConfirmWithPin';
import { ContactsCard } from '../components/ContactsCard';
import { SindicoPinCard } from '../components/SindicoPinCard';
import { SharedPinCard } from '../components/SharedPinCard';
import { ChangeOwnPasswordCard } from '../components/ChangeOwnPasswordCard';
import { StaffCard } from '../components/StaffCard';
import { SyncCard } from '../components/SyncCard';
import { UnitListCard } from '../components/UnitListCard';
import { PasswordField } from '../components/LoginFields';
import { RenewalCard } from '../components/RenewalCard';
import { MonthlyReportCard } from '../components/MonthlyReportCard';
import { RepairCard } from '../components/RepairCard';
import { Join } from './Join';
import { Security } from './Security';

function formatDate(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

interface Props {
  session: Session;
  db: Db;
  /** Nulo em build sem `VITE_SYNC_ORIGIN`: o cartão de sincronização nem aparece. */
  sync: SyncController | null;
  onLock: () => void;
  onWiped: () => void;
  onChangeOperator: () => void;
}

export function Settings({ session, db, sync, onLock, onWiped, onChangeOperator }: Props) {
  useSessionVersion(session);
  const notify = useNotify();
  const [days, setDays] = useState(30);
  const [summaryDays, setSummaryDays] = useState(30);
  const [newPin, setNewPin] = useState('');
  const [newPin2, setNewPin2] = useState('');
  const [wipeText, setWipeText] = useState('');
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [joining, setJoining] = useState(false);
  const [security, setSecurity] = useState(false);
  const s = session.settings;

  useEffect(() => {
    navigator.storage?.persisted?.().then(setPersisted, () => setPersisted(null));
  }, []);

  const exportCsv = async () => {
    const since = Date.now() - days * 86_400_000;
    const rows = session.list().filter((p) => new Date(p.receivedAt).getTime() >= since);
    downloadBlob(new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' }), `encomendas_${fileStamp()}.csv`);
    notify(`${rows.length} registros exportados.`);
  };

  const periodField = (label: string, value: number, onChange: (n: number) => void) => (
    <label class="field">
      {label}
      <select value={value} onChange={(e) => onChange(Number(e.currentTarget.value))}>
        <option value={1}>Hoje (24h)</option>
        <option value={7}>Últimos 7 dias</option>
        <option value={30}>Últimos 30 dias</option>
        <option value={3650}>Tudo</option>
      </select>
    </label>
  );
  // Fechadura pessoal (cofre v4, não a 0 compartilhada): troca a própria senha com a confirmação do síndico (ID-058e).
  const personal = session.vaultVersion === 4 && session.lockNumber !== 0;
  const now = Date.now();
  const summary = summarize(session.list(), now - summaryDays * 86_400_000, now);

  const changePin = async (currentPin: string) => {
    const { droppedContacts: n, droppedStaff: m } = await session.changePin(currentPin, newPin);
    setNewPin('');
    setNewPin2('');
    if (m > 0) notify(`${m} pessoas da equipe ilegíveis foram descartadas.`, 'error');
    notify(
      n > 0
        ? `Senha alterada. ${n} telefone(s) ilegível(is) foi(ram) removido(s).`
        : 'Senha alterada. Backups antigos continuam abrindo com a senha antiga, mas não leem dados novos.',
    );
  };

  if (joining && sync) {
    return (
      <Join
        db={db}
        onCancel={() => setJoining(false)}
        existing={{
          session,
          onDone: () => {
            setJoining(false);
            sync.afterJoin();
            notify('Você entrou no condomínio. Confira os dados dele antes de enviar os seus.');
          },
        }}
      />
    );
  }

  if (security && sync) return <Security session={session} sync={sync} onBack={() => setSecurity(false)} />;

  return (
    <section class="screen">
      <SindicoPinCard session={session} onDone={onLock} />

      <div class="card stack">
        <h3>Turno</h3>
        {session.staffId !== undefined ? (
          <p>
            Você entrou como <strong>{session.operator}</strong>
          </p>
        ) : (
          <>
            <p>
              Porteiro(a) atual: <strong>{session.operator}</strong>
            </p>
            <button type="button" class="btn" onClick={onChangeOperator}>
              Trocar de turno
            </button>
          </>
        )}
        <button type="button" class="btn" onClick={onLock}>
          Bloquear agora
        </button>
      </div>

      <StaffCard session={session} onLock={onLock} />

      <SharedPinCard session={session} />

      <RenewalCard session={session} />

      <RepairCard session={session} />

      <ContactsCard session={session} />

      <UnitListCard session={session} />

      {sync && <SyncCard session={session} db={db} sync={sync} onJoin={() => setJoining(true)} onSecurity={() => setSecurity(true)} />}

      <MonthlyReportCard session={session} />

      <div class="card stack" data-testid="resumo">
        <h3>Resumo</h3>
        {periodField('Período do resumo', summaryDays, setSummaryDays)}
        <h4>No período</h4>
        <dl class="summary">
          <dt>Recebidas</dt>
          <dd>{summary.received}</dd>
          <dt>Entregues</dt>
          <dd>{summary.delivered}</dd>
          <dt>Devolvidas</dt>
          <dd>{summary.returned}</dd>
          <dt>Canceladas</dt>
          <dd>{summary.cancelled}</dd>
          <dt>Tempo médio até a retirada</dt>
          <dd>{summary.avgPickupMs === null ? '—' : formatDuration(summary.avgPickupMs)}</dd>
        </dl>
        <h4>Agora na portaria</h4>
        <dl class="summary">
          <dt>Ainda na portaria</dt>
          <dd>{summary.waitingNow}</dd>
          <dt>Paradas há 7+ dias</dt>
          <dd>{summary.staleNow}</dd>
        </dl>
      </div>

      <div class="card stack">
        <h3>Planilha</h3>
        {periodField('Período da planilha', days, setDays)}
        <ConfirmWithPin
          session={session}
          label="Baixar planilha (Excel / CSV)"
          ariaLabel="Senha atual para baixar a planilha"
          buttonClass="btn btn--primary"
          onConfirmed={exportCsv}
        />
        <p class="muted">A planilha sai sem criptografia. Guarde em local seguro e apague quando não precisar mais.</p>
      </div>

      <div class="card stack">
        <h3>Backup</h3>
        <p class="muted">
          Os dados ficam só neste aparelho. Faça backup toda semana. O arquivo é criptografado com o PIN atual e
          não abre os dados do aparelho.
        </p>
        <p>
          <strong>{s.lastBackupAt ? `Último backup: ${formatDate(s.lastBackupAt)}` : 'Nenhum backup feito'}</strong>
        </p>
        <ConfirmWithPin
          session={session}
          label="Baixar backup"
          ariaLabel="Senha atual para baixar o backup"
          selfChecking
          hint={shortPinBackupWarning}
          onConfirmed={async (pin) => {
            downloadBlob(await session.backup(pin), `backup-portaria_${fileStamp()}.json`);
            await session.updateSettings({ lastBackupAt: new Date().toISOString() });
          }}
        />
        {persisted === false && (
          <AsyncButton
            class="btn btn--ghost"
            onClick={async () => setPersisted((await navigator.storage?.persist?.()) ?? false)}
          >
            Proteger dados contra limpeza automática do navegador
          </AsyncButton>
        )}
      </div>

      <div class="card stack">
        <h3>Privacidade e segurança</h3>
        <label class="field">
          Apagar registros baixados após (dias)
          <select
            value={s.retentionDays}
            onChange={(e) => session.updateSettings({ retentionDays: Number(e.currentTarget.value) })}
          >
            {[30, 90, 180, 365].map((d) => (
              <option key={d} value={d}>
                {d} dias
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          Bloquear sozinho após
          <select
            value={s.autoLockMinutes}
            onChange={(e) => session.updateSettings({ autoLockMinutes: Number(e.currentTarget.value) })}
          >
            {[2, 5, 10, 30].map((m) => (
              <option key={m} value={m}>
                {m} minutos sem uso
              </option>
            ))}
          </select>
        </label>
      </div>

      {personal ? (
        <ChangeOwnPasswordCard session={session} onLock={onLock} />
      ) : (
        <div class="card stack">
          <h3>Trocar senha</h3>
          <p class="muted" id="rule-hint">{session.lockNumber !== 0 ? 'Mínimo de 12 caracteres (administração). Evite datas e sequências.' : 'Mínimo de 8 caracteres (10 se for só números). Evite datas e sequências.'}</p>
          <PasswordField label="Nova senha" value={newPin} onInput={setNewPin} describedBy="rule-hint" enterKeyHint="next" />
          <PasswordField label="Repita a nova senha" value={newPin2} onInput={setNewPin2} describedBy="rule-hint" enterKeyHint="next" />
          <ConfirmWithPin
            session={session}
            label="Trocar senha"
            ariaLabel="Senha atual para trocar a senha"
            disabled={!newPin || !newPin2}
            selfChecking
            validate={() =>
              validateNewPassword(newPin, { admin: session.lockNumber !== 0 }) ?? (session.syncEnabled ? syncPinProblem(newPin) : null) ?? (newPin !== newPin2 ? 'As senhas não conferem.' : null)
            }
            onConfirmed={changePin}
          />
        </div>
      )}

      <div class="card stack card--danger">
        <h3>Apagar todos os dados</h3>
        <p class="muted">Remove todas as encomendas e assinaturas deste aparelho. Não tem como desfazer.</p>
        <input
          placeholder="Digite APAGAR para confirmar"
          aria-label="Digite APAGAR"
          value={wipeText}
          onInput={(e) => setWipeText(e.currentTarget.value)}
        />
        <ConfirmWithPin
          session={session}
          label="Apagar tudo"
          ariaLabel="Senha atual para apagar tudo"
          buttonClass="btn btn--danger"
          disabled={wipeText !== 'APAGAR'}
          onConfirmed={async () => {
            await session.wipe();
            onWiped();
          }}
        />
      </div>
    </section>
  );
}
