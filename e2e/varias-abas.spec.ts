import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, informarOperador, irParaAjustes, PIN, PIN_V2 } from './helpers';
import { encomendasDeSemente, estadoDoCofre, semearCofreV2 } from './seed-v2';

// Cada entrada com PIN roda PBKDF2 (600k) em tempo real: dá folga ao teste.
test.setTimeout(180_000);

const NOVO_PIN = 'Lua cheia 7301!';

async function receberEncomenda(page: Page, codigo: string, apto: string, totalHoje: number) {
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toHaveText(`Recebidas hoje: ${totalHoje}`);
}

async function entrar(page: Page, pin: string) {
  await page.getByPlaceholder('Senha da portaria').fill(pin);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

test('trocar o PIN numa aba bloqueia a outra; com o PIN novo tudo decifra', async ({ context }) => {
  const p1 = await context.newPage();
  await criarPinEOperador(p1);
  await receberEncomenda(p1, 'BR123456789XX', '101', 1);

  const p2 = await context.newPage();
  await p2.goto('/');
  await entrar(p2, PIN);
  await expect(p2.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await informarOperador(p2, 'Outro Porteiro');
  await p2.getByRole('button', { name: /Na portaria/ }).click();
  await expect(p2.getByText(/101/).first()).toBeVisible();

  await irParaAjustes(p1);
  const c = p1.locator('.card', { hasText: 'Trocar senha' });
  await c.getByPlaceholder('Nova senha', { exact: true }).fill(NOVO_PIN);
  await c.getByPlaceholder('Repita a nova senha').fill(NOVO_PIN);
  await c.getByPlaceholder('Senha atual').fill(PIN);
  await c.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(p1.getByRole('status')).toContainText('Senha alterada.', { timeout: 30_000 });

  // A outra aba volta sozinha para a tela de PIN.
  await expect(p2.getByPlaceholder('Senha da portaria')).toBeVisible({ timeout: 10_000 });
  await expect(p2.getByRole('status')).toContainText('O app foi alterado em outra janela. Entre de novo.');

  await entrar(p2, PIN);
  await expect(p2.getByRole('alert')).toHaveText('Senha incorreta.', { timeout: 30_000 });
  await entrar(p2, NOVO_PIN);
  await expect(p2.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await informarOperador(p2, 'Outro Porteiro');
  await p2.getByRole('button', { name: /Na portaria/ }).click();
  await expect(p2.getByText(/101/).first()).toBeVisible();

  // A aba que trocou o PIN continua gravando.
  await p1.getByRole('button', { name: 'Receber' }).click();
  await receberEncomenda(p1, 'BR987654321XX', '202', 2);
});

test('apagar tudo numa aba leva a outra desbloqueada para a configuração', async ({ context }) => {
  const p1 = await context.newPage();
  await criarPinEOperador(p1);

  const p2 = await context.newPage();
  await p2.goto('/');
  await entrar(p2, PIN);
  await expect(p2.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await informarOperador(p2, 'Outro Porteiro');
  await expect(p2.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible();

  await irParaAjustes(p1);
  const c = p1.locator('.card', { hasText: 'Apagar todos os dados' });
  await c.getByPlaceholder('Digite APAGAR para confirmar').fill('APAGAR');
  await c.getByPlaceholder('Senha atual').fill(PIN);
  await c.getByRole('button', { name: 'Apagar tudo' }).click();
  await expect(p1.getByRole('button', { name: 'Começar' })).toBeVisible({ timeout: 30_000 });

  await expect(p2.getByRole('button', { name: 'Começar' })).toBeVisible({ timeout: 10_000 });
});

test('migração v2 -> v4 numa aba: a outra, na tela de PIN, continua utilizável', async ({ context }) => {
  const a = await context.newPage();
  await semearCofreV2(a, encomendasDeSemente(2));
  const b = await context.newPage();
  await b.goto('/');
  await expect(b.getByPlaceholder('Senha da portaria')).toBeVisible({ timeout: 30_000 });

  // A migra.
  await entrar(a, PIN_V2);
  await expect(a.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  expect((await estadoDoCofre(a)).version).toBe(4);

  // B releu o cabeçalho (aviso entre abas) e o mesmo PIN abre o cofre v4, com os dados.
  await expect(b.getByPlaceholder('Senha da portaria')).toBeVisible();
  await entrar(b, PIN_V2);
  await expect(b.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 60_000 });
  await informarOperador(b, 'Outro Porteiro');
  await b.getByRole('button', { name: /Na portaria/ }).click();
  await expect(b.getByText(/202/).first()).toBeVisible();
});
