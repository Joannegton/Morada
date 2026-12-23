import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { criarPinEOperador, informarOperador, PIN, PIN_V2 } from './helpers';
import { encomendaSintetica, montarBackup } from './seed-backup';

test.setTimeout(240_000);

test('restaurar com cofre v4 pede o PIN atual do aparelho e distingue os dois PINs', async ({ page }, testInfo) => {
  const arquivo = testInfo.outputPath('backup.json');
  writeFileSync(arquivo, await montarBackup([encomendaSintetica({ code: 'BKP01', unit: '808' })]));
  const errado = String((Number(PIN_V2) + 111_111) % 1_000_000).padStart(6, '0'); // PIN diferente do certo, gerado na hora

  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await page.getByRole('button', { name: 'Esqueci a senha' }).click();
  await expect(page.getByText(/senha atual do aparelho/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await expect(page.getByPlaceholder('Senha atual do aparelho')).toBeVisible();

  // PIN do aparelho errado: mensagem própria.
  await page.getByPlaceholder('Senha atual do aparelho').fill(errado);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Senha atual do aparelho incorreta', { timeout: 60_000 });

  // PIN do backup errado: outra mensagem.
  await page.getByPlaceholder('Senha atual do aparelho').fill(PIN);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(errado);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Senha do backup incorreta', { timeout: 60_000 });

  // Os dois certos: restaura e entra.
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/808/).first()).toBeVisible();
});

test('restaurar em aparelho vazio pede o síndico e a senha dele; só a fechadura dele existe', async ({ page }, testInfo) => {
  const arquivo = testInfo.outputPath('backup-vazio.json');
  writeFileSync(arquivo, await montarBackup([encomendaSintetica({ code: 'VAZ01', unit: '909' })]));
  const senhaSindico = 'Ponte de vidro 4829!';

  await page.goto('/');
  await page.getByRole('button', { name: 'Já tenho um backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();

  // Backup sem equipe: só "nome novo". A senha do síndico não pode ser a do backup.
  await page.getByLabel('Nome do síndico').fill('Ana Síndica');
  await page.getByPlaceholder('Usuário do síndico').fill('ana.sindica');
  await page.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(PIN_V2);
  await page.getByPlaceholder('Repita a nova senha').fill(PIN_V2);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible({ timeout: 60_000 });

  await page.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(senhaSindico);
  await page.getByPlaceholder('Repita a nova senha').fill(senhaSindico);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toHaveCount(0);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/909/).first()).toBeVisible();

  // Bloqueia: entra por usuário e senha; a senha do backup e a "portaria" não entram.
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  const usuario = page.getByPlaceholder('Usuário', { exact: true });
  const senha = page.getByPlaceholder('Senha', { exact: true });
  await expect(usuario).toBeVisible({ timeout: 30_000 });
  await usuario.fill('portaria');
  await senha.fill(PIN_V2);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 60_000 });
  await usuario.fill('ana.sindica');
  await senha.fill(senhaSindico);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
});
