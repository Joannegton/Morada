import { expect, test } from '@playwright/test';
import { criarPinEOperador, informarOperador, PIN } from './helpers';

test('ID-055: cadastra a equipe em Ajustes (com PIN) e escolhe o nome na lista do turno', async ({ page }) => {
  await criarPinEOperador(page); // lista vazia: campo livre, como antes
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();

  const card = page.getByTestId('equipe');
  await expect(card).toContainText('Ninguém cadastrado');
  for (const [nome, papel, numero] of [
    ['Ana Souza', 'Síndico', '1'],
    ['Beto Lima', 'Porteiro', '2'],
  ]) {
    await card.getByRole('button', { name: 'Adicionar pessoa' }).click();
    await card.getByLabel('Nome').fill(nome!);
    await card.getByLabel('Papel').selectOption({ label: papel! });
    await card.getByLabel(/Número na portaria/).fill(numero!);
    await card.getByLabel('Senha atual para salvar a equipe').fill(PIN);
    await card.getByRole('button', { name: 'Salvar' }).click();
    await expect(card).toContainText(nome!);
  }

  // número repetido é recusado
  await card.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await card.getByLabel('Nome').fill('Caio');
  await card.getByLabel(/Número na portaria/).fill('2');
  await card.getByLabel('Senha atual para salvar a equipe').fill(PIN);
  await card.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByRole('status')).toContainText('número 2');
  await card.getByRole('button', { name: 'Cancelar' }).click();

  await page.getByRole('button', { name: 'Trocar de turno' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible();
  await expect(page.locator('main.auth input')).toHaveCount(0); // sem campo livre com lista
  await page.getByRole('button', { name: /Beto Lima/ }).click();
  await expect(page.getByText('🔒 Beto Lima')).toBeVisible();

  // "Outro nome (visitante)" abre o campo livre; "Voltar à lista" volta aos botões
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByRole('button', { name: 'Trocar de turno' }).click();
  await page.getByRole('button', { name: 'Outro nome (visitante)' }).click();
  await expect(page.locator('main.auth input')).toBeVisible();
  await page.getByRole('button', { name: 'Voltar à lista' }).click();
  await expect(page.getByRole('button', { name: /Ana Souza/ })).toBeVisible();
  await page.getByRole('button', { name: 'Outro nome (visitante)' }).click();
  await informarOperador(page, 'Visitante');
  await expect(page.getByText('🔒 Visitante')).toBeVisible();

  // remover a pessoa (com PIN) tira o nome da lista
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByRole('button', { name: 'Remover Ana Souza' }).click();
  await page.getByLabel('Senha atual para remover Ana Souza').fill(PIN);
  await page.getByRole('group', { name: 'Confirmar remoção' }).getByRole('button', { name: 'Remover' }).click();
  await expect(page.getByTestId('equipe')).not.toContainText('Ana Souza');
});

test('ID-058b: usuário opcional é mostrado normalizado, salvo e recusado se repetido', async ({ page }) => {
  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('equipe');
  await card.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await expect(card).toContainText('Não use CPF nem telefone como usuário');
  await card.getByLabel('Nome').fill('Joana Dias');
  await card.getByLabel(/Usuário/).fill('João.Silva');
  await expect(card.getByTestId('usuario-normalizado')).toContainText('joao.silva');
  await card.getByLabel('Senha atual para salvar a equipe').fill(PIN);
  await card.getByRole('button', { name: 'Salvar' }).click();
  await expect(card).toContainText('joao.silva');

  await card.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await card.getByLabel('Nome').fill('Outra Pessoa');
  await card.getByLabel(/Usuário/).fill('JOAO.silva');
  await card.getByLabel('Senha atual para salvar a equipe').fill(PIN);
  await card.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByRole('status')).toContainText('esse usuário');
});

test('ID-058b: usuário inválido, reservado e com cara de CPF mostram o erro e travam o salvar', async ({ page }) => {
  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('equipe');
  await card.getByRole('button', { name: 'Adicionar pessoa' }).click();
  await card.getByLabel('Nome').fill('Pessoa Teste');
  for (const [valor, erro] of [
    ['1abc', /começando por letra/],
    ['Admin', /reservado/],
    ['cpf.123.456.789-09', /CPF/],
    ['ana.1234.5678', /CPF/],
  ] as const) {
    await card.getByLabel(/Usuário/).fill(valor);
    await expect(card.getByRole('alert')).toContainText(erro);
    await expect(card.getByLabel(/Usuário/)).toHaveAttribute('aria-invalid', 'true');
    await expect(card.getByRole('button', { name: 'Salvar' })).toBeDisabled();
  }
  await card.getByLabel(/Usuário/).fill('pessoa.teste');
  await expect(card.getByRole('alert')).toHaveCount(0);
});
