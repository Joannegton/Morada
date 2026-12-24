import { describe, expect, it } from 'vitest';
import { auditSentence } from '../src/domain/audit-label';

describe('auditSentence', () => {
  it('diz quem fez o quê com quem', () => {
    expect(auditSentence({ actorKind: 'usuario', actor: 'Ana', action: 'usuario-criado', target: 'João' })).toBe('Ana criou a conta de João.');
    expect(auditSentence({ actorKind: 'usuario', actor: 'Ana', action: 'senha-trocada', target: null })).toBe('Ana trocou a própria senha.');
  });
  it('suporte e sistema aparecem como tal', () => {
    expect(auditSentence({ actorKind: 'suporte', actor: 'op1', action: 'senha-redefinir', target: 'Ana' })).toBe('Suporte (op1) redefiniu a senha de Ana.');
    expect(auditSentence({ actorKind: 'sistema', actor: null, action: 'login-ataque', target: 'Ana' })).toBe('Muitas tentativas de entrar numa conta: Ana.');
  });
  it('ação sem rótulo mostra texto genérico, nunca o código', () => {
    expect(auditSentence({ actorKind: 'usuario', actor: null, action: 'coisa-nova', target: null })).toBe('Alguém fez uma operação.');
    expect(auditSentence({ actorKind: 'suporte', actor: 'op1', action: 'titular-excluir', target: 'Ana' })).toBe('Suporte (op1) atendeu um pedido de titular de dados sobre Ana.');
    expect(auditSentence({ actorKind: 'suporte', actor: 'op1', action: 'confirmacao-x', target: null })).not.toContain('confirmacao-x');
    for (const a of ['sindico-substituir', 'sessoes-derrubar', 'condo-suspender', 'leitura']) {
      expect(auditSentence({ actorKind: 'suporte', actor: null, action: a, target: null })).not.toContain(a);
    }
  });
});
