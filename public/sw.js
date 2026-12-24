/*
 * Service worker: permite abrir o app (o shell) sem internet. Nada mais (S1).
 * LISTA DO QUE PODE, dentro do escopo do app e na própria origem, só por GET:
 *   './' e './index.html' (navegação), './manifest.webmanifest', './icon.svg' e './assets/*' (arquivos com hash do build).
 * Todo o resto passa direto para a rede, sem respondWith e sem cache: em especial '/api/' (dados de encomendas, sessão),
 * mas também qualquer outra rota. Nada de dado pessoal fica no cache.
 * - Navegação: rede primeiro, cache como reserva. Só 200 'basic' da página do app grava o shell; o index.html em cache é
 *   servido apenas se a rede falhar ou o servidor responder 5xx. 3xx, 4xx e demais respostas passam como vieram.
 * - Assets com hash: cache primeiro (são imutáveis); só grava resposta ok e da própria origem.
 *
 * ATENÇÃO: o marcador de versão (BUILD_VERSION entre sublinhados duplos) e a linha de ASSETS vazia são substituídos no build (vite.config.ts).
 * Não os reformate nem renomeie, senão o build falha.
 *
 * Atualização: skipWaiting + clients.claim. O activate apaga TODOS os outros caches 'portaria-shell-' (inclusive o anterior:
 * os caches das versões com cofre e o de uma versão antiga nunca sobrevivem).
 */
const PREFIX = 'portaria-shell-';
const CACHE = PREFIX + '__BUILD_VERSION__';
// Assets com hash do build (lista injetada no build): sem isso, o que a 1a visita carregou antes do SW
// assumir o controle não estaria no cache e o app não abriria offline.
const ASSETS = [];
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', ...ASSETS];

// O app pergunta, antes da primeira chamada à API, se quem controla a página é este service worker (um antigo não responde).
self.addEventListener('message', (event) => {
  if (event.data === 'portaria-sw?' && event.ports && event.ports[0]) event.ports[0].postMessage({ cache: CACHE });
});

self.addEventListener('install', (event) => {
  // cache: 'reload' evita pré-cachear cópias velhas do cache HTTP do navegador.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Caminho relativo ao escopo do app, ou null se a URL não é da própria origem e do escopo. */
function relativo(url) {
  if (url.origin !== self.location.origin) return null;
  const base = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(base)) return null;
  return url.pathname.slice(base.length);
}

function ehPaginaDoApp(rel) {
  return rel === '' || rel === 'index.html';
}

/** A lista do que pode. Tudo fora dela (inclusive /api/) não é interceptado. */
function permitido(rel) {
  if (rel === null) return false;
  return ehPaginaDoApp(rel) || rel === 'manifest.webmanifest' || rel === 'icon.svg' || rel.startsWith('assets/');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const rel = relativo(url);
  if (!permitido(rel)) return;
  if (request.headers && request.headers.has('Authorization')) return;

  if (request.mode === 'navigate') {
    if (!ehPaginaDoApp(rel)) return;
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE).then((cache) => cache.put('./index.html', copy)));
            return response;
          }
          // Só erro do servidor (5xx) cai para o shell bom já guardado; o resto passa como veio.
          if (response.status >= 500) return (await caches.match('./index.html')) || response;
          return response;
        })
        .catch(() => caches.match('./index.html')),
    );
    return;
  }

  event.respondWith(
    // ignoreVary: scripts de módulo vão com Origin (cors) e o servidor pode responder Vary: Origin;
    // as entradas do precache foram gravadas sem esse cabeçalho.
    caches.match(request, { ignoreVary: true }).then(
      (cached) =>
        cached ||
        fetch(request).then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
          }
          return response;
        }),
    ),
  );
});
