/**
 * Aviso para a tela de entrada, que sobrevive ao bloqueio (a sessão acaba, a tela troca). Só texto fixo, nunca dado pessoal.
 * Quem cria (cartão do síndico) chama `setEntryNotice`; a tela de entrada o mostra e o apaga no sucesso (`clearEntryNotice`).
 */
let notice = '';

export const setEntryNotice = (text: string): void => {
  notice = text;
};
export const readEntryNotice = (): string => notice;
export const clearEntryNotice = (): void => {
  notice = '';
};
