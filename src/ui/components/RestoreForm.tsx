import { useEffect, useState } from 'preact/hooks';
import type { SyncController } from '../../db/sync-controller';
import { AsyncButton, useNotify } from '../common';

/**
 * Tela de recadastro (`403 revoked` com `reason=restore`, docs/arquitetura-sync.md 3.8, item 6). O servidor foi restaurado
 * de um backup: este aparelho só espera o código de recadastro do administrador. Nunca manda parear de novo, porque os
 * dados e a chave daqui continuam valendo.
 */
export function RestoreForm({ sync }: { sync: SyncController }) {
  const notify = useNotify();
  const [code, setCode] = useState('');
  // O código de recadastro não fica na memória depois que a tela sai.
  useEffect(() => () => setCode(''), []);
  return (
    <div class="stack" data-testid="restore-form">
      <h4>Recadastrar este aparelho</h4>
      <p class="muted">Os registros deste aparelho continuam aqui. O administrador gera o código de recadastro no servidor.</p>
      <label class="field">
        Código de recadastro
        <input
          type="text"
          value={code}
          maxLength={64}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellcheck={false}
          aria-label="Código de recadastro"
          onInput={(e) => setCode(e.currentTarget.value)}
        />
      </label>
      <AsyncButton
        class="btn btn--primary"
        disabled={!code.trim()}
        onClick={async () => {
          await sync.reenroll(code);
          setCode('');
          notify('Aparelho recadastrado. Gere um novo código de recuperação em Segurança.');
        }}
      >
        Recadastrar
      </AsyncButton>
    </div>
  );
}
