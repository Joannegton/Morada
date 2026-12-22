interface ImportMetaEnv {
  /** Origem da API de sincronização, já validada e normalizada no build; vazia quando o build não tem sync. */
  readonly VITE_SYNC_ORIGIN?: string;
}
