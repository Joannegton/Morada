import type { StaffRole } from './staff.ts';

/**
 * Matriz de permissões por papel. Regra pura, sem DOM e sem banco.
 *
 * Decidida no servidor: toda rota declara sua `action` e passa por `can`/`canManage`. A tela só esconde.
 * Papéis: síndico, subsíndico, porteiro (equipe) e morador (rank 0, só consulta do próprio apto).
 */
export type Role = StaffRole | 'morador';

export const ROLES: readonly Role[] = ['sindico', 'subsindico', 'porteiro', 'morador'];

/** Quem pode ser alvo de `canManage`: id da conta e papel. */
export interface Principal {
  id: string;
  role: Role;
}

/** Tudo o que a matriz decide. */
export type Action =
  // Dia a dia da portaria (equipe toda), uma encomenda por vez.
  | 'receber'
  | 'retirar'
  | 'desfazer'
  | 'corrigir-apto'
  | 'cancelar'
  | 'devolver'
  | 'historico'
  | 'copiar-listas'
  | 'resumo-turno'
  | 'avisar'
  | 'bloquear'
  | 'trocar-pessoa'
  // Qualquer conta, só a própria.
  | 'trocar-minha-senha'
  // Só o morador: consulta do próprio apto.
  | 'minhas-encomendas'
  // Administração (síndico e subsíndico).
  | 'devolver-lote'
  | 'corrigir-retirada'
  | 'relatorios'
  | 'exportar-csv'
  | 'ajustes'
  | 'lista-aptos'
  | 'telefones'
  | 'gerenciar-usuarios'
  | 'redefinir-senha'
  | 'convites-morador'
  | 'auditoria';

export const ACTIONS: readonly Action[] = [
  'receber',
  'retirar',
  'desfazer',
  'corrigir-apto',
  'cancelar',
  'devolver',
  'historico',
  'copiar-listas',
  'resumo-turno',
  'avisar',
  'bloquear',
  'trocar-pessoa',
  'trocar-minha-senha',
  'minhas-encomendas',
  'devolver-lote',
  'corrigir-retirada',
  'relatorios',
  'exportar-csv',
  'ajustes',
  'lista-aptos',
  'telefones',
  'gerenciar-usuarios',
  'redefinir-senha',
  'convites-morador',
  'auditoria',
];

/** Nível de cada papel. Quem está acima gerencia quem está abaixo. Morador é 0. */
export function rank(role: Role): number {
  switch (role) {
    case 'sindico':
      return 3;
    case 'subsindico':
      return 2;
    case 'porteiro':
      return 1;
    case 'morador':
      return 0;
    default:
      return assertNever(role);
  }
}

/** Papel da equipe (síndico, subsíndico ou porteiro). */
const isStaff = (role: Role): role is StaffRole => role !== 'morador';

/** Administração: síndico e subsíndico. */
const isAdmin = (role: Role): boolean => role === 'sindico' || role === 'subsindico';

/**
 * Papel `actor` gerencia papel `target`? Só quem é da administração e tem nível MAIOR que o do alvo:
 * síndico gerencia subsíndico, porteiro e morador; subsíndico gerencia porteiro e morador; porteiro e morador ninguém.
 * Subsíndico nunca mexe em síndico nem em outro subsíndico. Não olha ids: para a regra "ninguém age sobre si" use `canManage`.
 */
export function canManageRole(actor: Role, target: Role): boolean {
  return isAdmin(actor) && rank(actor) > rank(target);
}

/** `actor` age sobre `target`? Igual a `canManageRole`, e nunca sobre a própria conta (S16). */
export function canManage(actor: Principal, target: Principal): boolean {
  return actor.id !== target.id && canManageRole(actor.role, target.role);
}

/**
 * `actor` pode criar uma conta com o papel `target` por `POST /users`? Morador nunca: só nasce por convite (S16).
 * Fora isso, vale `canManageRole`.
 */
export function canCreateUser(actor: Role, target: Role): boolean {
  return isStaff(target) && canManageRole(actor, target);
}

/** `true` se o papel pode fazer a ação. Exaustivo: ação nova sem regra não compila. */
export function can(role: Role, action: Action): boolean {
  switch (action) {
    // Dia a dia: a equipe toda; morador não.
    case 'receber':
    case 'retirar':
    case 'desfazer':
    case 'corrigir-apto':
    case 'cancelar':
    case 'devolver':
    case 'historico':
    case 'copiar-listas':
    case 'resumo-turno':
    case 'avisar':
    case 'bloquear':
    case 'trocar-pessoa':
      return isStaff(role);
    // Qualquer conta troca a própria senha.
    case 'trocar-minha-senha':
      return true;
    case 'minhas-encomendas':
      return role === 'morador';
    // Administração (síndico e subsíndico).
    case 'devolver-lote':
    case 'corrigir-retirada':
    case 'relatorios':
    case 'exportar-csv':
    case 'ajustes':
    case 'lista-aptos':
    case 'telefones':
    case 'gerenciar-usuarios':
    case 'redefinir-senha':
    case 'convites-morador':
    case 'auditoria':
      return isAdmin(role);
    default:
      return assertNever(action);
  }
}

function assertNever(x: never): never {
  throw new Error(`Caso não tratado: ${String(x)}`);
}
