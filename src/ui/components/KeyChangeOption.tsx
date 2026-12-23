/** Texto da operação longa (várias derivações de senha e recifragem): o porteiro não deve fechar o app no meio. */
export const LONG_OPERATION_TEXT = 'Não feche o app. Isso pode levar alguns segundos.';

/** Progresso sempre no DOM (leitor de tela anuncia cada etapa); `busy` marca a operação longa. */
export function ProgressStatus({ text, busy }: { text: string; busy: boolean }) {
  return (
    <p class="muted" role="status" aria-live="polite" aria-atomic="true" data-testid="progresso">
      {busy ? `${text ? `${text} ` : ''}${LONG_OPERATION_TEXT}` : ''}
    </p>
  );
}

/**
 * "Trocar a chave agora (recomendado)": caixa das operações que tiram o acesso de alguém (remover senha, remover pessoa, aposentar a
 * senha da portaria). Marcada por padrão quando dá para trocar (sem sincronização e sem a senha da portaria); com sincronização ou com
 * a senha da portaria ainda valendo (R10) a troca fica indisponível e o texto diz o que fazer.
 */
export function KeyChangeOption({
  checked,
  onChange,
  syncing,
  sharedLives,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  syncing: boolean;
  sharedLives: boolean;
  disabled?: boolean;
}) {
  const unavailable = syncing || sharedLives;
  return (
    <div class="stack">
      <label class="field field--check">
        <input type="checkbox" checked={checked && !unavailable} disabled={unavailable || disabled} onChange={(e) => onChange(e.currentTarget.checked)} />
        Trocar a chave agora (recomendado)
      </label>
      {syncing && <p class="warning">Com sincronização não dá para trocar a chave aqui. Repita em cada aparelho. Depois troque a chave do condomínio.</p>}
      {!syncing && sharedLives && <p class="warning">A senha da portaria ainda vale. Aposente-a antes para poder trocar a chave.</p>}
      {!unavailable && !checked && <p class="warning">Sem trocar a chave, quem tem uma cópia antiga dos dados continua lendo o que ela tinha.</p>}
    </div>
  );
}
