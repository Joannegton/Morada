import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { openEnvelope, sealEnvelope } from '../src/crypto/envelope';
import { fromHex, hmacRid, toHex } from '../src/crypto/keys';
import { openVault, type VaultHeaderV2 } from '../src/crypto/vault';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';

/**
 * Sincronização de ponta a ponta, contra o build com VITE_SYNC_ORIGIN (projeto `sync`).
 * O servidor é o falso de tests/helpers (em Node), ligado ao navegador por `context.route`.
 * O segundo aparelho é um par em Node que usa as MESMAS chaves do condomínio (derivadas do PIN e do cabeçalho do
 * cofre, como o pareamento fará na ID-037) e fala com o servidor pelo mesmo contrato: cifra e decifra envelopes
 * de verdade com o código de produção (src/crypto).
 */

// PBKDF2 de 600 mil iterações (criar PIN, ativar) com a máquina ocupada pelos outros projetos: prazo largo.
test.setTimeout(180_000);

const ORIGIN = 'https://sync.e2e.test';
const PIN = '48291573';
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');
const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'X-Epoch, X-Head, X-Jseq, Retry-After',
};

/** `rede.offline = true` derruba a API (o `setOffline` do Playwright não afeta respostas dadas por `route`). */
async function ligaServidor(context: BrowserContext, server: FakeSyncServer): Promise<{ offline: boolean }> {
  const rede = { offline: false };
  await context.route(`${ORIGIN}/**`, async (route) => {
    if (rede.offline) return route.abort('connectionfailed');
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      return route.fulfill({
        status: 204,
        headers: { ...CORS, 'access-control-allow-methods': 'GET, POST, PUT, DELETE', 'access-control-allow-headers': 'authorization, content-type, x-key-id', 'access-control-max-age': '600' },
      });
    }
    const url = new URL(req.url());
    const out = await server.handle({ method: req.method(), path: url.pathname, query: url.searchParams, headers: req.headers(), body: req.postData() });
    await route.fulfill({ status: out.status, headers: { ...out.headers, ...CORS }, body: out.body });
  });
  return rede;
}

async function criarContaEAjustes(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByPlaceholder('Novo PIN').fill(PIN);
  await page.getByPlaceholder('Repita o PIN').fill(PIN);
  await page.getByRole('button', { name: 'Começar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await page.locator('main.auth input').fill('Porteiro A');
  await page.getByRole('button', { name: 'Continuar' }).click();
}

async function receber(page: Page, codigo: string, apto: string): Promise<void> {
  await page.getByRole('button', { name: 'Receber', exact: true }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toBeVisible();
}

/** O Playwright não leva ArrayBuffer aninhado: os blobs vão como Uint8Array e voltam a ArrayBuffer aqui. */
type RawBlob = { iv: Uint8Array; data: Uint8Array };
type RawHeader = Omit<VaultHeaderV2, 'wrapped' | 'verifier'> & { wrapped: RawBlob; verifier: RawBlob };
const toBuffer = (u: Uint8Array): ArrayBuffer => new Uint8Array(u).buffer;

async function lerCabecalho(page: Page): Promise<VaultHeaderV2> {
  const raw = await page.evaluate(
    () =>
      new Promise<RawHeader>((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const get = db.transaction('meta').objectStore('meta').get('vault');
          get.onsuccess = () => {
            db.close();
            const h = get.result as { wrapped: { iv: Uint8Array; data: ArrayBuffer }; verifier: { iv: Uint8Array; data: ArrayBuffer } } & Record<string, unknown>;
            const blob = (b: { iv: Uint8Array; data: ArrayBuffer }) => ({ iv: b.iv, data: new Uint8Array(b.data) });
            resolve({ ...h, wrapped: blob(h.wrapped), verifier: blob(h.verifier) } as unknown as RawHeader);
          };
          get.onerror = () => reject(get.error);
        };
      }),
  );
  return {
    ...raw,
    wrapped: { iv: new Uint8Array(raw.wrapped.iv), data: toBuffer(raw.wrapped.data) },
    verifier: { iv: new Uint8Array(raw.verifier.iv), data: toBuffer(raw.verifier.data) },
  };
}

/** Aparelho par em Node: mesmas chaves do condomínio, cadastrado no servidor falso. */
async function criarPar(server: FakeSyncServer, header: VaultHeaderV2) {
  const keys = await openVault(PIN, header);
  if (!keys.keyId || !keys.rid) throw new Error('cofre v2 esperado');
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
  await card.getByLabel('PIN para ativar a sincronização').fill(PIN);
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
  await card.getByLabel('PIN para sair da sincronização').fill(PIN);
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
  await card.getByLabel('PIN para ativar a sincronização').fill(PIN);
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
  await card.getByLabel('PIN para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });

  server.forceKeyMismatch({ newEpoch: true });
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Servidor restaurado de antes da troca de chave', { timeout: 30_000 });
  await expect(card.getByRole('button', { name: /parear|Recadastrar/i })).toHaveCount(0);
});
