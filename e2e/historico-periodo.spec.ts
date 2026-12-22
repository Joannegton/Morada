import { expect, test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { createBackupKey } from '../src/crypto/backup-key';
import { encryptJson } from '../src/crypto/vault';
import type { PackageRecord } from '../src/domain/types';
import { criarPinEOperador, informarOperador, PIN } from './helpers';

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

/**
 * Backup v3 cifrado com `total` encomendas, gerado em node com os mesmos módulos do app (formato de src/db/backup.ts).
 * LOTE001 é a mais antiga e LOTE{total} a mais recente. Semear por restauração evita criar 101 registros pela tela.
 */
async function gerarBackup(total: number): Promise<string> {
  const { header, key } = await createBackupKey(PIN);
  const base = Date.now() - total * 60_000;
  const ids: string[] = [];
  const packages = [];
  for (let i = 1; i <= total; i++) {
    const id = crypto.randomUUID();
    const at = new Date(base + i * 60_000).toISOString();
    const pkg: PackageRecord = {
      id,
      code: `LOTE${String(i).padStart(3, '0')}`,
      carrier: 'outra',
      block: 'A',
      unit: String(100 + i),
      recipientName: '',
      status: 'aguardando',
      receivedAt: at,
      receivedBy: 'Seed',
      events: [{ at, by: 'Seed', action: 'recebido' }],
    };
    const blob = await encryptJson(key, pkg, `backup:v3:pkg:${id}`);
    ids.push(id);
    packages.push({ id, iv: b64(blob.iv), data: b64(new Uint8Array(blob.data)) });
  }
  const createdAt = new Date().toISOString();
  const manifest = await encryptJson(
    key,
    { createdAt, settings: false, packages: [...ids].sort(), signatures: [], contacts: [] },
    'backup:v3:manifest',
  );
  return JSON.stringify({
    format: 'portaria-encomendas-backup',
    version: 3,
    createdAt,
    backupKey: { salt: b64(header.salt), iterations: header.iterations, wrapped: { iv: b64(header.wrapped.iv), data: b64(new Uint8Array(header.wrapped.data)) } },
    manifest: { iv: b64(manifest.iv), data: b64(new Uint8Array(manifest.data)) },
    settings: null,
    packages,
    signatures: [],
    contacts: [],
  });
}

async function receber(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText(`Bl. A · Apto ${apto}`);
}

test('histórico: período, ordem e padrão "Tudo"', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'PER001', '101');
  await receber(page, 'PER002', '102');
  await page.getByRole('button', { name: /Histórico/ }).click();

  const periodo = page.getByLabel('Período', { exact: true });
  await expect(periodo).toHaveValue('tudo');
  const itens = page.locator('.list__button');
  await expect(itens).toHaveCount(2);
  // Mais recente primeiro.
  await expect(itens.first()).toContainText('PER002');

  await periodo.selectOption({ label: 'Hoje' });
  await expect(itens).toHaveCount(2);
  await periodo.selectOption({ label: '7 dias' });
  await expect(itens).toHaveCount(2);

  await page.getByLabel('Buscar no histórico').fill('A 101');
  await expect(itens).toHaveCount(1);
  await expect(itens.first()).toContainText('PER001');
});

test('histórico: Mostrar mais 100 leva o foco ao primeiro item novo', async ({ page }, testInfo) => {
  const arquivo = testInfo.outputPath('backup-101.json');
  writeFileSync(arquivo, await gerarBackup(101));

  await page.goto('/');
  await page.getByRole('button', { name: 'Já tenho um backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await page.getByPlaceholder('PIN do backup').fill(PIN);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 60_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Histórico/ }).click();

  const itens = page.locator('.list__button');
  await expect(itens).toHaveCount(100);
  await expect(itens.first()).toContainText('LOTE101');
  await expect(page.locator('p.sr-only[role="status"]')).toHaveText('101 encomendas encontradas. Mostrando 100 de 101.');

  await page.getByRole('button', { name: 'Mostrar mais 100' }).click();
  await expect(itens).toHaveCount(101);
  // O 101º item é o mais antigo.
  await expect(itens.nth(100)).toContainText('LOTE001');
  await expect(itens.nth(100)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Mostrar mais 100' })).toHaveCount(0);

  // Foco ao voltar do detalhe continua funcionando para um item além dos 100 primeiros.
  await itens.nth(100).click();
  await page.getByRole('button', { name: /Voltar/ }).click();
  await expect(itens.nth(100)).toBeFocused();

  // Mudar a busca volta para a primeira página.
  await page.getByLabel('Buscar no histórico').fill('LOTE');
  await expect(itens).toHaveCount(100);
  await expect(page.getByRole('button', { name: 'Mostrar mais 100' })).toBeVisible();
});
