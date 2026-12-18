/**
 * Erro cuja mensagem foi escrita para o usuário final (pt-BR, sem detalhes internos).
 * Qualquer outro erro aparece na tela como mensagem genérica.
 */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}
