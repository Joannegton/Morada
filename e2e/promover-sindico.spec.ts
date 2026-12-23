import { expect, test } from '@playwright/test';
import { criarPinEOperador, irParaAjustes, PIN } from './helpers';

test.setTimeout(240_000);

const SENHA_SINDICO = 'Ponte de vidro 4829!';

test('Setup, cartão do síndico, promove, bloqueia e entra com usuário e senha', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);

  const cartao = page.getByTestId('sindico-pin-card');
  await expect(cartao.getByRole('heading', { name: 'Crie o acesso do síndico' })).toBeVisible();
  await expect(cartao).toContainText('Se o celular oferecer salvar a senha, toque em Nunca.');
  await expect(cartao).toContainText('Sem a opção abaixo, a senha da portaria deixa de valer neste aparelho.');
  await expect(cartao.getByPlaceholder('Nova senha do síndico', { exact: true })).toHaveAttribute('autocomplete', 'new-password');
  await expect(cartao).toContainText('12 caracteres ou mais, com número, letra maiúscula e caractere especial');
  const botao = cartao.getByRole('button', { name: 'Criar acesso do síndico' });
  await expect(botao).toBeDisabled();
  await expect(cartao).toContainText('Falta:');

  await cartao.getByLabel('Nome do síndico').fill('Ana Síndica');
  await cartao.getByPlaceholder('Usuário do síndico').fill('Ana.Sindica');
  await cartao.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(SENHA_SINDICO);
  await cartao.getByPlaceholder('Repita a nova senha', { exact: true }).fill('outra coisa qualquer');
  await expect(cartao).toContainText('As senhas não conferem.');
  await cartao.getByPlaceholder('Repita a nova senha', { exact: true }).fill(SENHA_SINDICO);
  await expect(cartao.getByTestId('usuario-normalizado')).toContainText('ana.sindica');

  // Senha da portaria errada: erro na tela, os outros campos continuam preenchidos.
  const portaria = cartao.getByPlaceholder('Senha da portaria (a que você usa hoje)');
  await portaria.fill('senha errada 123');
  await botao.click();
  await expect(cartao.getByRole('alert').filter({ hasText: 'Senha da portaria incorreta.' })).toBeVisible({ timeout: 60_000 });
  await expect(cartao.getByPlaceholder('Usuário do síndico')).toHaveValue('Ana.Sindica');
  await expect(cartao.getByPlaceholder('Nova senha do síndico', { exact: true })).toHaveValue(SENHA_SINDICO);
  await expect(portaria).toHaveValue('');

  // Senha do síndico curta: erro da regra, sem bloquear nada.
  await portaria.fill(PIN);
  await cartao.getByPlaceholder('Nova senha do síndico', { exact: true }).fill('curta demai');
  await cartao.getByPlaceholder('Repita a nova senha', { exact: true }).fill('curta demai');
  await botao.click();
  await expect(cartao.getByRole('alert').filter({ hasText: /pelo menos 12 caracteres/ })).toBeVisible({ timeout: 60_000 });

  await cartao.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(SENHA_SINDICO);
  await cartao.getByPlaceholder('Repita a nova senha', { exact: true }).fill(SENHA_SINDICO);
  await portaria.fill(PIN);
  await botao.click();

  // O app bloqueia e pede usuário e senha, com o aviso e o foco no Usuário.
  const usuario = page.getByPlaceholder('Usuário', { exact: true });
  const senha = page.getByPlaceholder('Senha', { exact: true });
  await expect(usuario).toBeVisible({ timeout: 120_000 });
  await expect(usuario).toBeFocused();
  await expect(page.getByTestId('aviso-entrada')).toContainText('Acesso do síndico criado. Entre com o usuário e a senha novos.');

  // A senha antiga da portaria não entra (nem como "portaria").
  await usuario.fill('portaria');
  await senha.fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 60_000 });

  // O síndico entra direto: não pergunta "Quem está no turno?" e o cartão some.
  await usuario.fill('ana.sindica');
  await senha.fill(SENHA_SINDICO);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await expect(page.getByText(/Você entrou como/)).toContainText('Ana Síndica');
  await expect(page.getByTestId('sindico-pin-card')).toHaveCount(0);
});
