import { expect, type Page } from '@playwright/test';
import { createVault, encryptJson } from '../src/crypto/vault';
import { pkgContext } from '../src/db/contexts';
import type { PackageRecord } from '../src/domain/types';
import { encomendaSintetica } from './seed-backup';
import { PIN_V2 } from './helpers';

/**
 * Semeia um cofre v2 (PIN único, o formato anterior ao ID-057d) no navegador, para testar a migração v2 -> v4 pela tela.
 * O cabeçalho e os registros são gerados aqui com os mesmos módulos do app (src/crypto) e gravados no IndexedDB da página
 * com `page.evaluate`: nada de PIN, M ou chave é literal; tudo nasce na hora do teste.
 * O Playwright não leva ArrayBuffer aninhado: os bytes vão como marcas (`$u8`/`$ab`, listas) e voltam ao que eram na página.
 */


const mark = (v: unknown): unknown => {
  if (v instanceof ArrayBuffer) return { $ab: Array.from(new Uint8Array(v)) };
  if (v instanceof Uint8Array) return { $u8: Array.from(v) };
  if (Array.isArray(v)) return v.map(mark);
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mark(x)]));
  return v;
};

/** Encomendas sintéticas ("SEED01".."SEEDnn", apartamentos distintos). */
export function encomendasDeSemente(total: number): PackageRecord[] {
  return Array.from({ length: total }, (_, k) => encomendaSintetica({ code: `SEED${String(k + 1).padStart(2, '0')}`, unit: String(201 + k) }));
}

/** Abre o app vazio, grava o cofre v2 com as encomendas e recarrega: a próxima tela é a do PIN (`PIN_V2` dos helpers). */
export async function semearCofreV2(page: Page, packages: PackageRecord[]): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Começar' })).toBeVisible({ timeout: 30_000 }); // o app criou o banco (v5), vazio
  const { header, keys } = await createVault(PIN_V2);
  const stored = [];
  for (const pkg of packages) stored.push({ id: pkg.id, ...(await encryptJson(keys.data, pkg, pkgContext(pkg.id))) });
  const payload = mark({ header, packages: stored });
  await page.evaluate(
    (raw) =>
      new Promise<void>((resolve, reject) => {
        const dec = (v: unknown): unknown => {
          if (Array.isArray(v)) return v.map(dec);
          if (typeof v === 'object' && v !== null) {
            const o = v as Record<string, unknown>;
            if (Array.isArray(o.$ab)) return new Uint8Array(o.$ab as number[]).buffer;
            if (Array.isArray(o.$u8)) return new Uint8Array(o.$u8 as number[]);
            return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, dec(x)]));
          }
          return v;
        };
        const { header: h, packages: ps } = dec(raw) as { header: unknown; packages: { id: string }[] };
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['meta', 'packages'], 'readwrite');
          tx.objectStore('meta').put(h, 'vault');
          for (const p of ps) tx.objectStore('packages').put(p);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    payload as { header: unknown; packages: unknown },
  );
  await page.reload();
  await expect(page.getByPlaceholder('Senha da portaria')).toBeVisible({ timeout: 30_000 });
}

/** Lê do IndexedDB da página o que a migração mexe: versão do cabeçalho, se existe o canário e a falha de PIN contada. */
export async function estadoDoCofre(page: Page): Promise<{ version: number; canario: boolean; falhas: number; pacotes: number }> {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['meta', 'packages'], 'readonly');
          const vault = tx.objectStore('meta').get('vault');
          const epoch = tx.objectStore('meta').getKey('vault-epoch');
          const lockout = tx.objectStore('meta').get('lockout');
          const count = tx.objectStore('packages').count();
          tx.oncomplete = () => {
            db.close();
            resolve({
              version: (vault.result as { version: number }).version,
              canario: epoch.result !== undefined,
              falhas: (lockout.result as { failures: number } | undefined)?.failures ?? 0,
              pacotes: count.result,
            });
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  ) as Promise<{ version: number; canario: boolean; falhas: number; pacotes: number }>;
}

