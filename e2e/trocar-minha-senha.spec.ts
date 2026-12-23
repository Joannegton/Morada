import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, PIN } from './helpers';

test.setTimeout(480_000);

const SENHA_SINDICO = 'Ponte de vidro 4829!';
const SENHA_SINDICO_NOVA = 'Sol de inverno 7301!';
const SENHA_BETO = 'Lua cheia 7301!';
const SENHA_BETO_NOVA = 'Rio manso 1928!';

async function entrar(page: Page, usuario: string, senha: string) {
  await page.getByPlaceholder('Usuário', { exact: true }).fill(usuario);
  await page.getByPlaceholder('Senha', { exact: true }).fill(senha);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

async function telaPrincipal(page: Page) {
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
}

async function ajustes(page: Page) {
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
}

async function registrarEncomenda(page: Page) {
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('BR123456789XX');
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill('101');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toContainText('1');
}

async function conferirEncomenda(page: Page) {
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
}

/** Promove o síndico (sem manter a senha da portaria) e entra como ele em Ajustes. */
async function promover(page: Page) {
  await ajustes(page);
  const promover = page.getByTestId('sindico-pin-card');
  await promover.getByLabel('Nome do síndico').fill('Ana Síndica');
  await promover.getByPlaceholder('Usuário do síndico').fill('ana.sindica');
  await promover.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(SENHA_SINDICO);
  await promover.getByPlaceholder('Repita a nova senha', { exact: true }).fill(SENHA_SINDICO);
  await promover.getByPlaceholder('Senha da portaria (a que você usa hoje)').fill(PIN);
  await promover.getByRole('button', { name: 'Criar acesso do síndico' }).click();
  await expect(page.getByPlaceholder('Usuário', { exact: true })).toBeVisible({ timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await ajustes(page);
}

/** O síndico cadastra o Beto e cria a senha dele (a pessoa digita na tela cheia); termina na tela de entrada. */
async function criarPorteiro(page: Page) {
  const equipe = page.getByTestId('equipe');
  await equipe.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await equipe.getByLabel('Nome', { exact: true }).fill('Beto Porteiro');
  await equipe.getByLabel('Usuário (opcional)').fill('beto.porteiro');
  await equipe.getByLabel('Senha atual para salvar a equipe').fill(SENHA_SINDICO);
  await equipe.getByRole('button', { name: 'Salvar' }).click();
  await expect(equipe).toContainText('Beto Porteiro', { timeout: 120_000 });
  await equipe.getByRole('button', { name: 'Criar senha neste aparelho, Beto Porteiro' }).click();
  await equipe.getByLabel('Digite a sua senha de administrador').fill(SENHA_SINDICO);
  await equipe.getByRole('button', { name: 'Continuar' }).click();
  const tela = page.getByRole('dialog');
  await expect(tela).toBeVisible({ timeout: 120_000 });
  await tela.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_BETO);
  await tela.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_BETO);
  await tela.getByRole('button', { name: 'Criar senha' }).click();
  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha criada.', { timeout: 120_000 });
}

test('porteiro troca a própria senha com o síndico confirmando; a antiga deixa de entrar', async ({ page }) => {
  await criarPinEOperador(page);
  await promover(page);

  await criarPorteiro(page);

  // Beto entra e troca a própria senha.
  await entrar(page, 'beto.porteiro', SENHA_BETO);
  await telaPrincipal(page);
  await ajustes(page);
  const cartao = page.getByTestId('trocar-minha-senha');
  await expect(cartao).toContainText('8 caracteres ou mais, com número, letra maiúscula e caractere especial');
  await expect(cartao.getByLabel('Trocar também a chave')).toHaveCount(0);
  await expect(cartao).toContainText('Se o celular oferecer salvar a senha, toque em Nunca.');
  await cartao.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_BETO); // igual à atual: recusada
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_BETO);
  await cartao.getByPlaceholder('Senha atual').fill(SENHA_BETO);
  await cartao.getByRole('button', { name: 'Continuar' }).click();
  await expect(page.getByText('A senha nova precisa ser diferente da atual.')).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('confirmar-sindico')).toHaveCount(0);
  // Senhas diferentes: aviso ao vivo e nada é entregue.
  await cartao.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_BETO_NOVA);
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_BETO_NOVA + 'x');
  await expect(cartao.getByRole('alert')).toContainText('As senhas não conferem.');
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_BETO_NOVA);
  await cartao.getByPlaceholder('Senha atual').fill(SENHA_BETO);
  await cartao.getByRole('button', { name: 'Continuar' }).click();

  // Esc no diálogo cancela sem bloquear: volta ao formulário.
  await expect(page.getByTestId('confirmar-sindico')).toBeVisible({ timeout: 120_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('confirmar-sindico')).toHaveCount(0);
  await expect(page.getByText('Cancelado. Devolva o celular ao porteiro.')).toBeVisible();
  await expect(cartao).toBeVisible();
  await cartao.getByPlaceholder('Senha atual').fill(SENHA_BETO);
  await cartao.getByRole('button', { name: 'Continuar' }).click();

  // Entrega o celular ao síndico: senha dele errada é recusada, a certa grava.
  const confirmar = page.getByTestId('confirmar-sindico');
  await expect(confirmar).toBeVisible({ timeout: 120_000 });
  expect(await confirmar.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(confirmar).toContainText('Entregue o celular ao síndico para confirmar');
  await confirmar.getByPlaceholder('Usuário do síndico').fill('ana.sindica');
  await confirmar.getByPlaceholder('Senha do síndico').fill('errada errada 12');
  await confirmar.getByRole('button', { name: 'Confirmar troca' }).click();
  await expect(confirmar.getByRole('alert')).toContainText('Usuário ou senha do síndico incorretos. Tente de novo.', { timeout: 120_000 });
  await confirmar.getByPlaceholder('Senha do síndico').fill(SENHA_SINDICO);
  await confirmar.getByRole('button', { name: 'Confirmar troca' }).click();

  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha trocada. Devolva o celular ao porteiro, que entra com a senha nova.', { timeout: 120_000 });
  await entrar(page, 'beto.porteiro', SENHA_BETO);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'beto.porteiro', SENHA_BETO_NOVA);
  await telaPrincipal(page);
});

test('síndico troca a própria senha, sem terceiro, e pode trocar a chave junto', async ({ page }) => {
  await criarPinEOperador(page);
  await registrarEncomenda(page);
  await promover(page);

  const cartao = page.getByTestId('trocar-minha-senha');
  await expect(cartao).toContainText('12 caracteres ou mais, com número, letra maiúscula e caractere especial');
  await expect(cartao.getByLabel('Trocar também a chave')).toBeVisible(); // única senha do aparelho, sem sincronização
  await cartao.getByPlaceholder('Senha nova', { exact: true }).fill('curta 1234');
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill('curta 1234');
  await cartao.getByPlaceholder('Senha atual').fill(SENHA_SINDICO);
  await cartao.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(cartao.getByRole('alert')).toContainText('12');
  await cartao.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_SINDICO_NOVA);
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_SINDICO_NOVA);
  await cartao.getByLabel('Trocar também a chave').check();
  await cartao.getByRole('button', { name: 'Trocar senha' }).click();

  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha trocada. Entre com a senha nova.', { timeout: 240_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO_NOVA);
  await telaPrincipal(page);
  await conferirEncomenda(page); // os dados foram recifrados com a chave nova e seguem legíveis
});

test('síndico com outras senhas no aparelho: sem troca de chave, com o aviso, e troca a própria', async ({ page }) => {
  await criarPinEOperador(page);
  await promover(page);
  await criarPorteiro(page);
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await ajustes(page);
  const cartao = page.getByTestId('trocar-minha-senha');
  await expect(cartao.getByLabel('Trocar também a chave')).toHaveCount(0);
  await expect(cartao).toContainText('Quem viu a senha antiga e copiou o aparelho ainda abre essa cópia.');
  await cartao.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_SINDICO_NOVA);
  await cartao.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_SINDICO_NOVA);
  await cartao.getByPlaceholder('Senha atual').fill(SENHA_SINDICO);
  await cartao.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha trocada. Entre com a senha nova.', { timeout: 240_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO_NOVA);
  await telaPrincipal(page);
});
