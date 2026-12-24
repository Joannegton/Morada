# Portaria Encomendas — guia para o Claude

PWA (Preact + TypeScript + Vite), cliente de uma API própria (`server/`, Node 24 + Postgres) numa VPS. Os dados ficam no servidor, legíveis por ele; login, permissões e hierarquia são aplicados no servidor.
Decisão do usuário de 2026-12-23, que substitui a do ID-012 (E2E). Desenho em `docs/arquitetura-servidor-central.md`.
Para segurança e LGPD do modelo novo, leia `docs/arquitetura-servidor-central.md` e a seção "Mudança de arquitetura" do README. O restante do README descreve o legado.

> **Migração em andamento.** O bloco "Legado (cofre)" vale só para `src/crypto/`, `src/db/` e os módulos de sync/cofre existentes; neles só correções, nenhuma funcionalidade nova, até a remoção (PR 9 do plano). Todo o resto segue as "Regras novas". Código novo não importa `src/crypto/` nem `src/db/`. As "Regras que continuam" valem para os dois; em conflito vale a mais restritiva.

## Comandos

- `npm run dev` — servidor HTTPS (certificado de teste) acessível pela rede local
- `npm test` — Vitest (testes em `tests/**/*.test.ts`, ambiente node + fake-indexeddb)
- `npm run typecheck` — `tsc` do app e de `scripts/`, `e2e/` (tsconfig.node.json)
- `npm run build` — typecheck + build para `dist/`
- `npm run e2e` — Playwright (`e2e/*.spec.ts`), celular simulado contra o build de produção
- `cd server && npm run typecheck && npm test` — servidor (Node 24, PGlite, `node:test`)
- `npm run pipeline` — pipeline autônomo com o Agent SDK (`scripts/pipeline.ts`): backlog → PR

Uma mudança só está pronta quando `npm run typecheck`, `npm test` e `npm run e2e` passam **e** `cd server && npm run typecheck && npm test` passa (os testes do servidor são sempre obrigatórios).
O backlog fica em `backlog.md`, mantido pelo agente `produto`.

## Camadas (respeite a direção das dependências)

Alvo da migração:

- `shared/domain/` — regras puras usadas por `src/` e `server/` (etiqueta, encomenda, CSV, permissões, senha). Sem DOM, sem IndexedDB, sem Node específico. Imports com extensão `.ts`.
- `src/domain/` — só o que é da tela.
- `src/api/` — `fetch` para a API; substitui `src/db/`.
- `src/ui/` — telas e componentes Preact. Nenhuma camada importa `ui/`.
- `server/` — projeto Node próprio (`package.json`, testes `node:test`). Importa `shared/` e nada de `src/`; `src/` não importa nada dele; conversam por HTTP.

Legado, até a remoção: `src/crypto/` (Web Crypto; não importa `db/` nem `ui/`) e `src/db/` (IndexedDB, sessão cifrada, backup). `src/domain/` segue puro.

## Regras novas (valem para tudo que for escrito a partir de agora)

- Permissão é decidida **no servidor** com `can`/`canManage` de `shared/domain/permissions.ts`; a tela só esconde. Toda rota declara sua `action`.
- Toda consulta é escopada pelo `condo_id` **da sessão** (nunca do cliente), com RLS e `withCondo`. Rota nova exige teste de isolamento entre condomínios e entrada na matriz rotas x papéis.
- Senha só como hash scrypt. Senha, token, cookie e corpo de requisição nunca são logados; logs sem IP nem dado pessoal (erros só com o código).
- Sessão só por cookie `__Host-` HttpOnly, Secure e SameSite=Strict. Métodos que gravam exigem `Origin` própria e `application/json`.
- Nenhum dado pessoal persistido no aparelho (IndexedDB, localStorage, cache do service worker). O SW não intercepta `/api/`.
- Senha nova passa por `validateNewPassword` (8+ ou 12+ para síndico e subsíndico, com número, maiúscula e caractere especial), aplicada no servidor.
- Toda ação de suporte grava `audit_log`, visível à administração (síndico e subsíndico). A auditoria protege contra erro e dá transparência; não contra operador mal-intencionado.
- Dumps do banco sempre cifrados, com a chave fora da VPS, inclusive o dump pré-restauração (S19).
- Os requisitos S1–S23 de `docs/arquitetura-servidor-central.md` são obrigatórios no PR indicado em cada um, com os testes listados.
- Aparelho (S1): o SW só com lista do que pode (`./`, `index.html`, manifest, ícones, `/assets/*`); `/api/` nunca em cache. O cliente novo apaga os caches `portaria-shell-*`, o IndexedDB, as chaves `pe:*` e o `sessionStorage`. Logout com `Clear-Site-Data: "cache"` e `location.replace('./')`.
- Banco (S2, S13): RLS `ENABLE` + `FORCE` em toda tabela com `condo_id`; `withCondo` é a única via de consulta (`db.query` proibido fora de `db/`, com teste); FKs compostas `(condo_id, id)`; `portaria_app` sem leitura de `sessions` nem de `password_hash`; funções `auth_*` `SECURITY DEFINER` com `search_path` fixo e `EXECUTE` só para `portaria_app`; o segredo do `portaria_maint` nunca no contêiner `api`; SQL sempre parametrizado e `LIKE` escapando `%`, `_` e `\`.
- Sessão (S3, S14): inatividade e limite de 12 h aplicados no servidor; GET não renova, só gravações e `POST /auth/activity`; token novo no login e na troca de senha (que apaga as outras); máximo de 5 sessões; condomínio suspenso dá 403; mudar papel, desativar e redefinir derrubam as sessões.
- Login (S4, S5): bloqueio por (conta, prefixo de IP) antes do scrypt; usuário inexistente pelo mesmo caminho; fila de scrypt com teto e 503; `TRUST_PROXY` obrigatório em produção.
- Senha provisória (S7): sorteada pelo servidor, mostrada uma vez, válida por 72 h; `must_change_password` aplicado no servidor (403); nunca em log, auditoria nem na saída de erro da CLI; só uma vez no stdout de quem roda.
- Logs (S9): de erro só `err.code`.
- CLI de suporte (S6): todo comando, inclusive de leitura, exige `--por` e grava `audit_log` encadeado; `exportar` só para stdout ou `age`.
- Entradas validadas no servidor com o domínio (etiqueta, `cleanText`, teto de JSON). PNG da assinatura com IHDR conferido, CSP `sandbox`, e o porteiro vê só as próprias retiradas (S12).
- Ninguém age sobre si; morador só por convite (S16).
- A API responde com `Cache-Control: no-store` e `Vary: Cookie` (S21).

## Regras que continuam

- Zero CDN, zero script inline, nada de `innerHTML`/`dangerouslySetInnerHTML`. CSP com `script-src 'self'` e `connect-src 'self'`.
- Sem analytics e sem chamadas de rede para terceiros. A única rede é a API da própria origem (no legado, até o PR 9, também a origem de `VITE_SYNC_ORIGIN`).
- Minimização LGPD: não adicionar CPF, RG, e-mail ou outros dados não previstos sem decisão explícita.
- Entrada de etiqueta limitada em tamanho e a `[A-Za-z0-9-_.]`; CSV neutraliza `= + - @` e nunca leva telefone.
- Não adicionar dependências de runtime sem justificar (tamanho do bundle, superfície de ataque).

## Legado (cofre): vale só para o código atual até a remoção

- Nada de dado pessoal em texto puro fora da sessão: todo registro persistido passa pelo vault.
  - Única exceção: `meta['login-index']` (ID-058u, `docs/cofre-fechaduras.md`). Índice local de entrada por usuário, só com tags HMAC-SHA-256 (chave não extraível) e o número da fechadura; o usuário nunca é gravado em claro; fora de backup, sync e cópia; a entrada sai na mesma transação da remoção da pessoa; é recriado no `clearAll`.
- O PIN e a chave nunca são gravados nem logados. As chaves de uso (dados, ids, KEK) são não extraíveis. O segredo mestre M só existe em bytes de forma transitória (geração, troca de PIN, migração v2→v4, pareamento, código de recuperação, rotação); nunca é gravado nem enviado sem embrulho; no desbloqueio é desembrulhado direto para chave não extraível.
- Sincronização **opcional**, cifrada de ponta a ponta, só para `VITE_SYNC_ORIGIN` (ID-012; `docs/arquitetura-sync.md`). Sem a variável, `connect-src 'self'`.
- Restauração de backup valida PIN e integridade antes de apagar qualquer coisa.

## Estilo

- TypeScript estrito, sem `any` novo.
- Textos da interface em português do Brasil, curtos e diretos (usuário é porteiro, no celular, com pressa).
- Erros de domínio em `shared/errors.ts` (que `src/errors.ts` reexporta).
