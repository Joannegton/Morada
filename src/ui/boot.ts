/** Mensagem para quando o banco não abre (só texto; nunca detalhes internos). */
export function openErrorMessage(e: unknown): string {
  if (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'VersionError') {
    return 'O app foi atualizado. Recarregue a página.';
  }
  return 'Não foi possível abrir o armazenamento. Saia da aba anônima e tente de novo.';
}
