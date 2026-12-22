import { useEffect, useRef, useState } from 'preact/hooks';
import type { VaultKeys } from '../../crypto/vault';
import type { Db } from '../../db/database';
import { EXPIRED_TEXT, startJoin, type JoinReceived } from '../../db/sync-join';
import { buildSyncOrigin, getSyncTransport, resumeSyncRequests } from '../../db/sync-transport';
import { formatConfirmationCode } from '../../domain/pairing-confirm';
import { SYNC_PIN_MESSAGE } from '../../domain/sync-pin';
import { AsyncButton, errorMessage } from '../common';
import { PinField } from '../components/PinField';
import { Scanner } from '../components/Scanner';

/**
 * Aparelho novo (vazio) entrando num condomínio, em três telas: (1) ler ou colar o QR; (2) o código de 6 dígitos para o
 * porteiro digitar no outro aparelho, enquanto espera; (3) o identificador do condomínio, para comparar com o do
 * outro aparelho, e só então o PIN de 8 ou mais dígitos. Nada é gravado até o PIN.
 */
export function Join({ db, onKey, onCancel }: { db: Db; onKey: (key: VaultKeys) => Promise<void>; onCancel: () => void }) {
  const [qr, setQr] = useState('');
  const [camera, setCamera] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const [received, setReceived] = useState<JoinReceived | null>(null);
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  const start = async () => {
    setError('');
    const origin = buildSyncOrigin();
    const transport = getSyncTransport();
    if (!origin || !transport) return setError('Este app não tem sincronização.');
    resumeSyncRequests(); // um bloqueio anterior pode ter fechado o transporte
    const ctl = new AbortController();
    abort.current = ctl;
    let attempt;
    try {
      attempt = await startJoin(db, { transport, origin }, { qrText: qr });
    } catch (e) {
      return setError(errorMessage(e));
    }
    setQr('');
    setCode(attempt.code);
    try {
      const r = await attempt.receive(ctl.signal);
      if (ctl.signal.aborted) return;
      setReceived(r);
    } catch (e) {
      if (ctl.signal.aborted) return; // cancelou: ignora o que chegou
      setCode(null);
      setError(errorMessage(e));
    }
  };

  const create = async () => {
    setError('');
    if (!received) return;
    if (pin !== pin2) return setError('Os PINs não conferem.');
    const ctl = abort.current ?? new AbortController();
    let keys: VaultKeys;
    try {
      keys = await received.create(pin, ctl.signal);
    } catch (e) {
      if (ctl.signal.aborted) return;
      return setError(errorMessage(e));
    }
    if (ctl.signal.aborted) return;
    setPin('');
    setPin2('');
    try {
      await navigator.storage?.persist?.().catch(() => false);
      await onKey(keys);
    } catch (e) {
      console.error(e instanceof Error ? e.name : typeof e);
      setReceived(null);
      setCode(null);
      setError('Aparelho adicionado, mas não foi possível entrar. Feche e abra o app e use o PIN novo.');
    }
  };

  // Prazo da tela do PIN: passou, descarta tudo e volta ao início com o aviso.
  useEffect(() => {
    if (!received) return;
    const t = setTimeout(() => {
      void received.discard();
      abort.current?.abort();
      setReceived(null);
      setCode(null);
      setPin('');
      setPin2('');
      setError(EXPIRED_TEXT);
    }, Math.max(0, received.expiresAt - Date.now()));
    return () => clearTimeout(t);
  }, [received]);

  const cancel = () => {
    abort.current?.abort();
    const r = received;
    setReceived(null);
    setCode(null);
    setPin('');
    setPin2('');
    void r?.discard(); // já confirmado no servidor: sai de lá
  };

  if (received) {
    return (
      <main class="auth">
        <h1>Entrar num condomínio</h1>
        <p>
          Condomínio <strong data-testid="join-condo-label">{received.condoLabel}</strong>
        </p>
        <p class="warning">Confira se é o mesmo identificador que aparece em Ajustes no aparelho que mostrou o QR. Se for outro, toque em Cancelar.</p>
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <p class="muted">{SYNC_PIN_MESSAGE} Este PIN vale só neste aparelho.</p>
          <PinField value={pin} onInput={setPin} placeholder="Novo PIN" isNew autoFocus />
          <PinField value={pin2} onInput={setPin2} placeholder="Repita o PIN" isNew />
          {error && (
            <p class="error" role="alert">
              {error}
            </p>
          )}
          <AsyncButton type="submit" class="btn btn--primary" onClick={create} disabled={!pin || !pin2}>
            Criar PIN e entrar
          </AsyncButton>
        </form>
        <button type="button" class="btn" onClick={cancel}>
          Cancelar
        </button>
      </main>
    );
  }

  if (code !== null) {
    return (
      <main class="auth">
        <h1>Entrar num condomínio</h1>
        <p>No aparelho que mostrou o QR, digite este código:</p>
        <p class="join-code" data-testid="join-code">
          {formatConfirmationCode(code)}
        </p>
        <p class="muted" data-testid="join-status">
          Aguardando a confirmação… O QR vale 5 minutos.
        </p>
        <button type="button" class="btn" onClick={cancel}>
          Cancelar
        </button>
      </main>
    );
  }

  return (
    <main class="auth">
      <h1>Entrar num condomínio</h1>
      <p>Num aparelho que já sincroniza, abra Ajustes e toque em Adicionar aparelho. Depois leia o QR aqui.</p>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        {camera ? (
          <>
            <Scanner
              onScan={(text) => {
                setQr(text);
                setCamera(false);
              }}
            />
            <button type="button" class="btn" onClick={() => setCamera(false)}>
              Fechar a câmera
            </button>
          </>
        ) : (
          <button type="button" class="btn" onClick={() => setCamera(true)}>
            Ler o QR com a câmera
          </button>
        )}
        <input
          type="text"
          value={qr}
          maxLength={256}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellcheck={false}
          placeholder="ou cole o texto do QR"
          aria-label="Texto do QR"
          onInput={(e) => setQr(e.currentTarget.value)}
        />
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <AsyncButton type="submit" class="btn btn--primary" onClick={start} disabled={!qr.trim()}>
          Continuar
        </AsyncButton>
      </form>
      <button type="button" class="btn btn--ghost" onClick={onCancel}>
        Voltar
      </button>
    </main>
  );
}
