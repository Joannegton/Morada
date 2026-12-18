import { defineConfig, type Plugin } from 'vitest/config';
import preact from '@preact/preset-vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

/**
 * Content-Security-Policy só no build: em dev o Vite injeta scripts inline (HMR).
 * Em produção nenhum script/estilo externo ou inline é permitido.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

function cspPlugin(): Plugin {
  return {
    name: 'inject-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<!-- CSP -->',
        `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
      );
    },
  };
}

export default defineConfig(({ command, isPreview }) => ({
  base: './',
  // HTTPS no dev é obrigatório para a câmera funcionar ao testar pelo celular na rede local.
  plugins: [preact(), cspPlugin(), ...(command === 'serve' && !isPreview ? [basicSsl()] : [])],
  server: { host: true },
  build: { target: 'es2022', sourcemap: false },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
}));
