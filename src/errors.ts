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

/** Há telefones gravados que não decifram ou são inválidos; a saída é apagar todos. */
export class UnreadableContactsError extends UserError {
  constructor() {
    super('Há telefones ilegíveis. Use "Apagar todos os telefones".');
    this.name = 'UnreadableContactsError';
  }
}

/** Outra janela trocou o PIN, restaurou ou apagou os dados: a sessão desta janela não vale mais. */
export class VaultChangedError extends UserError {
  constructor() {
    super('Os dados foram alterados em outra janela. Entre de novo.');
    this.name = 'VaultChangedError';
  }
}
