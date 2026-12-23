import { expect, test, type Page } from '@playwright/test';
import { openEnvelope, sealEnvelope } from '../src/crypto/envelope';
import { fromHex, hmacRid, toHex } from '../src/crypto/keys';
import { isVaultHeaderV4, openVaultLock, type VaultHeaderV4 } from '../src/crypto/locks';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';
import { criarContaEAjustes, ligaServidor, ORIGIN, PIN, receber } from './sync-helpers';

/**
 * Sincronização de ponta a ponta, contra o build com VITE_SYNC_ORIGIN (projeto `sync`).
 * O servidor é o falso de tests/helpers (em Node), ligado ao navegador por `context.route`.
 * O segundo aparelho é um par em Node que usa as MESMAS chaves do condomínio (derivadas do PIN e do cabeçalho do
 * cofre; o pareamento de verdade, com dois navegadores, está em pareamento.spec.ts) e fala com o servidor pelo mesmo contrato: cifra e decifra envelopes
 * de verdade com o código de produção (src/crypto).
 */

// PBKDF2 de 600 mil iterações (criar PIN, ativar) com a máquina ocupada pelos outros projetos: prazo largo.
test.setTimeout(180_000);

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');
const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/**
 * Cabeçalho do cofre v4 (fechaduras) como está no IndexedDB. O Playwright não leva ArrayBuffer aninhado: dentro da página
 * os blobs viram marcas (`$ab`/`$u8`, listas de bytes) e aqui voltam ao que eram.
 */
async function lerCabecalho(page: Page): Promise<VaultHeaderV4> {
  const raw = await page.evaluate(
    () =>
      new Promise<unknown>((resolve, reject) => {
        const enc = (v: unknown): unknown => {
          if (v instanceof ArrayBuffer) return { $ab: Array.from(new Uint8Array(v)) };
          if (v instanceof Uint8Array) return { $u8: Array.from(v) };
          if (Array.isArray(v)) return v.map(enc);
          if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)]));
          return v;
        };
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const get = db.transaction('meta').objectStore('meta').get('vault');
          get.onsuccess = () => {
            db.close();
            resolve(enc(get.result));
          };
          get.onerror = () => reject(get.error);
        };
      }),
  );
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
  const header = dec(raw);
  if (!isVaultHeaderV4(header)) throw new Error('cofre v4 esperado');
  return header;
}

/** Aparelho par em Node: mesmas chaves do condomínio, cadastrado no servidor falso. */
async function criarPar(server: FakeSyncServer, header: VaultHeaderV4) {
  const keys = await openVaultLock(header, 0, PIN); // mesma fechadura nº 0, mesmo M do condomínio
  if (!keys.keyId || !keys.rid) throw new Error('cofre v4 esperado');
  const reg = await server.addDevice();
  const condoId = server.condoId()!;
  const auth = { authorization: `Bearer ${reg.token}`, 'x-key-id': b64url(keys.keyId!) };
  const call = async (method: string, path: string, query: Record<string, string>, body?: unknown) =>
    server.handle({ method, path, query: new URLSearchParams(query), headers: auth, body: body === undefined ? null : JSON.stringify(body) });
  return {
    async enviarEncomenda(id: string, codigo: string, apto: string): Promise<void> {
      const at = new Date().toISOString();
      const body = {
        id,
        code: codigo,
        carrier: 'correios',
        block: '',
        unit: apto,
        recipientName: 'Par',
        status: 'aguardando',
        receivedAt: at,
        receivedBy: 'Par',
        events: [{ at, by: 'Par', action: 'recebido' }],
      };
      const rid = await hmacRid(keys.rid!, 'pkg', id);
      const blob = await sealEnvelope(keys.data, condoId, rid, { kind: 'pkg', id, deviceId: reg.deviceId, body });
      const r = await call('POST', '/v1/sync/push', {}, { changes: [{ rid: toHex(rid), baseRev: 0, blob: b64(blob) }] });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).results[0].status).toBe('ok');
    },
    /** Códigos das encomendas vivas que o servidor tem, decifradas com as chaves do condomínio. */
    async codigosNoServidor(): Promise<string[]> {
      const r = await call('GET', '/v1/sync/pull', { since: '0', limit: '1000', full: '1' });
      const out: string[] = [];
      for (const c of JSON.parse(r.body).changes as { rid: string; blob: string; deleted: boolean }[]) {
        if (c.deleted) continue;
        const parsed = await openEnvelope(keys.data, keys.rid!, condoId, fromHex(c.rid)!, new Uint8Array(Buffer.from(c.blob, 'base64')));
        if (parsed.ok && parsed.item.kind === 'pkg') out.push(parsed.item.body.code);
      }
      return out.sort();
    },
  };
}

test('ativa, sincroniza com um aparelho par, trabalha offline e sai', async ({ page, context }) => {
  const server = createFakeSyncServer(ORIGIN);
  server.addEnrollCode('CODIGO-E2E');
  const rede = await ligaServidor(context, server);
  await criarContaEAjustes(page);
  await receber(page, 'AAA111222', '101');

  // Ativar em Ajustes (PIN de 8 dígitos).
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await expect(card).toBeVisible();
  await card.getByLabel('Código de ativação').fill('CODIGO-E2E');
  await card.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByRole('button', { name: 'Sincronizar agora' })).toBeVisible({ timeout: 60_000 });
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });

  // O par (mesmas chaves) vê a encomenda do aparelho A, decifrada.
  const par = await criarPar(server, await lerCabecalho(page));
  expect(await par.codigosNoServidor()).toEqual(['AAA111222']);

  // E o par manda uma encomenda: aparece no aparelho A depois de "Sincronizar agora".
  await par.enviarEncomenda('0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8', 'PAR333444', '909');
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/909/).first()).toBeVisible({ timeout: 30_000 });

  // Offline: recebe localmente, a sincronização espera; ao voltar, sobe sozinha com "Sincronizar agora".
  rede.offline = true;
  await receber(page, 'OFF777888', '202');
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Sem conexão', { timeout: 30_000 });
  rede.offline = false;
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  expect(await par.codigosNoServidor()).toEqual(['AAA111222', 'OFF777888', 'PAR333444']);

  // Sair: o servidor perde o aparelho e o cartão volta a oferecer a ativação; os dados ficam.
  await card.getByText('Sair da sincronização').first().click();
  await card.getByLabel('Senha para sair da sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Sair da sincronização' }).last().click();
  await expect(card.getByRole('button', { name: 'Ativar sincronização' })).toBeVisible({ timeout: 60_000 });
  expect(server.activeDevices()).toBe(1); // sobrou só o par
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/202/).first()).toBeVisible();
});

test('servidor restaurado: o aparelho suspende e pede o código de recadastro, sem apagar nada', async ({ page, context }) => {
  const server = createFakeSyncServer(ORIGIN);
  server.addEnrollCode('CODIGO-E2E');
  await ligaServidor(context, server);
  await criarContaEAjustes(page);
  await receber(page, 'RST111222', '303');
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await card.getByLabel('Código de ativação').fill('CODIGO-E2E');
  await card.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });

  server.restore({ records: [], head: 0, jseq: 0 });
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Servidor restaurado', { timeout: 30_000 });
  await expect(card.getByLabel('Código de recadastro')).toBeVisible();

  server.addReenrollCode('REENROLL-E2E');
  await card.getByLabel('Código de recadastro').fill('REENROLL-E2E');
  await card.getByRole('button', { name: 'Recadastrar' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  const par = await criarPar(server, await lerCabecalho(page));
  expect(await par.codigosNoServidor()).toEqual(['RST111222']);
});

test('servidor restaurado de antes da troca de chave: avisa o administrador e não oferece pareamento', async ({ page, context }) => {
  const server = createFakeSyncServer(ORIGIN);
  server.addEnrollCode('CODIGO-KM');
  await ligaServidor(context, server);
  await criarContaEAjustes(page);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await card.getByLabel('Código de ativação').fill('CODIGO-KM');
  await card.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });

  server.forceKeyMismatch({ newEpoch: true });
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Servidor restaurado de antes da troca de chave', { timeout: 30_000 });
  await expect(card.getByRole('button', { name: /parear|Recadastrar/i })).toHaveCount(0);
});
