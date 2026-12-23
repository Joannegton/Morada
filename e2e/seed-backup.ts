import { type Page, expect } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { createBackupKey } from '../src/crypto/backup-key';
import { encryptJson } from '../src/crypto/vault';
import { BACKUP_VERSION, FORMAT } from '../src/db/backup';
import { pkgContext } from '../src/db/contexts';
import type { PackageRecord } from '../src/domain/types';
import { PIN, PIN_V2 } from './helpers';

/**
 * Semeia volume nos e2e por backup restaurado, em vez de cadastrar pela tela. Usa os mesmos módulos do app
 * (src/crypto) e o formato de src/db/backup.ts. Este helper precisa acompanhar o `exportBackup`: se o formato mudar lá, mude aqui. Não use para testar o próprio cadastro.
 */

const DIA = 86_400_000;
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

export interface OpcoesEncomenda {
  code: string;
  block?: string;
  unit: string;
  /** Idade em dias (pode ser fracionária). Padrão: 0 (agora). */
  daysAgo?: number;
  /** Alternativa a `daysAgo`: data exata de recebimento. */
  receivedAt?: Date;
}

/** Encomenda sintética, sem dado pessoal real. Operador fictício "Seed". */
export function encomendaSintetica(o: OpcoesEncomenda): PackageRecord {
  const at = (o.receivedAt ?? new Date(Date.now() - (o.daysAgo ?? 0) * DIA)).toISOString();
  return {
    id: crypto.randomUUID(),
    code: o.code,
    carrier: 'outra',
    block: o.block ?? 'A',
    unit: o.unit,
    recipientName: '',
    status: 'aguardando',
    receivedAt: at,
    receivedBy: 'Seed',
    events: [{ at, by: 'Seed', action: 'recebido' }],
  };
}

/** `total` encomendas "LOTE001".. em apartamentos distintos; LOTE001 é a mais antiga (1 min de diferença). */
export function loteSintetico(total: number): PackageRecord[] {
  const base = Date.now() - total * 60_000;
  return Array.from({ length: total }, (_, k) =>
    encomendaSintetica({ code: `LOTE${String(k + 1).padStart(3, '0')}`, unit: String(101 + k), receivedAt: new Date(base + (k + 1) * 60_000) }),
  );
}

/** Backup cifrado (JSON) com as encomendas dadas, protegido pelo PIN dos helpers. */
export async function montarBackup(packages: PackageRecord[]): Promise<string> {
  const { header, key } = await createBackupKey(PIN_V2);
  const ids: string[] = [];
  const enc = [];
  for (const pkg of packages) {
    const blob = await encryptJson(key, pkg, `backup:v3:${pkgContext(pkg.id)}`);
    ids.push(pkg.id);
    enc.push({ id: pkg.id, iv: b64(blob.iv), data: b64(new Uint8Array(blob.data)) });
  }
  const createdAt = new Date().toISOString();
  const manifest = await encryptJson(
    key,
    { createdAt, settings: false, packages: [...ids].sort(), signatures: [], contacts: [] },
    'backup:v3:manifest',
  );
  return JSON.stringify({
    format: FORMAT,
    version: BACKUP_VERSION,
    createdAt,
    backupKey: { salt: b64(header.salt), iterations: header.iterations, wrapped: { iv: b64(header.wrapped.iv), data: b64(new Uint8Array(header.wrapped.data)) } },
    manifest: { iv: b64(manifest.iv), data: b64(new Uint8Array(manifest.data)) },
    settings: null,
    packages: enc,
    signatures: [],
    contacts: [],
  });
}

/**
 * Restaura as encomendas pela tela ("Já tenho um backup") e termina na tela principal. O aparelho vazio cria só o acesso do síndico
 * (nome novo "Porteiro Teste", usuário porteiro.teste, senha = PIN dos helpers): ele entra direto, sem "Quem está no turno?".
 * `arquivo` é um caminho gravável (use `testInfo.outputPath('backup.json')`).
 */
export async function semearPorBackup(page: Page, packages: PackageRecord[], arquivo: string) {
  writeFileSync(arquivo, await montarBackup(packages));
  await page.goto('/');
  await page.getByRole('button', { name: 'Já tenho um backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await page.getByLabel('Nome do síndico').fill('Porteiro Teste');
  await page.getByPlaceholder('Usuário do síndico').fill('porteiro.teste');
  await page.getByPlaceholder('Nova senha do síndico', { exact: true }).fill(PIN);
  await page.getByPlaceholder('Repita a nova senha').fill(PIN);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 60_000 });
}
