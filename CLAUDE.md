# Portaria Encomendas — guia para o Claude

PWA (Preact + TypeScript + Vite) para a portaria registrar, avisar e dar baixa em encomendas.
Sem backend: tudo fica no aparelho, cifrado (AES-GCM 256, chave derivada do PIN via PBKDF2).
Leia o README.md para a visão completa de funcionalidades, segurança e LGPD.

## Comandos

- `npm run dev` — servidor HTTPS (certificado de teste) acessível pela rede local
- `npm test` — Vitest (testes em `tests/**/*.test.ts`, ambiente node + fake-indexeddb)
- `npm run typecheck` — `tsc` do app e de `scripts/`, `e2e/` (tsconfig.node.json)
- `npm run build` — typecheck + build para `dist/`
- `npm run e2e` — Playwright (`e2e/*.spec.ts`), celular simulado contra o build de produção
- `npm run pipeline` — pipeline autônomo com o Agent SDK (`scripts/pipeline.ts`): backlog → PR

Uma mudança só está pronta quando `npm run typecheck`, `npm test` e `npm run e2e` passam.
O backlog fica em `backlog.md`, mantido pelo agente `produto`.

## Camadas (respeite a direção das dependências)

- `src/domain/` — regras puras (etiqueta, encomenda, CSV). Sem DOM, sem IndexedDB. Tudo testável em node.
- `src/crypto/` — Web Crypto. Não importa nada de `db/` nem `ui/`.
- `src/db/` — IndexedDB (idb), sessão cifrada, backup. Pode usar `domain/` e `crypto/`.
- `src/ui/` — telas e componentes Preact. Pode usar todas as camadas acima; nenhuma camada importa `ui/`.

## Regras invioláveis

- Nada de dado pessoal em texto puro fora da sessão: todo registro persistido passa pelo vault.
- O PIN e a chave nunca são gravados nem logados. A chave é não extraível.
- Zero CDN, zero script inline, nada de `innerHTML`/`dangerouslySetInnerHTML`. A CSP é `script-src 'self'`.
- Sem servidor, analytics ou chamadas de rede para terceiros.
- Minimização LGPD: não adicionar CPF, RG, telefone ou outros dados não previstos sem decisão explícita.
- Entrada de etiqueta continua limitada em tamanho e a `[A-Za-z0-9-_.]`; CSV continua neutralizando `= + - @`.
- Restauração de backup valida PIN e integridade antes de apagar qualquer coisa.
- Não adicionar dependências de runtime sem justificar (tamanho do bundle, superfície de ataque).

## Estilo

- TypeScript estrito, sem `any` novo.
- Textos da interface em português do Brasil, curtos e diretos (usuário é porteiro, no celular, com pressa).
- Erros de domínio via `src/errors.ts`.
