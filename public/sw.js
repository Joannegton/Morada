/*
 * Service worker: permite abrir o app sem internet.
 * - Navegação (HTML): rede primeiro, cache como reserva -> atualizações chegam assim que houver rede.
 *   Só a navegação para o próprio app (escopo './' ou './index.html') grava o shell no cache, e só se ok e 'basic'.
 *   O index.html em cache é servido apenas se a rede falhar ou o servidor responder 5xx.
 *   3xx (opaqueredirect), 4xx e demais respostas passam como vieram e nunca são gravadas.
 * - Assets com hash (/assets/*): cache primeiro (são imutáveis); só grava resposta ok e da própria origem.
 * Nunca intercepta requisições de outra origem, métodos diferentes de GET, caminhos /v1/ (API de sincronização)
 * nem pedidos com cabeçalho Authorization.
 * Não armazena dados de encomendas: eles ficam só no IndexedDB, criptografados.
 *
 * ATENÇÃO: o marcador de versão (BUILD_VERSION entre sublinhados duplos) e a linha de ASSETS vazia são substituídos no build (vite.config.ts).
 * Não os reformate nem renomeie, senão o build falha.
 *
 * Atualização: skipWaiting + clients.claim. O activate apaga os caches antigos, mas MANTÉM o imediatamente anterior:
 * uma aba aberta com a versão velha pode importar depois um chunk lazy (ex.: ZXing do leitor) que só existe lá,
 * e caches.match procura em todos os caches. O anterior some na atualização seguinte.
 */
const PREFIX = 'portaria-shell-';
const CACHE = PREFIX + '__BUILD_VERSION__';
// Assets com hash do build (lista injetada no build): sem isso, o que a 1a visita carregou antes do SW
// assumir o controle não estaria no cache e o app não abriria offline.
const ASSETS = [];
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', ...ASSETS];

self.addEventListener('install', (event) => {
  // cache: 'reload' evita pré-cachear cópias velhas do cache HTTP do navegador.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        const outros = keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE);
        // keys() vem na ordem de criação: o último dos outros é a versão imediatamente anterior.
        const apagar = outros.slice(0, -1);
        return Promise.all(apagar.map((k) => caches.delete(k)));
      })
      .then(() => self.clients.claim()),
  );
});

function ehPaginaDoApp(url) {
  const scope = new URL(self.registration.scope);
  return url.pathname === new URL('./', scope).pathname || url.pathname === new URL('./index.html', scope).pathname;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // API de sincronização (pode estar na mesma origem do app): nunca intercepta nem grava em cache.
  if (url.pathname.startsWith('/v1/')) return;
  if (request.headers && request.headers.has('Authorization')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok && response.type === 'basic' && ehPaginaDoApp(url)) {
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
