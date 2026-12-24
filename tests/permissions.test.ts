import { describe, expect, it } from 'vitest';
import { ACTIONS, can, canCreateUser, canManage, canManageRole, rank, ROLES, type Action, type Principal, type Role } from '../shared/domain/permissions.ts';
import { PermissionError, UserError } from '../shared/errors.ts';

const EQUIPE: Role[] = ['sindico', 'subsindico', 'porteiro'];

const DIA_A_DIA: Action[] = ['receber', 'retirar', 'desfazer', 'corrigir-apto', 'cancelar', 'devolver', 'historico', 'copiar-listas', 'resumo-turno', 'avisar', 'bloquear', 'trocar-pessoa'];
const QUALQUER_CONTA: Action[] = ['trocar-minha-senha'];
const SO_MORADOR: Action[] = ['minhas-encomendas'];
const ADMINISTRACAO: Action[] = ['devolver-lote', 'corrigir-retirada', 'relatorios', 'exportar-csv', 'ajustes', 'lista-aptos', 'telefones', 'gerenciar-usuarios', 'redefinir-senha', 'convites-morador', 'auditoria'];

const p = (id: string, role: Role): Principal => ({ id, role });

describe('matriz de permissões', () => {
  it('as listas cobrem exatamente todas as ações, sem repetir', () => {
    const all = [...DIA_A_DIA, ...QUALQUER_CONTA, ...SO_MORADOR, ...ADMINISTRACAO];
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...ACTIONS].sort());
  });

  it.each(DIA_A_DIA)('%s: equipe sim, morador não', (a) => {
    for (const r of EQUIPE) expect(can(r, a)).toBe(true);
    expect(can('morador', a)).toBe(false);
  });

  it.each(QUALQUER_CONTA)('%s: todos os papéis', (a) => {
    for (const r of ROLES) expect(can(r, a)).toBe(true);
  });

  it.each(SO_MORADOR)('%s: só o morador', (a) => {
    for (const r of EQUIPE) expect(can(r, a)).toBe(false);
    expect(can('morador', a)).toBe(true);
  });

  it.each(ADMINISTRACAO)('%s: síndico e subsíndico sim, porteiro e morador não', (a) => {
    expect(can('sindico', a)).toBe(true);
    expect(can('subsindico', a)).toBe(true);
    expect(can('porteiro', a)).toBe(false);
    expect(can('morador', a)).toBe(false);
  });

  it('o conjunto de ações de cada papel é exatamente o esperado (lista, não contagem)', () => {
    const of = (r: Role) => ACTIONS.filter((x) => can(r, x)).sort();
    expect(of('sindico')).toEqual([...DIA_A_DIA, ...QUALQUER_CONTA, ...ADMINISTRACAO].sort());
    expect(of('subsindico')).toEqual([...DIA_A_DIA, ...QUALQUER_CONTA, ...ADMINISTRACAO].sort());
    expect(of('porteiro')).toEqual([...DIA_A_DIA, ...QUALQUER_CONTA].sort());
    expect(of('morador')).toEqual([...QUALQUER_CONTA, ...SO_MORADOR].sort());
  });

  it('subsíndico faz tudo o que o síndico faz (a diferença está só na hierarquia)', () => {
    for (const a of ACTIONS) expect(can('subsindico', a), a).toBe(can('sindico', a));
  });

  it('nenhuma ação de cofre, sincronização, pareamento ou troca de chave existe mais', () => {
    for (const a of ['backup', 'sincronizacao', 'parear', 'revogar', 'codigo-recuperacao', 'troca-chave', 'renovar-chave', 'reparar', 'apagar-tudo']) {
      expect(ACTIONS as readonly string[]).not.toContain(a);
    }
  });
});

describe('hierarquia', () => {
  it('rank: síndico > subsíndico > porteiro > morador (0)', () => {
    expect(rank('sindico')).toBeGreaterThan(rank('subsindico'));
    expect(rank('subsindico')).toBeGreaterThan(rank('porteiro'));
    expect(rank('porteiro')).toBeGreaterThan(rank('morador'));
    expect(rank('morador')).toBe(0);
  });

  it('canManageRole: só o nível de cima gerencia o de baixo', () => {
    const table: Record<Role, Record<Role, boolean>> = {
      sindico: { sindico: false, subsindico: true, porteiro: true, morador: true },
      subsindico: { sindico: false, subsindico: false, porteiro: true, morador: true },
      porteiro: { sindico: false, subsindico: false, porteiro: false, morador: false },
      morador: { sindico: false, subsindico: false, porteiro: false, morador: false },
    };
    for (const a of ROLES) for (const t of ROLES) expect(canManageRole(a, t), `${a} -> ${t}`).toBe(table[a][t]);
  });

  it('canManage: ninguém age sobre si', () => {
    for (const r of ROLES) expect(canManage(p('1', r), p('1', r)), r).toBe(false);
    expect(canManage(p('1', 'sindico'), p('1', 'porteiro'))).toBe(false); // mesmo id, papéis diferentes
  });

  it('canManage: com ids diferentes segue a hierarquia', () => {
    expect(canManage(p('a', 'sindico'), p('b', 'subsindico'))).toBe(true);
    expect(canManage(p('a', 'sindico'), p('b', 'sindico'))).toBe(false);
    expect(canManage(p('a', 'subsindico'), p('b', 'sindico'))).toBe(false);
    expect(canManage(p('a', 'subsindico'), p('b', 'subsindico'))).toBe(false);
    expect(canManage(p('a', 'subsindico'), p('b', 'porteiro'))).toBe(true);
    expect(canManage(p('a', 'subsindico'), p('b', 'morador'))).toBe(true);
    expect(canManage(p('a', 'porteiro'), p('b', 'morador'))).toBe(false);
    expect(canManage(p('a', 'morador'), p('b', 'morador'))).toBe(false);
  });

  it('canCreateUser: morador nunca por POST /users (só por convite)', () => {
    for (const a of ROLES) expect(canCreateUser(a, 'morador'), a).toBe(false);
    expect(canCreateUser('sindico', 'subsindico')).toBe(true);
    expect(canCreateUser('sindico', 'porteiro')).toBe(true);
    expect(canCreateUser('sindico', 'sindico')).toBe(false);
    expect(canCreateUser('subsindico', 'porteiro')).toBe(true);
    expect(canCreateUser('subsindico', 'subsindico')).toBe(false);
    expect(canCreateUser('subsindico', 'sindico')).toBe(false);
    expect(canCreateUser('porteiro', 'porteiro')).toBe(false);
  });
});

describe('erros compartilhados', () => {
  it('PermissionError é um UserError com mensagem padrão', () => {
    const e = new PermissionError();
    expect(e).toBeInstanceOf(UserError);
    expect(e.name).toBe('PermissionError');
    expect(e.message.length).toBeGreaterThan(0);
    expect(new PermissionError('x').message).toBe('x');
  });
});
