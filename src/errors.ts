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

/** A troca de chave pendente (ID-040) existe mas não abre com o PIN certo do cofre (registro ou conteúdo selado quebrados). */
export class RotationUnreadableError extends UserError {
  constructor() {
    super('A troca de chave pendente não pode ser lida neste aparelho.');
    this.name = 'RotationUnreadableError';
  }
}

/** A troca de chave pendente já foi aplicada pelo servidor: descartá-la perderia o único acesso com o código novo. */
export class RotationAppliedError extends UserError {
  constructor() {
    super('Troca aplicada no servidor. Desbloqueie e conclua agora.');
    this.name = 'RotationAppliedError';
  }
}

/** Há telefones gravados que não decifram ou são inválidos; a saída é apagar todos. */
export class UnreadableContactsError extends UserError {
  constructor() {
    super('Há telefones ilegíveis. Use "Apagar todos os telefones".');
    this.name = 'UnreadableContactsError';
  }
}

/** O PIN digitado para abrir o arquivo de backup não confere. Não é tentativa de PIN do aparelho: não entra no bloqueio. */
export class WrongBackupPinError extends UserError {
  constructor() {
    super('Senha do backup incorreta.');
    this.name = 'WrongBackupPinError';
  }
}

/** Outra janela trocou o PIN, restaurou ou apagou os dados: a sessão desta janela não vale mais. */
export class VaultChangedError extends UserError {
  constructor() {
    super('Os dados foram alterados em outra janela. Entre de novo.');
    this.name = 'VaultChangedError';
  }
}

/** Base dos erros do transporte de sincronização. Nunca carrega token, chave nem corpo da resposta. */
export class SyncError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

/** Falha transitória: rede, timeout, 5xx, resposta fora do formato ou 401/403 que não vieram do servidor. Tenta de novo com recuo. */
export class SyncTransientError extends SyncError {
  constructor(message = 'Sem conexão com o servidor. Tentaremos de novo.') {
    super(message);
    this.name = 'SyncTransientError';
  }
}

/** A requisição foi cancelada por `abortAll` (app bloqueado). Não é falha do servidor: não gera recuo nem aviso. */
export class SyncAbortedError extends SyncError {
  constructor() {
    super('Sincronização interrompida.');
    this.name = 'SyncAbortedError';
  }
}

export type SyncAuthCode = 'unauthorized' | 'revoked' | 'pending';

/** 401/403 com JSON válido e `error` conhecido. Só isto suspende a sincronização (3.8); nunca apaga dado. */
export class SyncAuthError extends SyncError {
  constructor(
    public readonly status: 401 | 403,
    public readonly code: SyncAuthCode,
    /** Só em `revoked`: motivo e data informados pelo servidor, já validados. */
    public readonly reason: string | null = null,
    public readonly on: string | null = null,
  ) {
    super('Este aparelho não tem mais acesso à sincronização.');
    this.name = 'SyncAuthError';
  }
}

/** 410: o cursor ficou para trás do GC. O motor faz o resync completo. */
export class SyncResyncRequiredError extends SyncError {
  constructor(
    public readonly epoch: string,
    public readonly head: number,
  ) {
    super('Sincronização precisa recomeçar.');
    this.name = 'SyncResyncRequiredError';
  }
}

/** 409 `key_mismatch`: a chave do condomínio mudou (ou o servidor voltou no tempo, se o epoch for novo). */
export class SyncKeyMismatchError extends SyncError {
  constructor(
    public readonly epoch: string,
    public readonly head: number,
  ) {
    super('A chave do condomínio mudou.');
    this.name = 'SyncKeyMismatchError';
  }
}

/** 429: espere `retryAfterSec` segundos antes de tentar de novo. */
export class SyncRateLimitedError extends SyncError {
  constructor(
    public readonly retryAfterSec: number,
    /** `error` do corpo, quando válido (`revoke_limit` e `add_limit` não são o limite por minuto). */
    public readonly code: string | null = null,
  ) {
    super('Muitas tentativas. Aguarde um pouco.');
    this.name = 'SyncRateLimitedError';
  }
}

/** Erro do servidor com `error` conhecido que não tem tratamento próprio (400, 403 recovery_auth_required, 404, 409 outros, 413). */
export class SyncApiError extends SyncError {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super('O servidor recusou o pedido.');
    this.name = 'SyncApiError';
  }
}

/** O corpo do pedido passa do limite do servidor (2 MiB): não adianta tentar de novo; o motor deve dividir o lote. */
export class SyncPayloadTooLargeError extends SyncError {
  constructor() {
    super('Pedido grande demais para enviar.');
    this.name = 'SyncPayloadTooLargeError';
  }
}

/** O cabeçalho do cofre com fechaduras não confere com a assinatura do administrador: foi alterado fora do app. */
export class VaultTamperedError extends UserError {
  constructor() {
    super('Este aparelho foi alterado fora do app. Não digite a senha de novo. Chame o síndico.');
    this.name = 'VaultTamperedError';
  }
}

/** O cabeçalho do cofre é de uma versão que este app não conhece (app mais novo em outra aba, ou dado alterado). */
export class UnknownVaultVersionError extends UserError {
  constructor() {
    super('O app foi atualizado. Recarregue a página.');
    this.name = 'UnknownVaultVersionError';
  }
}

/** Há registros no aparelho, mas nenhum abre com a chave do cofre (cabeçalho reposto, PIN antigo ou M imposto), ou a epoch local é maior. */
export class VaultKeyMismatchError extends UserError {
  constructor() {
    super('A chave do cofre não confere. Chame o síndico.');
    this.name = 'VaultKeyMismatchError';
  }
}

/** `ksPub` do servidor não bate com a que está cifrada em `sign` (ou `sign` não abre): o convite é recusado. */
export class SigningKeyMismatchError extends UserError {
  constructor() {
    super('Chave de assinatura do condomínio adulterada no servidor. Avise o administrador.');
    this.name = 'SigningKeyMismatchError';
  }
}

/** Projeção maior que a maior faixa da caixa (16 KiB): quem publica decide (dividir, recusar, avisar). */
export class UnitBoxTooLargeError extends UserError {
  constructor() {
    super('Apto com encomendas demais para publicar.');
    this.name = 'UnitBoxTooLargeError';
  }
}

/** O cartão do apto (com `members` e `revoked`) passou de 16 KiB. */
export class UnitCardTooLargeError extends UserError {
  constructor() {
    super('Cartão do apto cheio. Remova celulares antigos.');
    this.name = 'UnitCardTooLargeError';
  }
}

/** Cartão, caixa ou envelope fora do formato (campo inválido, id mal formado ou conteúdo grande demais). */
export class UnitFormatError extends UserError {
  constructor(message = 'Dados do apto fora do formato.') {
    super(message);
    this.name = 'UnitFormatError';
  }
}

/** A entrega de K_u foi recusada: o membro não bate com o cartão, ou está revogado. */
export class UnitDeliveryRefusedError extends UserError {
  constructor() {
    super('Entrega recusada: o celular não confere com o cartão do apto.');
    this.name = 'UnitDeliveryRefusedError';
  }
}

/** Há 400 celulares removidos deste apto em menos de 2 anos: não cabe mais um. */
export class UnitRevokedLimitError extends UserError {
  constructor() {
    super('Limite de celulares removidos deste apto atingido. Chame o síndico.');
    this.name = 'UnitRevokedLimitError';
  }
}
