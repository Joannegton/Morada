import { UnknownVaultVersionError, VaultTamperedError } from '../errors';

/** `tampered`: cabeçalho alterado (assinatura, formato, rebaixamento). `newer`: versão que este app não conhece (app mais novo em outra aba). */
export interface TamperedInfo {
  kind: 'tampered' | 'newer';
  message: string;
}

const TAMPERED_TEXT = 'Os dados deste aparelho podem ter sido alterados. Não use mais este aparelho e chame o síndico antes de apagar.';
const NEWER_TEXT = 'Este aparelho tem dados de uma versão mais nova do app. Recarregue a página. Se continuar assim, chame o síndico.';

/** Cabeçalho do cofre adulterado ou de versão desconhecida: o que a fase `tampered` mostra. null para qualquer outro erro. */
export function tamperedInfo(e: unknown): TamperedInfo | null {
  if (e instanceof VaultTamperedError) return { kind: 'tampered', message: TAMPERED_TEXT };
  if (e instanceof UnknownVaultVersionError) return { kind: 'newer', message: NEWER_TEXT };
  return null;
}
