import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnv } from 'vite';
import { defineConfig, type Plugin } from 'vitest/config';
import preact from '@preact/preset-vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { allowLocalOrigin, applyOriginToHeaders, buildCsp, parseSyncOrigin } from './scripts/sync-origin.ts';

/**
 * Content-Security-Policy só no build: em dev o Vite injeta scripts inline (HMR).
 * Em produção nenhum script/estilo externo ou inline é permitido. A única origem extra em connect-src
 * é a da API de sincronização (VITE_SYNC_ORIGIN, validada em scripts/sync-origin.ts).
 */
function cspPlugin(origin: string | null): Plugin {
  const csp = buildCsp(origin);
  return {
    name: 'inject-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace('<!-- CSP -->', `<meta http-equiv="Content-Security-Policy" content="${csp}">`);
    },
  };
}

/** Com origem de API, reescreve o connect-src do dist/_headers. Sem origem, o arquivo copiado fica intacto. */
function headersPlugin(origin: string | null): Plugin {
  let outDir = 'dist';
  return {
    name: 'sync-origin-headers',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    // writeBundle (e não closeBundle): se o build falhou antes, não roda e não mascara o erro original.
    writeBundle() {
      if (!origin) return;
      const file = resolve(outDir, '_headers');
      if (!existsSync(file)) throw new Error(`${file} não existe: public/_headers não foi copiado para o build`);
      writeFileSync(file, applyOriginToHeaders(readFileSync(file, 'utf8'), origin));
    },
  };
}

/**
 * Injeta no dist/sw.js uma versão derivada do conteúdo do bundle (nomes com hash + HTML + sw.js, manifesto e ícone).
 * Build diferente => sw.js diferente => o navegador instala o novo e o activate apaga o cache antigo.
 */
function swVersionPlugin(): Plugin {
  let version = '';
  let assets: string[] = [];
  let outDir = 'dist';
  let publicDir = 'public';
  return {
    name: 'sw-version',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      for (const [name, item] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        hash.update(name);
        if (item.type === 'asset' && name.endsWith('.html')) hash.update(item.source);
      }
      // Arquivos de public/ não entram no bundle: sw.js (antes da substituição), manifesto e ícone também mudam a versão.
      for (const f of ['sw.js', 'manifest.webmanifest', 'icon.svg']) {
        hash.update(f);
        hash.update(readFileSync(resolve(publicDir, f)));
      }
      assets = Object.keys(bundle).filter((n) => !n.endsWith('.html') && !n.endsWith('.map')).map((n) => `./${n}`);
      version = hash.digest('hex').slice(0, 12);
    },
    closeBundle() {
      const file = resolve(outDir, 'sw.js');
      if (!existsSync(file)) throw new Error(`${file} não existe: o service worker não foi copiado para o build`);
      if (!version) throw new Error('versão do service worker não calculada');
      const src = readFileSync(file, 'utf8');
      if (!src.includes('__BUILD_VERSION__')) throw new Error('sw.js sem o marcador __BUILD_VERSION__');
      if (!src.includes('const ASSETS = [];')) throw new Error('sw.js sem o marcador ASSETS');
      if (src.split('const ASSETS = [];').length !== 2) throw new Error('sw.js deve ter exatamente um marcador ASSETS');
      writeFileSync(
        file,
        src.replaceAll('__BUILD_VERSION__', version).replace('const ASSETS = [];', `const ASSETS = ${JSON.stringify(assets)};`),
      );
    },
  };
}

export default defineConfig(({ command, isPreview, mode }) => {
  // Origem inválida derruba o build (e o dev) aqui, antes de qualquer arquivo ser gerado.
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const syncOrigin = parseSyncOrigin(env.VITE_SYNC_ORIGIN, { allowLocal: allowLocalOrigin(mode, env.VITE_SYNC_ALLOW_LOCAL) });
  return {
  base: './',
  define: { 'import.meta.env.VITE_SYNC_ORIGIN': JSON.stringify(syncOrigin ?? '') },
  // HTTPS no dev é obrigatório para a câmera funcionar ao testar pelo celular na rede local.
  plugins: [preact(), cspPlugin(syncOrigin), headersPlugin(syncOrigin), swVersionPlugin(), ...(command === 'serve' && !isPreview ? [basicSsl()] : [])],
  // Desenvolvimento: /api vai para a API local (npm run dev:api), como o Caddy faz em produção. Só no dev server (não no
  // preview). O Origin não é trocado: a API local (APP_ORIGIN) é que aceita a origem do Vite.
  server: {
    host: true,
    ...(command === 'serve' && !isPreview ? { proxy: { '/api': { target: process.env.API_PROXY ?? 'http://127.0.0.1:8787' } } } : {}),
  },
  build: { target: 'es2022', sourcemap: false },
  // PBKDF2 de 600 mil iterações por teste: 5 s (padrão) estoura com a máquina ocupada.
  test: { environment: 'node', include: ['tests/**/*.test.ts'], testTimeout: 30_000 },
  };
});
