import { UserError } from '../../errors';
import { useEffect, useState } from 'preact/hooks';
import { exportBackup } from '../../db/backup';
import { wipe, type Db } from '../../db/database';
import type { Session } from '../../db/session';
import { validateNewPin } from '../../crypto/vault';
import { toCsv } from '../../domain/csv';
import { AsyncButton, downloadBlob, fileStamp, useNotify, useSessionVersion } from '../common';

interface Props {
  session: Session;
  db: Db;
  onLock: () => void;
  onWiped: () => void;
  onChangeOperator: () => void;
}

export function Settings({ session, db, onLock, onWiped, onChangeOperator }: Props) {
  useSessionVersion(session);
  const notify = useNotify();
  const [days, setDays] = useState(30);
  const [newPin, setNewPin] = useState('');
  const [newPin2, setNewPin2] = useState('');
  const [wipeText, setWipeText] = useState('');
  const [persisted, setPersisted] = useState<boolean | null>(null);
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

  const changePin = async () => {
    const problem = validateNewPin(newPin);
    if (problem) throw new UserError(problem);
    if (newPin !== newPin2) throw new UserError('Os PINs não conferem.');
    await session.changePin(newPin);
    setNewPin('');
    setNewPin2('');
    notify('PIN alterado. Backups antigos continuam com o PIN antigo.');
  };

  return (
    <section class="screen">
      <div class="card stack">
        <h3>Turno</h3>
        <p>
          Porteiro(a) atual: <strong>{session.operator}</strong>
        </p>
        <button type="button" class="btn" onClick={onChangeOperator}>
          Trocar de turno
        </button>
        <button type="button" class="btn" onClick={onLock}>
          Bloquear agora
        </button>
      </div>

      <div class="card stack">
        <h3>Planilha</h3>
        <label class="field">
          Período
          <select value={days} onChange={(e) => setDays(Number(e.currentTarget.value))}>
            <option value={1}>Hoje (24h)</option>
            <option value={7}>Últimos 7 dias</option>
            <option value={30}>Últimos 30 dias</option>
            <option value={3650}>Tudo</option>
          </select>
        </label>
        <AsyncButton class="btn btn--primary" onClick={exportCsv}>
          Baixar planilha (Excel / CSV)
        </AsyncButton>
        <p class="muted">A planilha sai sem criptografia. Guarde em local seguro e apague quando não precisar mais.</p>
      </div>

      <div class="card stack">
        <h3>Backup</h3>
        <p class="muted">
          Os dados ficam só neste aparelho. Faça backup toda semana. O arquivo é criptografado e só abre com o PIN
          atual.
        </p>
        <AsyncButton
          class="btn"
          onClick={async () => downloadBlob(await exportBackup(db), `backup-portaria_${fileStamp()}.json`)}
        >
          Baixar backup
        </AsyncButton>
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

      <div class="card stack">
        <h3>Trocar PIN</h3>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          placeholder="Novo PIN"
          value={newPin}
          onInput={(e) => setNewPin(e.currentTarget.value)}
        />
        <input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          placeholder="Repita o novo PIN"
          value={newPin2}
          onInput={(e) => setNewPin2(e.currentTarget.value)}
        />
        <AsyncButton class="btn" onClick={changePin} disabled={!newPin || !newPin2}>
          Trocar PIN
        </AsyncButton>
      </div>

      <div class="card stack card--danger">
        <h3>Apagar todos os dados</h3>
        <p class="muted">Remove todas as encomendas e assinaturas deste aparelho. Não tem como desfazer.</p>
        <input
          placeholder="Digite APAGAR para confirmar"
          value={wipeText}
          onInput={(e) => setWipeText(e.currentTarget.value)}
        />
        <AsyncButton
          class="btn btn--danger"
          disabled={wipeText !== 'APAGAR'}
          onClick={async () => {
            await wipe(db);
            onWiped();
          }}
        >
          Apagar tudo
        </AsyncButton>
      </div>
    </section>
  );
}
