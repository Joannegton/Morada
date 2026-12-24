import { useRef, useState } from 'preact/hooks';
import { can } from '../../../shared/domain/permissions.ts';
import type { Me } from '../../api/auth';
import { Equipe } from './Equipe';
import { EquipeAuditoria } from './EquipeAuditoria';
import { EquipeSenha } from './EquipeSenha';

type Tab = 'equipe' | 'auditoria' | 'senha';

/** "Conta": Equipe e Auditoria (só administração, conforme `can`) e Trocar minha senha (todos). */
export function EquipeConta({ me, onBack }: { me: Me; onBack: () => void }) {
  const role = me.user.role;
  const tabs: { id: Tab; label: string }[] = [];
  if (can(role, 'gerenciar-usuarios')) tabs.push({ id: 'equipe', label: 'Equipe' });
  if (can(role, 'auditoria')) tabs.push({ id: 'auditoria', label: 'Auditoria' });
  if (can(role, 'trocar-minha-senha')) tabs.push({ id: 'senha', label: 'Minha senha' });
  const [tab, setTab] = useState<Tab>(tabs[0]?.id ?? 'senha');
  const provisionalOpen = useRef(false);
  /** Com a senha provisória na tela, sair dela a faz sumir: confirma antes. */
  const leaving = (go: () => void) => {
    if (provisionalOpen.current && !window.confirm('A senha some. Já anotou?')) return;
    go();
  };

  return (
    <section class="screen">
      <div class="row row--between">
        <h1>Conta</h1>
        <button type="button" class="btn btn--ghost btn--small" onClick={() => leaving(onBack)}>
          Voltar
        </button>
      </div>
      <div class="row" role="tablist" aria-label="Conta">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} class={`btn btn--small ${tab === t.id ? 'btn--primary' : ''}`} onClick={() => t.id !== tab && leaving(() => setTab(t.id))}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'equipe' && can(role, 'gerenciar-usuarios') && <Equipe me={me} onProvisionalOpen={(open) => (provisionalOpen.current = open)} />}
      {tab === 'auditoria' && can(role, 'auditoria') && <EquipeAuditoria />}
      {tab === 'senha' && <EquipeSenha me={me} />}
    </section>
  );
}
