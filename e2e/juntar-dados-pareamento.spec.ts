import { expect, test, type Locator, type Page } from '@playwright/test';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';
import { criarContaEAjustes, gerarQr, ligaServidor, novoAparelho, ORIGIN, PIN, receber } from './sync-helpers';

/**
 * Juntar dados ao parear (ID-038): DOIS contextos de navegador, os dois com dados, falando com o MESMO servidor falso.
 * B já tem cofre e encomendas e entra no condomínio de A por Ajustes > Entrar num condomínio, SÓ COM A CÂMERA (sem colar
 * texto): backup obrigatório, recifragem, revisão (só leitura) e, só com "Enviar meus dados", o envio.
 */

test.setTimeout(300_000);

async function ajustes(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  return page.getByTestId('sync-card');
}

/** A: duas encomendas (1101 e a etiqueta repetida no 1102) e a sincronização ligada. */
async function prepararA(page: Page, server: FakeSyncServer): Promise<Locator> {
  server.addEnrollCode('CODIGO-JUNTAR');
  await ligaServidor(page.context(), server);
  await criarContaEAjustes(page);
  await receber(page, 'AAA111222', '1101');
  await receber(page, 'DUP999888', '1102');
  const cardA = await ajustes(page);
  await cardA.getByLabel('Código de ativação').fill('CODIGO-JUNTAR');
  await cardA.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await cardA.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });
  return cardA;
}

/** B: aparelho com dados próprios (2207 e a mesma etiqueta de A, no apto 1103), sem sincronização. */
async function prepararB(b: Page): Promise<Locator> {
  await criarContaEAjustes(b);
  await receber(b, 'BBB333444', '2207');
  await receber(b, 'DUP999888', '1103');
  return ajustes(b);
}

/** A câmera falsa de B mostra o QR que A está exibindo (desenhado num canvas, sem texto colado). */
async function cameraMostraQr(a: Page, b: Page): Promise<void> {
  const dataUrl = await a.getByRole('img', { name: 'QR para adicionar um aparelho' }).evaluate((c) => (c as HTMLCanvasElement).toDataURL());
  await b.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    // O leitor (zxing) não decifra ~8% dos QRs de pareamento quando eles aparecem numa escala só (o conteúdo é aleatório a cada
    // execução, daí a falha intermitente). Em 300 QRs aleatórios, nenhum falhou em todas as escalas de 3 a 6 px por módulo.
    // Por isso a câmera falsa refaz o QR a partir dos módulos e alterna entre essas escalas a cada quadro.
    const PX = 6; // px por módulo do QR de A (QrCode.tsx: SCALE)
    const QUIET = 4; // módulos de margem branca (QrCode.tsx: QUIET)
    const src = document.createElement('canvas');
    src.width = img.width;
    src.height = img.height;
    const sctx = src.getContext('2d', { willReadFrequently: true })!;
    sctx.drawImage(img, 0, 0);
    if (img.width % PX !== 0 || img.width !== img.height) {
      throw new Error(`QR de A com ${img.width}x${img.height} px: PX/QUIET daqui não batem com QrCode.tsx`);
    }
    const total = Math.round(img.width / PX);
    const side = total - QUIET * 2;
    const modulos: boolean[] = [];
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        modulos.push(sctx.getImageData((x + QUIET) * PX + PX / 2, (y + QUIET) * PX + PX / 2, 1, 1).data[0]! < 128);
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = total * PX;
    canvas.height = total * PX;
    const ctx = canvas.getContext('2d')!;
    let tick = 0;
    const draw = (): void => {
      const escala = [3, 4, 5, 6][tick++ % 4]!;
      const lado = (side + QUIET * 2) * escala;
      const off = Math.floor((canvas.width - lado) / 2);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000';
      modulos.forEach((preto, i) => {
        if (preto) ctx.fillRect(off + (QUIET + (i % side)) * escala, off + (QUIET + Math.floor(i / side)) * escala, escala, escala);
      });
    };
    draw();
    setInterval(draw, 100); // o captureStream só emite quadro quando o canvas muda
    const stream = canvas.captureStream(10);
    navigator.mediaDevices.getUserMedia = async () => stream;
  }, dataUrl);
}

/** Até a tela de revisão em B (fase 1 concluída, backup baixado). */
async function entrarComDados(page: Page, b: Page, cardA: Locator, cardB: Locator): Promise<string> {
  await gerarQr(cardA);
  await cardB.getByRole('button', { name: 'Entrar num condomínio' }).click();
  // Aparelho com dados: só câmera, sem campo para colar o QR; e o aviso sobre a origem do QR.
  await expect(b.getByLabel('Texto do QR')).toHaveCount(0);
  await expect(b.getByText('Só leia o QR de um aparelho da portaria deste prédio, na sua frente. Nunca de foto, mensagem ou pedido por telefone.')).toBeVisible();
  await b.bringToFront(); // página em segundo plano não entrega quadros à câmera falsa
  await cameraMostraQr(page, b);
  await b.getByRole('button', { name: 'Ler o QR com a câmera' }).click();
  await expect(b.getByText('QR lido. Toque em Continuar.')).toBeVisible({ timeout: 60_000 });
  await b.getByRole('button', { name: 'Continuar', exact: true }).click();
  const codigo = ((await b.getByTestId('join-code').textContent({ timeout: 60_000 })) ?? '').replace(/\D/g, '');
  expect(codigo).toMatch(/^\d{6}$/);
  await expect(b.getByText('Digite você mesmo no outro aparelho. Não diga este código por telefone ou mensagem.')).toBeVisible();
  const rotuloA = ((await cardA.getByTestId('pair-condo-label').textContent()) ?? '').match(/[0-9A-F]{4}-[0-9A-F]{4}/)![0];
  await expect(cardA.getByText('Um aparelho novo quer entrar.')).toBeVisible({ timeout: 30_000 });
  await cardA.getByLabel('Código do aparelho novo').fill(codigo);
  await cardA.getByRole('button', { name: 'Confirmar' }).click();
  await expect(cardA.getByRole('button', { name: 'Adicionar aparelho' })).toBeVisible({ timeout: 30_000 });

  await expect(b.getByTestId('join-condo-label')).toHaveText(rotuloA, { timeout: 60_000 });
  await expect(b.getByText('Confira com o de outro aparelho que você já usa nesta portaria.')).toBeVisible();
  await expect(b.getByText('Os ajustes do condomínio (prazo de retenção, bloqueio automático e lista de aptos) substituem os deste aparelho.')).toBeVisible();
  await b.getByLabel('Senha atual para entrar no condomínio').fill(PIN);
  const [download] = await Promise.all([b.waitForEvent('download', { timeout: 120_000 }), b.getByRole('button', { name: 'Baixar backup e entrar' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^backup-portaria_.*\.json$/);

  // Fase 1: já no condomínio, só lendo. A revisão mostra o que identifica o condomínio e o que sairia.
  const review = b.getByTestId('join-review');
  await expect(review.getByTestId('review-condo-label')).toHaveText(rotuloA, { timeout: 120_000 });
  await expect(review.getByTestId('review-condo')).toContainText('2 encomendas', { timeout: 60_000 });
  await expect(review.getByTestId('review-condo')).toContainText('Apto 1101');
  await expect(review.getByTestId('review-outgoing')).toContainText('Serão enviadas 2 encomendas, 0 assinaturas e 0 telefones para todos os aparelhos deste condomínio.');
  return rotuloA;
}

test('dois aparelhos com dados: revisão só leitura, "Enviar meus dados", convergência e etiqueta repetida sinalizada', async ({ page, browser }, testInfo) => {
  const server = createFakeSyncServer(ORIGIN);
  const cardA = await prepararA(page, server);
  const b = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  const cardB = await prepararB(b);
  await entrarComDados(page, b, cardA, cardB);
  expect(server.activeDevices()).toBe(2);

  // Nada de B saiu: A sincroniza e não vê 2207 nem a repetida de B.
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/1101/).first()).toBeVisible();
  await expect(page.getByText(/2207/)).toHaveCount(0);
  await expect(page.getByTestId('duplicates')).toHaveCount(0);
  await ajustes(page);

  // Só agora B envia.
  const review = b.getByTestId('join-review');
  await review.getByRole('button', { name: 'Enviar meus dados' }).click();
  await expect(review).toHaveCount(0, { timeout: 30_000 });
  const cardB2 = b.getByTestId('sync-card');
  await expect(cardB2.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await cardB2.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardB2.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });

  // Os dois aparelhos têm as 4 encomendas e o aviso de etiqueta repetida (nada foi apagado).
  for (const p of [page, b]) {
    await p.getByRole('button', { name: /Na portaria/ }).click();
    for (const apto of [/1101/, /2207/, /1102/, /1103/]) await expect(p.getByText(apto).first()).toBeVisible({ timeout: 30_000 });
    const aviso = p.getByTestId('duplicates');
    await expect(aviso).toContainText('Etiqueta registrada mais de uma vez');
    await expect(aviso.getByTestId('duplicate-group')).toHaveCount(1);
    await expect(aviso).toContainText('DUP999888');
    // Aptos diferentes (1102 x 1103): sem sugestão de qual cancelar.
    await expect(aviso).not.toContainText('a mais nova');
  }

  // Cancelar uma delas pede confirmação com apto e hora; resolve nos dois, e continua no Histórico.
  await b.getByTestId('duplicates').getByRole('button', { name: 'Cancelar esta' }).first().click();
  await expect(b.getByTestId('duplicates')).toContainText(/Cancelar a encomenda de Apto 110[23] lançada em/);
  await b.getByRole('button', { name: 'Sim, cancelar esta' }).click();
  await expect(b.getByTestId('duplicates')).toHaveCount(0, { timeout: 30_000 });
  await ajustes(b);
  await b.getByTestId('sync-card').getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(b.getByTestId('sync-card').getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await ajustes(page);
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByTestId('duplicates')).toHaveCount(0, { timeout: 30_000 });
});

test('recusar na revisão: "Não enviar e sair" mantém os dados em B e não envia nada', async ({ page, browser }, testInfo) => {
  const server = createFakeSyncServer(ORIGIN);
  const cardA = await prepararA(page, server);
  const b = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  const cardB = await prepararB(b);
  await entrarComDados(page, b, cardA, cardB);

  const review = b.getByTestId('join-review');
  await review.getByText('Não é este condomínio? Não enviar e sair').click();
  await review.getByLabel('Senha para sair do condomínio').fill(PIN);
  await review.getByRole('button', { name: 'Não enviar e sair' }).click();
  await expect(b.getByTestId('sync-card').getByRole('button', { name: 'Ativar sincronização' })).toBeVisible({ timeout: 120_000 });
  expect(server.activeDevices()).toBe(1);

  // Os dados de B continuam nele, e A não recebeu nada.
  await b.getByRole('button', { name: /Na portaria/ }).click();
  await expect(b.getByText(/2207/).first()).toBeVisible();
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/2207/)).toHaveCount(0);
});
