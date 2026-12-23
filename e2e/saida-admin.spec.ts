import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, PIN } from './helpers';

test.setTimeout(600_000);

const SENHA_ANA = 'Ponte de vidro 4829!';
const SENHA_ANA_NOVA = 'Novo cais de pedra 17!';
const SENHA_CAIO = 'Sol de inverno 7301!';
const SENHA_BETO = 'Lua cheia 7301!';
const SENHA_LIA = 'Campo aberto 8842 ok!';
const SENHA_CAIO_NOVA = 'Velho rio de prata 22!';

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

async function promover(page: Page) {
  await ajustes(page);
  const cartao = page.getByTestId('sindico-pin-card');
  await cartao.getByLabel('Nome do síndico').fill('Ana Síndica');
  await cartao.getByPlaceholder('Usuário do síndico').fill('ana.sindica');
  await cartao.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(SENHA_ANA);
  await cartao.getByPlaceholder('Repita a nova senha', { exact: true }).fill(SENHA_ANA);
  await cartao.getByPlaceholder('Senha da portaria (a que você usa hoje)').fill(PIN);
  await cartao.getByRole('button', { name: 'Criar acesso do síndico' }).click();
  await expect(page.getByPlaceholder('Usuário', { exact: true })).toBeVisible({ timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_ANA);
  await telaPrincipal(page);
  await ajustes(page);
}

/** Cadastra a pessoa, cria a senha dela na tela cheia e volta como a síndica em Ajustes. */
async function cadastrarComSenha(page: Page, nome: string, usuario: string, papel: 'subsindico' | 'porteiro', senha: string) {
  const equipe = page.getByTestId('equipe');
  await equipe.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await equipe.getByLabel('Nome', { exact: true }).fill(nome);
  await equipe.getByLabel('Papel').selectOption(papel);
  await equipe.getByLabel('Usuário (opcional)').fill(usuario);
  await equipe.getByLabel('Senha atual para salvar a equipe').fill(SENHA_ANA);
  await equipe.getByRole('button', { name: 'Salvar' }).click();
  await expect(equipe).toContainText(nome, { timeout: 120_000 });
  await equipe.getByRole('button', { name: `Criar senha neste aparelho, ${nome}` }).click();
  await equipe.getByLabel('Digite a sua senha de administrador').fill(SENHA_ANA);
  await equipe.getByRole('button', { name: 'Continuar' }).click();
  const tela = page.getByRole('dialog');
  await expect(tela).toBeVisible({ timeout: 120_000 });
  await tela.getByPlaceholder('Senha nova', { exact: true }).fill(senha);
  await tela.getByPlaceholder('Repita a senha nova', { exact: true }).fill(senha);
  await tela.getByRole('button', { name: 'Criar senha' }).click();
  await expect(page.getByTestId('aviso-entrada')).toContainText('Senha criada.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_ANA);
  await telaPrincipal(page);
  await ajustes(page);
}

/** Preenche a senha nova do iniciador, repete, digita a atual e confirma pelo botão dado. */
async function iniciador(fluxo: ReturnType<Page['getByTestId']>, atual: string, botao: string | RegExp) {
  await fluxo.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_ANA_NOVA);
  await fluxo.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_ANA_NOVA);
  await fluxo.getByPlaceholder('Senha atual', { exact: true }).fill(atual);
  await fluxo.getByRole('button', { name: botao }).click();
}

test('síndica tira o acesso do subsíndico: ele não entra mais, os dados seguem legíveis e o porteiro perde a senha', async ({ page }) => {
  await criarPinEOperador(page);
  await registrarEncomenda(page);
  await promover(page);
  await cadastrarComSenha(page, 'Caio Subsíndico', 'caio.sub', 'subsindico', SENHA_CAIO);
  await cadastrarComSenha(page, 'Beto Porteiro', 'beto.porteiro', 'porteiro', SENHA_BETO);

  const equipe = page.getByTestId('equipe');
  await expect(equipe.getByTestId('tem-senha')).toHaveCount(3);
  // O botão só existe para outro administrador com senha (nunca para a própria pessoa, nem para porteiro).
  await expect(equipe.getByRole('button', { name: /Tirar acesso de administrador/ })).toHaveCount(1);
  await equipe.getByRole('button', { name: 'Tirar acesso de administrador, Caio Subsíndico' }).click();

  const fluxo = page.getByTestId('saida-admin');
  await expect(fluxo).toContainText('Caio Subsíndico não precisa estar presente.');
  await expect(fluxo).toContainText('Beto Porteiro'); // o porteiro perde a senha e aparece na lista
  await expect(fluxo).toContainText('Quem saiu pode ter uma cópia dos dados deste aparelho.');
  await expect(fluxo).toContainText('Esqueça a senha antiga. Se ela abrir o app, chame o síndico.');
  await expect(fluxo.getByTestId('saida-aviso-porteiros')).toContainText('Todos os porteiros ficam sem senha. Você vai criar uma senha nova para cada um depois.');
  await expect(fluxo.getByRole('button', { name: 'Rebaixar Caio Subsíndico' })).toBeDisabled();

  // A senha atual do iniciador é conferida na hora (conta no bloqueio); errada, nada segue.
  await iniciador(fluxo, 'errada errada 12', 'Rebaixar Caio Subsíndico');
  await expect(fluxo.getByRole('alert').filter({ hasText: 'Senha incorreta' })).toBeVisible({ timeout: 120_000 });
  await expect(equipe.getByTestId('tem-senha')).toHaveCount(3);

  await fluxo.getByPlaceholder('Senha atual', { exact: true }).fill(SENHA_ANA);
  await fluxo.getByRole('button', { name: 'Rebaixar Caio Subsíndico' }).click();

  const aviso = page.getByTestId('aviso-entrada');
  await expect(aviso).toContainText('Acesso de administrador de Caio Subsíndico retirado. Entre com a senha nova.', { timeout: 240_000 });
  await expect(aviso).toContainText('Os porteiros estão sem senha. Entre e crie uma senha nova para cada um em Equipe.');

  await entrar(page, 'caio.sub', SENHA_CAIO);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'beto.porteiro', SENHA_BETO); // a fechadura do porteiro saiu (a senha dele não pôde ser refeita sem ele)
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_ANA);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'ana.sindica', SENHA_ANA_NOVA);
  await telaPrincipal(page);

  // A encomenda segue legível (chave nova); o Caio ficou na equipe como porteiro, sem senha, e a lista "Sem senha" tem atalho.
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
  await ajustes(page);
  const equipe2 = page.getByTestId('equipe');
  await expect(equipe2).toContainText('Caio Subsíndico (Porteiro)');
  await expect(equipe2.getByTestId('tem-senha')).toHaveCount(1);
  await expect(equipe2.getByTestId('sem-senha')).toHaveCount(2);
  const lista = equipe2.getByTestId('lista-sem-senha');
  await expect(lista).toContainText('Sem senha (2)');
  await expect(lista.getByRole('button', { name: 'Criar senha de Beto Porteiro' })).toBeVisible();
});

test('três administradores: a síndica tira a Lia (remover da equipe); o Caio confirma na tela de entrega, com cancelar e senha errada', async ({ page }) => {
  await criarPinEOperador(page);
  await registrarEncomenda(page);
  await promover(page);
  await cadastrarComSenha(page, 'Caio Subsíndico', 'caio.sub', 'subsindico', SENHA_CAIO);
  await cadastrarComSenha(page, 'Lia Subsíndica', 'lia.sub', 'subsindico', SENHA_LIA);
  await cadastrarComSenha(page, 'Beto Porteiro', 'beto.porteiro', 'porteiro', SENHA_BETO);

  const equipe = page.getByTestId('equipe');
  await equipe.getByRole('button', { name: 'Tirar acesso de administrador, Lia Subsíndica' }).click();
  let fluxo = page.getByTestId('saida-admin');
  await fluxo.getByLabel('Remover da equipe').check();
  await expect(fluxo.getByRole('button', { name: 'Continuar (passo 1 de 2)' })).toBeDisabled();
  await iniciador(fluxo, SENHA_ANA, 'Continuar (passo 1 de 2)');

  // Tela cheia do Caio: contexto, posição, cancelar recomeça do começo.
  const entrega = page.getByTestId('saida-admin-entrega');
  await expect(entrega).toBeVisible({ timeout: 120_000 });
  expect(await entrega.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(entrega).toContainText('Entregue o celular a Caio Subsíndico');
  await expect(entrega).toContainText('Administrador 2 de 2');
  await expect(entrega).toContainText('Ana Síndica pediu para tirar o acesso de Lia Subsíndica.');
  await expect(entrega).toContainText('Todos os porteiros ficam sem senha');
  await expect(entrega).toContainText('Isso não pode ser desfeito.');
  await expect(entrega).toContainText('Cancelar volta ao começo. As senhas digitadas serão apagadas.');
  await entrega.getByRole('button', { name: 'Cancelar' }).click();
  await expect(entrega).toHaveCount(0);
  fluxo = page.getByTestId('saida-admin');
  await expect(fluxo.getByRole('alert')).toContainText('Cancelado. Nada foi alterado.');
  await expect(fluxo.getByPlaceholder('Senha nova', { exact: true })).toHaveValue(''); // o que foi digitado foi apagado

  // De novo, agora com a senha atual do Caio errada: o erro diz quem errou e tudo recomeça.
  await fluxo.getByLabel('Remover da equipe').check();
  await iniciador(fluxo, SENHA_ANA, 'Continuar (passo 1 de 2)');
  await expect(entrega).toBeVisible({ timeout: 120_000 });
  await entrega.getByPlaceholder('Senha atual', { exact: true }).fill('errada errada 12');
  await entrega.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_CAIO_NOVA);
  await entrega.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_CAIO_NOVA);
  await entrega.getByRole('button', { name: 'Tirar acesso de Lia Subsíndica' }).click();
  await expect(page.getByTestId('saida-admin').getByRole('alert')).toContainText('A senha atual de Caio Subsíndico não confere. Nada foi alterado. Cada administrador precisa digitar de novo.', { timeout: 240_000 });
  await expect(page.getByTestId('saida-admin').getByRole('alert')).toBeFocused();

  // Certo: remove a Lia da equipe.
  fluxo = page.getByTestId('saida-admin');
  await fluxo.getByLabel('Remover da equipe').check();
  await iniciador(fluxo, SENHA_ANA, 'Continuar (passo 1 de 2)');
  await expect(entrega).toBeVisible({ timeout: 120_000 });
  await entrega.getByPlaceholder('Senha atual', { exact: true }).fill(SENHA_CAIO);
  await entrega.getByPlaceholder('Senha nova', { exact: true }).fill(SENHA_CAIO_NOVA);
  await entrega.getByPlaceholder('Repita a senha nova', { exact: true }).fill(SENHA_CAIO_NOVA);
  await entrega.getByRole('button', { name: 'Tirar acesso de Lia Subsíndica' }).click();

  const aviso = page.getByTestId('aviso-entrada');
  await expect(aviso).toContainText('Lia Subsíndica saiu da equipe. Entre com a senha nova.', { timeout: 240_000 });
  await expect(aviso).toContainText('Os porteiros estão sem senha.');
  await entrar(page, 'lia.sub', SENHA_LIA);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'caio.sub', SENHA_CAIO);
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 120_000 });
  await entrar(page, 'caio.sub', SENHA_CAIO_NOVA);
  await telaPrincipal(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
  await ajustes(page);
  const equipe2 = page.getByTestId('equipe');
  await expect(equipe2).not.toContainText('Lia Subsíndica');
  await expect(equipe2).toContainText('Beto Porteiro');
});
