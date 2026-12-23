import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, PIN } from './helpers';

test.setTimeout(480_000);

const SENHA_SINDICO = 'Ponte de vidro 4829!';
const SENHA_BETO = 'Lua cheia 7301!';
const SENHA_PORTARIA_NOVA = 'Chuva fina 519374!';

async function entrar(page: Page, usuario: string, senha: string) {
  await page.getByPlaceholder('Usuário', { exact: true }).fill(usuario);
  await page.getByPlaceholder('Senha', { exact: true }).fill(senha);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

async function bloquear(page: Page) {
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await expect(page.getByPlaceholder('Usuário', { exact: true })).toBeVisible();
}

async function telaPrincipal(page: Page) {
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
}

/** A encomenda registrada no começo continua na lista (os dados foram recifrados e seguem legíveis). */
async function conferirEncomenda(page: Page) {
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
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

async function promover(page: Page, opcoes: { manterPortaria?: boolean } = {}) {
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const promover = page.getByTestId('sindico-pin-card');
  await promover.getByLabel('Nome do síndico').fill('Ana Síndica');
  await promover.getByPlaceholder('Usuário do síndico').fill('ana.sindica');
  await promover.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(SENHA_SINDICO);
  await promover.getByPlaceholder('Repita a nova senha', { exact: true }).fill(SENHA_SINDICO);
  if (opcoes.manterPortaria) {
    await promover.getByLabel(/Os porteiros continuam com uma senha da portaria/).check();
    await promover.getByPlaceholder('Nova senha da portaria', { exact: true }).fill(SENHA_PORTARIA_NOVA);
    await promover.getByPlaceholder('Repita a nova senha da portaria', { exact: true }).fill(SENHA_PORTARIA_NOVA);
  }
  await promover.getByPlaceholder('Senha da portaria (a que você usa hoje)').fill(PIN);
  await promover.getByRole('button', { name: 'Criar acesso do síndico' }).click();
  await expect(page.getByPlaceholder('Usuário', { exact: true })).toBeVisible({ timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
}

test('síndico cria a senha do porteiro, ele entra por usuário e senha, e o síndico o remove com troca de chave', async ({ page }) => {
  await criarPinEOperador(page);
  await registrarEncomenda(page);
  await promover(page);

  // Cadastra o porteiro (com usuário).
  const equipe = page.getByTestId('equipe');
  await equipe.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await equipe.getByLabel('Nome', { exact: true }).fill('Beto Porteiro');
  await equipe.getByLabel('Usuário (opcional)').fill('beto.porteiro');
  await equipe.getByLabel('Senha atual para salvar a equipe').fill(SENHA_SINDICO);
  await equipe.getByRole('button', { name: 'Salvar' }).click();
  await expect(equipe).toContainText('Beto Porteiro', { timeout: 120_000 });
  await expect(equipe.getByTestId('sem-senha')).toHaveCount(1); // só o Beto; a síndica já tem
  await expect(equipe.getByTestId('tem-senha')).toHaveCount(1);

  // Passo 1: o administrador confirma. Passo 2: tela cheia para a pessoa; cancelar nela bloqueia o app.
  await equipe.getByRole('button', { name: 'Criar senha neste aparelho, Beto Porteiro' }).click();
  await equipe.getByLabel('Digite a sua senha de administrador').fill(SENHA_SINDICO);
  await equipe.getByRole('button', { name: 'Continuar' }).click();
  const tela = page.getByRole('dialog');
  await expect(tela).toBeVisible({ timeout: 120_000 });
  expect(await tela.evaluate((d) => d.matches(':modal'))).toBe(true); // showModal: fundo inerte
  await expect(tela).toContainText('Entregue o celular a Beto Porteiro');
  await expect(tela).not.toContainText('Ana');
  await expect(tela.getByLabel('Digite a sua senha de administrador')).toHaveCount(0); // o campo dele sumiu
  await page.keyboard.press('Escape'); // Esc cancela e bloqueia, como o botão
  await expect(page.getByPlaceholder('Usuário', { exact: true })).toBeVisible();
  await expect(page.getByTestId('aviso-entrada')).toContainText('Cancelado. Devolva o celular ao síndico.');
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();

  // De novo: agora a pessoa digita. Digitar a senha do síndico aqui não gera mensagem própria (nada compara com ela).
  await equipe.getByRole('button', { name: 'Criar senha neste aparelho, Beto Porteiro' }).click();
  await equipe.getByLabel('Digite a sua senha de administrador').fill(SENHA_SINDICO);
  await equipe.getByRole('button', { name: 'Continuar' }).click();
  await expect(tela).toBeVisible({ timeout: 120_000 });
  // Foco preso: Tab e Shift+Tab nunca saem do dialog.
  for (const tecla of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(tecla);
    // Sair do dialog pelo Tab só vai à interface do navegador (body); nunca a um elemento do fundo.
    expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement?.closest('dialog'))).toBe(true);
  }
  // Tela pequena (teclado aberto): rola e o botão fica clicável.
  await page.setViewportSize({ width: 360, height: 400 });
  await expect(tela).toContainText('Cada senha abre todos os dados deste aparelho. Use senha forte.');
  await expect(tela).toContainText('Se o celular oferecer salvar a senha, toque em Nunca.');
  await expect(tela.getByPlaceholder('Senha nova', { exact: true })).toHaveAttribute('autocomplete', 'new-password');
  await tela.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_SINDICO);
  await tela.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_SINDICO);
  await expect(tela.getByRole('alert')).toHaveCount(0);
  await tela.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_BETO);
  await tela.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_BETO);
  await tela.getByRole('button', { name: 'Criar senha' }).scrollIntoViewIfNeeded();
  await tela.getByRole('button', { name: 'Criar senha' }).click();

  // O app bloqueia com o aviso; o porteiro entra por usuário e senha, vê o nome dele e a Equipe é só leitura.
  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha criada. Devolva o celular ao síndico.', { timeout: 120_000 });
  await entrar(page, 'beto.porteiro', SENHA_BETO);
  await telaPrincipal(page);
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toHaveCount(0);
  await conferirEncomenda(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await expect(page.getByText(/Você entrou como/)).toContainText('Beto Porteiro');
  const equipePorteiro = page.getByTestId('equipe');
  await expect(equipePorteiro).toContainText('Só o síndico altera a equipe.');
  await expect(equipePorteiro.getByRole('button', { name: /Adicionar|Editar|Remover|Criar senha|Redefinir/ })).toHaveCount(0);

  // O síndico remove o porteiro (padrão: troca a chave): a senha dele deixa de abrir e os dados continuam lá.
  await bloquear(page);
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByTestId('equipe').getByRole('button', { name: 'Remover Beto Porteiro' }).click();
  const remocao = page.getByRole('group', { name: 'Confirmar remoção' });
  await expect(remocao).toContainText('Quem sai pode ter copiado dados deste aparelho. A troca de chave não apaga essa cópia');
  await expect(remocao.getByLabel('Trocar a chave agora (recomendado)')).toBeChecked();
  await remocao.getByLabel('Digite a sua senha de administrador').fill(SENHA_SINDICO);
  await remocao.getByRole('button', { name: 'Remover', exact: true }).click();
  await expect(page.getByTestId('equipe')).not.toContainText('Beto Porteiro', { timeout: 240_000 });
  await conferirEncomenda(page);

  await bloquear(page);
  await entrar(page, 'beto.porteiro', SENHA_BETO);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await conferirEncomenda(page);
});

test('aposentar a senha da portaria: a antiga deixa de entrar e o síndico segue com os dados', async ({ page }) => {
  await criarPinEOperador(page);
  await registrarEncomenda(page);
  await promover(page, { manterPortaria: true });

  const cartao = page.getByTestId('aposentar-portaria');
  await expect(cartao).toContainText('Enquanto ela existir, quem a souber abre todos os dados deste aparelho.');
  await expect(cartao.getByLabel('Trocar a chave agora (recomendado)')).toBeChecked();
  await cartao.getByLabel('Digite a sua senha de administrador').fill(SENHA_SINDICO);
  await cartao.getByRole('button', { name: 'Aposentar a senha da portaria' }).click();
  await expect(page.getByTestId('aposentar-portaria')).toHaveCount(0, { timeout: 240_000 });

  await bloquear(page);
  await entrar(page, 'portaria', SENHA_PORTARIA_NOVA);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_SINDICO);
  await telaPrincipal(page);
  await conferirEncomenda(page);
});
