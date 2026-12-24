import { describe, expect, it } from 'vitest';
import { inviteLink, inviteMessage, readInviteFragment, withoutFragment } from '../src/domain/invite-link';
import { usesBackgroundGuard } from '../src/domain/session-guard';

const CODE = 'AbCdEfGhIjKlMnOpQr-_12';

describe('fragmento do convite', () => {
  it('lê o código do #convite= e ignora outros fragmentos', () => {
    expect(readInviteFragment(`#convite=${CODE}`)).toEqual({ found: true, code: CODE });
    expect(readInviteFragment('')).toEqual({ found: false, code: null });
    expect(readInviteFragment('#outro=1')).toEqual({ found: false, code: null });
    expect(readInviteFragment(`#x&convite=${CODE}`)).toEqual({ found: false, code: null });
  });
  it('código malformado é "encontrado" sem código (a tela mostra Convite inválido)', () => {
    for (const bad of ['#convite=', '#convite=curto', `#convite=${CODE}x`, `#convite=${CODE.slice(1)}!`, `#convite=${CODE}&a=1`]) {
      expect(readInviteFragment(bad)).toEqual({ found: true, code: null });
    }
  });
  it('a barra de endereço volta sem o fragmento, mantendo caminho e query', () => {
    expect(withoutFragment('/app/', '?a=1')).toBe('/app/?a=1');
    expect(withoutFragment('/', '')).toBe('/');
  });
  it('monta o link e a mensagem; o código nunca entra em query', () => {
    const link = inviteLink('https://portaria.exemplo/app/#velho', CODE);
    expect(link).toBe(`https://portaria.exemplo/app/#convite=${CODE}`);
    expect(link).not.toContain('?');
    expect(inviteMessage(link, 72)).toContain(link);
    expect(readInviteFragment(new URL(link).hash).code).toBe(CODE);
  });
});

describe('sessão do morador', () => {
  it('sem logout ao fechar nem prazo de 60 s em segundo plano: só a equipe usa a guarda', () => {
    expect(usesBackgroundGuard('morador')).toBe(false);
    for (const r of ['sindico', 'subsindico', 'porteiro']) expect(usesBackgroundGuard(r)).toBe(true);
  });
});
