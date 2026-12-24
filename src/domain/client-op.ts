/**
 * Identificador de operação (`clientOpId`) para gravações idempotentes: um por operação, o MESMO no retry.
 * `key` descreve o conteúdo da operação (código, apto, itens, nome...): mudou o conteúdo, é outra operação e sai id novo;
 * igual (retry depois de erro de rede ou 5xx), volta o mesmo id e o servidor responde com o registro que já gravou.
 * Só em memória; `done()` ao concluir (sucesso) ou ao descartar o formulário.
 */
export interface OpTracker {
  idFor(key: string): string;
  /** Dado pesado da operação (ex.: bytes do PNG), gerado uma vez e reaproveitado no retry da MESMA `key`. */
  payloadFor<T>(key: string, make: () => Promise<T>): Promise<T>;
  done(): void;
}

export function createOpTracker(newId: () => string = () => crypto.randomUUID()): OpTracker {
  let cur: { key: string; id: string; payload?: unknown } | null = null;
  return {
    idFor(key) {
      if (!cur || cur.key !== key) cur = { key, id: newId() };
      return cur.id;
    },
    async payloadFor<T>(key: string, make: () => Promise<T>): Promise<T> {
      if (!cur || cur.key !== key) cur = { key, id: newId() };
      const op = cur;
      if (op.payload === undefined) op.payload = await make();
      return op.payload as T;
    },
    done() {
      cur = null;
    },
  };
}

/** Chave estável de uma operação a partir dos seus campos. */
export const opKey = (...parts: readonly (string | readonly string[])[]): string => JSON.stringify(parts);
