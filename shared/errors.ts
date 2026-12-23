/**
 * Erro cuja mensagem foi escrita para o usuário final (pt-BR, sem detalhes internos).
 * Qualquer outro erro aparece na tela como mensagem genérica. Compartilhado por app e servidor.
 */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/** Texto padrão da recusa por papel. */
export const PERMISSION_TEXT = 'Você não tem permissão para fazer isso.';

/** O papel de quem agiu não permite a ação (decidido no servidor com `can`/`canManage`). */
export class PermissionError extends UserError {
  constructor(message: string = PERMISSION_TEXT) {
    super(message);
    this.name = 'PermissionError';
  }
}
