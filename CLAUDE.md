# Portaria Encomendas — guia para o Claude

PWA (Preact + TypeScript + Vite) para a portaria registrar, avisar e dar baixa em encomendas.
Sem backend obrigatório: tudo fica no aparelho, cifrado (AES-GCM 256, chave derivada do PIN via PBKDF2). A sincronização entre aparelhos é opcional e usa o servidor próprio do usuário (`server/`).
Leia o README.md para a visão completa de funcionalidades, segurança e LGPD.

## Comandos

- `npm run dev` — servidor HTTPS (certificado de teste) acessível pela rede local
- `npm test` — Vitest (testes em `tests/**/*.test.ts`, ambiente node + fake-indexeddb)
- `npm run typecheck` — `tsc` do app e de `scripts/`, `e2e/` (tsconfig.node.json)
- `npm run build` — typecheck + build para `dist/`
- `npm run e2e` — Playwright (`e2e/*.spec.ts`), celular simulado contra o build de produção
- `cd server && npm run typecheck && npm test` — servidor de sincronização (Node 24, PGlite, `node:test`)
- `npm run pipeline` — pipeline autônomo com o Agent SDK (`scripts/pipeline.ts`): backlog → PR

Uma mudança só está pronta quando `npm run typecheck`, `npm test` e `npm run e2e` passam (e, se tocou em `server/`, `cd server && npm run typecheck && npm test`).
O backlog fica em `backlog.md`, mantido pelo agente `produto`.

## Camadas (respeite a direção das dependências)

- `src/domain/` — regras puras (etiqueta, encomenda, CSV). Sem DOM, sem IndexedDB. Tudo testável em node.
- `src/crypto/` — Web Crypto. Não importa nada de `db/` nem `ui/`.
- `src/db/` — IndexedDB (idb), sessão cifrada, backup. Pode usar `domain/` e `crypto/`.
- `src/ui/` — telas e componentes Preact. Pode usar todas as camadas acima; nenhuma camada importa `ui/`.
- `server/` — servidor de sincronização opcional (projeto Node próprio, com `package.json` e testes `node:test`). Não importa nada de `src/` e `src/` não importa nada dele; só conversam por HTTP.

## Regras invioláveis

- Nada de dado pessoal em texto puro fora da sessão: todo registro persistido passa pelo vault.
  - Única exceção: `meta['login-index']` (ID-058u, `docs/cofre-fechaduras.md`). Índice local de entrada por usuário, só com tags HMAC-SHA-256 (chave não extraível) e o número da fechadura; o usuário nunca é gravado em claro. Fora de backup, sync e cópia; a entrada sai na mesma transação da remoção da pessoa; é recriado no `clearAll`; quem extrai a chave do aparelho (perícia) só testa nomes e descobre quem é da equipe.
- O PIN e a chave nunca são gravados nem logados. A chave é não extraível.
- As chaves de uso (dados, ids, KEK) são não extraíveis. O segredo mestre M só existe em bytes, de forma transitória, na geração, troca de PIN, migração v2→v4 (uma vez), pareamento, criação do código de recuperação e rotação; nunca é gravado nem enviado sem embrulho; no desbloqueio é desembrulhado direto para chave não extraível.
- Zero CDN, zero script inline, nada de `innerHTML`/`dangerouslySetInnerHTML`. A CSP é `script-src 'self'`.
- Sem analytics e sem chamadas de rede para terceiros. A única rede permitida é a sincronização **opcional** com o servidor próprio do usuário (decisão do ID-012; `server/`, `docs/arquitetura-sync.md`): cifrada de ponta a ponta, só para a origem configurada em `VITE_SYNC_ORIGIN`, sem CDN, sem serviço de terceiros e com o servidor vendo apenas blobs cifrados. Sem a variável, o app não fala com ninguém (`connect-src 'self'`).
- Minimização LGPD: não adicionar CPF, RG, telefone ou outros dados não previstos sem decisão explícita.
- Entrada de etiqueta continua limitada em tamanho e a `[A-Za-z0-9-_.]`; CSV continua neutralizando `= + - @`.
- Restauração de backup valida PIN e integridade antes de apagar qualquer coisa.
- Não adicionar dependências de runtime sem justificar (tamanho do bundle, superfície de ataque).

## Estilo

- TypeScript estrito, sem `any` novo.
- Textos da interface em português do Brasil, curtos e diretos (usuário é porteiro, no celular, com pressa).
- Erros de domínio via `src/errors.ts`.
