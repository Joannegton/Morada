import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { Me } from '../api/auth';
import { EquipeConta } from './screens/EquipeConta';

/**
 * "Conta" (Equipe, Auditoria, Minha senha), isolada de `ClientApp`: o botão vai na topbar e a tela troca o conteúdo principal.
 * `me` nulo (sem sessão pronta) fecha a tela, para a próxima entrada começar em "Na portaria".
 */
export function useAccount(me: Me | null): { button: ComponentChildren; view: ComponentChildren | null } {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!me) setOpen(false);
  }, [me]);
  if (!me) return { button: null, view: null };
  return {
    button: (
      <button type="button" class="btn btn--ghost btn--small" onClick={() => setOpen((v) => !v)}>
        Conta
      </button>
    ),
    view: open ? <EquipeConta me={me} onBack={() => setOpen(false)} /> : null,
  };
}
