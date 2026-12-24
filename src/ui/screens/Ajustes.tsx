import { useEffect, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { getSettings, saveSettings, type CondoSettings } from '../../api/condo';
import { AsyncButton, useNotify } from '../kit';

const RETENTION = [30, 90, 180, 365];
const AUTO_LOCK = [2, 5, 10, 30];
const withCurrent = (opts: number[], v: number): number[] => (opts.includes(v) ? opts : [...opts, v].sort((a, b) => a - b));

/** Ajustes do condomínio (administração): quanto tempo guarda as baixadas e quando a sessão cai por inatividade. */
export function Ajustes() {
  const notify = useNotify();
  const [settings, setSettings] = useState<CondoSettings | null>(null);
  const [retention, setRetention] = useState(180);
  const [autoLock, setAutoLock] = useState(5);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    getSettings().then(
      (s) => {
        if (!alive) return;
        setSettings(s);
        setRetention(s.retentionDays);
        setAutoLock(s.autoLockMinutes);
      },
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, []);

  const save = async () => {
    const s = await saveSettings({ retentionDays: retention, autoLockMinutes: autoLock });
    setSettings(s);
    notify('Ajustes salvos.');
  };

  return (
    <section class="screen" aria-labelledby="ajustes-titulo">
      <h2 id="ajustes-titulo">Ajustes</h2>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {!settings && !error && <p class="muted center">Carregando…</p>}
      {settings && (
        <div class="card stack">
          <p>
            Condomínio: <strong>{settings.name}</strong>
          </p>
          <label class="field">
            Apagar registros baixados após
            <select value={retention} onChange={(e) => setRetention(Number(e.currentTarget.value))}>
              {withCurrent(RETENTION, settings.retentionDays).map((d) => (
                <option key={d} value={d}>
                  {d} dias
                </option>
              ))}
            </select>
          </label>
          <label class="field">
            Sair sozinho após
            <select value={autoLock} onChange={(e) => setAutoLock(Number(e.currentTarget.value))}>
              {withCurrent(AUTO_LOCK, settings.autoLockMinutes).map((m) => (
                <option key={m} value={m}>
                  {m} minutos sem uso
                </option>
              ))}
            </select>
          </label>
          <p class="muted">Encomendas que ainda aguardam retirada nunca são apagadas.</p>
          <AsyncButton class="btn btn--primary" onClick={save} disabled={retention === settings.retentionDays && autoLock === settings.autoLockMinutes}>
            Salvar ajustes
          </AsyncButton>
        </div>
      )}
    </section>
  );
}
