/**
 * Limpeza do aparelho (S1): o cliente novo não guarda dado pessoal em lugar nenhum; o que a versão com cofre deixou
 * (bancos IndexedDB, chaves `pe:*`, sessionStorage, respostas de /api/ no Cache Storage) é apagado.
 * Roda em TODO boot de propósito (e não só na primeira abertura): é barato, não depende de marcador gravado no aparelho
 * e cobre um perfil que volte a ter restos (aba velha, outro cliente). Nunca lança: falha aqui não impede de entrar.
 */

const SHELL_PREFIX = 'portaria-shell-';
/** Nomes do banco do legado, caso o navegador não ofereça `indexedDB.databases()`. */
const LEGACY_DB_NAMES = ['portaria-encomendas'];

function deleteDatabase(name: string): Promise<void> {
  return new Promise((done) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = req.onerror = req.onblocked = () => done();
    } catch {
      done();
    }
  });
}

/**
 * Caches do shell: apaga os que não são o atual (se o nome atual é conhecido) e, em cada um, qualquer entrada de /api/.
 * Também roda antes do logout recarregar a página, já que o Clear-Site-Data "cache" não alcança o Cache Storage.
 */
export async function purgeShellCaches(current: string | null): Promise<void> {
  try {
    for (const name of await caches.keys()) {
      if (!name.startsWith(SHELL_PREFIX)) continue;
      if (current !== null && name !== current) {
        await caches.delete(name);
        continue;
      }
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname.includes('/api/')) await cache.delete(req);
      }
    }
  } catch {
    // sem Cache Storage
  }
}

export async function cleanLegacyDevice(currentShellCache: string | null = null): Promise<void> {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith('pe:')) localStorage.removeItem(key);
    }
  } catch {
    // armazenamento bloqueado
  }
  try {
    sessionStorage.clear();
  } catch {
    // idem
  }
  await purgeShellCaches(currentShellCache);
  try {
    const found = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    const names = new Set<string>(LEGACY_DB_NAMES);
    for (const d of found) if (d.name) names.add(d.name);
    await Promise.all([...names].map(deleteDatabase));
  } catch {
    // sem IndexedDB
  }
}
