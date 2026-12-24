/** Texto curto, em português, de cada ação da auditoria (a tela mostra "quem fez o quê com quem"). */
const LABELS: Record<string, string> = {
  'usuario-criado': 'criou a conta de',
  'usuario-renomeado': 'mudou o nome de',
  'papel-alterado': 'mudou o papel de',
  'senha-redefinida': 'redefiniu a senha de',
  'usuario-desativado': 'desativou',
  'usuario-reativado': 'reativou',
  'ajustes-alterados': 'mudou os ajustes do condomínio',
  'lista-aptos-alterada': 'mudou a lista de apartamentos',
  'planilha-exportada': 'baixou a planilha de encomendas',
  'telefone-alterado': 'mudou os telefones de um apartamento',
  'telefone-apagado': 'apagou os telefones de um apartamento',
  'retirada-corrigida': 'corrigiu o nome de quem retirou uma encomenda',
  'convite-criado': 'gerou um convite de morador para um apartamento',
  'convite-revogado': 'revogou um convite de morador',
  'convite-usado': 'aceitou o convite e criou a conta de',
  'morador-desativado': 'desativou o morador',
  'mudanca-apto': 'registrou a mudança de um apartamento',
  'senha-trocada': 'trocou a própria senha',
  'primeiro-acesso': 'entrou pela primeira vez com a senha provisória',
  'login-ataque': 'Muitas tentativas de entrar numa conta',
  'condo-criar': 'criou o condomínio',
  'sindico-criar': 'criou o síndico',
  'sindico-trocar': 'trocou o síndico',
  'sindico-substituir': 'substituiu o síndico',
  'condo-apagar': 'apagou o condomínio',
  'confirmacao-pedida': 'pediu confirmação de uma operação sobre',
  'confirmacao-usada': 'confirmou uma operação sobre',
  'excluir-registro': 'excluiu um registro a pedido de um titular',
  'exportacao-entregue': 'entregou uma exportação de dados',
  expurgo: 'rodou o expurgo de dados vencidos',
  recusado: 'teve um comando recusado',
  'sessoes-derrubar': 'encerrou as sessões de',
  'condo-suspender': 'suspendeu o condomínio',
  'condo-reativar': 'reativou o condomínio',
  'senha-redefinir': 'redefiniu a senha de',
  'usuario-desbloquear': 'desbloqueou a conta de',
  leitura: 'consultou dados',
  'expurgo-auditoria': 'apagou linhas antigas da auditoria',
};

/** Ações com prefixo (pedidos de titular e confirmações do suporte) e o texto genérico: nunca mostra o código cru. */
function labelByPrefix(action: string): string {
  if (action.startsWith('titular-')) return 'atendeu um pedido de titular de dados sobre';
  if (action.startsWith('confirmacao-')) return 'confirmou uma operação do suporte sobre';
  return 'fez uma operação';
}

export interface AuditLike {
  actorKind: 'usuario' | 'suporte' | 'sistema';
  actor: string | null;
  action: string;
  target: string | null;
}

/** Uma linha legível: "Maria criou a conta de João", "Suporte (op) redefiniu a senha de João", "Sistema: …". */
export function auditSentence(e: AuditLike): string {
  const what = LABELS[e.action] ?? labelByPrefix(e.action);
  const who = e.actorKind === 'suporte' ? `Suporte${e.actor ? ` (${e.actor})` : ''}` : e.actorKind === 'sistema' ? 'Sistema' : (e.actor ?? 'Alguém');
  if (e.action === 'login-ataque') return e.target ? `${what}: ${e.target}.` : `${what}.`;
  return e.target ? `${who} ${what} ${e.target}.` : `${who} ${what}.`;
}
