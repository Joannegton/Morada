# Servidor de sincronização

Guarda blobs cifrados de ponta a ponta e metadados mínimos. Desenho completo em `../docs/arquitetura-sync.md`.
Estado atual (ID-027 + ID-032): `GET /healthz`, adaptador de banco, migrations, esquema da seção 4.1, CLI `enroll`, cadastro (`POST /v1/condos`), autenticação por token, rotas de aparelhos, limites diários, rate limit, CORS e diário de segurança. Push/pull (ID-033), pareamento, recuperação, rotação e recadastro (ID-034) existem.

## Requisitos e execução

- Node 24 (>= 24.16): roda TypeScript direto por type stripping nativo, sem flag e sem build. Por isso o código usa `import './x.ts'` e só sintaxe "apagável" (`erasableSyntaxOnly`: sem `enum`, `namespace` ou parameter properties).
- `npm install`, depois `DATABASE_URL=postgres://... npm start`.

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL` | sim | Conexão da API, com o papel `portaria_app`: `postgres://portaria_app@host:5432/banco` |
| `DATABASE_PASSWORD_FILE` | não | Arquivo com a senha; é montada na URL (que então não pode ter senha) |
| `MIGRATION_DATABASE_URL` | não | Conexão das migrations, com o dono do schema (`portaria_owner`). **Sem ela, a API não migra**: em produção as migrations rodam no serviço `api-migrate` (`npm run migrate`, execução única) e a API nem recebe a credencial do dono. Em desenvolvimento, defina-a (ou rode `npm run migrate`) antes de `npm start` |
| `MIGRATION_DATABASE_PASSWORD_FILE` | não | Idem, para a conexão das migrations |
| `PORT` | não | padrão 8080 |
| `CORS_ORIGIN` | não | origem do PWA (`https://host`). Só ela recebe `Access-Control-Allow-Origin` (sem credentials). Vazia: nenhum cabeçalho CORS |
| `TRUST_PROXY` | não | `caddy` (último item do `X-Forwarded-For`) ou `cloudflare` (`CF-Connecting-IP`). Vazia: IP do socket |
| `TRUST_PROXY_FROM` | com `TRUST_PROXY` | CIDRs dos proxies confiáveis, separados por vírgula. Os cabeçalhos de proxy só valem se o socket estiver nesta lista; sem ela com `TRUST_PROXY`, a API não sobe |
| `ADMIN_SECRET_PATH` | não | arquivo do segredo do listener administrativo (padrão `os.tmpdir()/portaria-admin.secret`; caminho absoluto). Fica **fora** do volume do diário, para a cópia do diário não levar o segredo. No Windows o modo 0600 é ignorado: vale a ACL do diretório |
| `ADMIN_PORT` | não | porta do listener administrativo (padrão 8788; só `127.0.0.1`, não publicada). A CLI `reset-recovery` fala com ele; o segredo é gerado a cada subida (ver `ADMIN_SECRET_PATH`) |
| `JOURNAL_DIR` | não | diretório do diário de segurança (padrão `/journal`; arquivo `security.log`). Volume próprio, fora do Postgres e dos dumps |

Config inválida encerra o processo com mensagem clara (nunca ecoando URL nem senha). Migrations rodam no boot, com a conexão do dono (sem timeout de comando) e depois a API abre o pool com `statement_timeout` de 5 s e `query_timeout` de 6 s. SIGTERM/SIGINT encerram com graça. `unhandledRejection`/`uncaughtException` e erros do pool são logados só com nome e código, e `EADDRINUSE` tem mensagem própria.

Senhas de arquivo: 16 a 128 caracteres de `A-Z a-z 0-9 . _ ~ -`, sem espaço nem outros símbolos, e nunca o texto de exemplo ("troque..."). Uma senha fora disso é recusada na subida.

## Dependências

- Runtime: **só `pg`**, o driver oficial do Postgres. HTTP usa `node:http`; um framework traria dezenas de pacotes transitivos para poucas rotas.
- Dev: `typescript`, `@types/node`, `@types/pg`, `@electric-sql/pglite` (Postgres real em WASM, para testes sem Docker). Testes usam `node:test`, sem runner extra.

## HTTP

Limites: `headersTimeout` 10 s, `requestTimeout` 30 s, `keepAliveTimeout` 5 s, cabeçalhos até 8 KiB, 256 conexões, 100 requisições por conexão. Rota desconhecida: 404; método errado: 405 com `Allow`; corpo em rota que não o espera: 400. `readBody` (`src/app.ts`) aplica o teto de 2 MiB: 411 sem tamanho, 413 acima do teto (a conexão é derrubada). Toda resposta leva CSP `default-src 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. O resultado do `/healthz` fica em cache por 1 s. Erros internos viram `500 {"error":"internal"}` sem detalhe. Logs: método, rota-modelo, status e duração.

## API v1 (ID-032)

- **Cadastro:** `docker compose exec api node src/cli.ts enroll` imprime um código de uso único (20 caracteres, 100 bits, 24 h); só o SHA-256 fica em `cli_codes`. `POST /v1/condos {enrollCode, keyId, tokenHash}` consome o código atomicamente, cria o condomínio e o aparelho criador (`recovery_reset_device` = criador) e grava `device-added`.
- **Token:** 32 bytes aleatórios em base64url no `Authorization: Bearer`; `tokenHash` = SHA-256 desses 32 bytes (base64). O banco só guarda o hash; a busca é pelo hash e o resultado é conferido em tempo constante. 401 `unauthorized`; revogado: 403 `revoked` com `reason` e `on`; pendente fora de `GET /v1/pairings/:id/result`: 403 `pending`.
- **Aparelhos:** `GET /v1/devices`, `PUT /v1/devices/me`, `DELETE /v1/devices/me` (motivo `left`), `DELETE /v1/devices/:id`. Limite de 2 revogações/dia (consulta exata de 4.1 sob `FOR UPDATE` do condomínio); revogar pendente grava `pairing-rejected` e não conta. O limite de 5 adições/dia (`added_today + pairing-rejected de hoje + pendentes`) está em `src/limits.ts` (`assertAddLimit`) e é usado no claim de pareamento (`insertPendingDevice`, `src/devices.ts`) e, sem a parcela dos pendentes, no confirm.
- **Respostas autenticadas** levam `epoch`, `head` e `jseq` no corpo e em `X-Epoch`, `X-Head`, `X-Jseq` (o 204 não tem corpo).
- **Rate limit** (memória, sem limite global): 120 req/min por IP, 600/min para preflight `OPTIONS`, 60 req/min por aparelho, `POST /v1/condos` 5/h por IP. IPv6 agregado em /64 (/48 nas chaves de 1 h, que ficam num mapa próprio). Mapa cheio de janelas vivas: chave nova recebe 429 e nenhuma chave viva é removida. 429 com `Retry-After`.
- **Aparelho que age:** toda rota que altera estado trava o condomínio e a linha do aparelho (`assertActorActive`); dois aparelhos que se revogam ao mesmo tempo, só um passa (o outro recebe 403 `revoked`). Erros de resposta autenticada também levam `jseq`.
- **Diário** (`src/journal.ts`): `intent` + fsync dentro da transação, antes do COMMIT; `commit` + fsync depois. `seq` e `h` encadeados; `verifyJournalFile()` confere a cadeia e lista os `tx` sem `commit`. Ao abrir, a cadeia é conferida (quebrada: a API não sobe) e uma última linha incompleta é cortada. Se a escrita falhar, o diário recusa novas gravações, `/healthz` passa a 503 e o processo loga e encerra (o orquestrador reinicia e relê a cadeia). Ao criar o arquivo, faz fsync do diretório; o corte da ponta incompleta também faz fsync, loga só a quantidade de bytes, e uma linha selada válida sem `\n` recusa subir. O número de `tx` sem `commit` é logado na abertura. Todo motivo de revogação emite `token-revoked` (`revokeDevice` em `src/devices.ts`).

### Sync (ID-033, `src/sync.ts`)

- `POST /v1/sync/push` e `GET /v1/sync/pull` exigem token ativo e `X-Key-Id` (16 bytes em base64). Ausente ou malformado: 400; diferente de `condos.key_id`: 409 `key_mismatch` com `epoch` e `head` no corpo.
- **Push** (1 a 100 itens): uma transação com `FOR UPDATE` no condomínio (`lockCondo`) e `assertActorActive`; um único SELECT traz os metadados de todos os rids do lote. A `rev` sobe 1 a 1 por item `ok`, sem buraco.
  - **Corpo de 2 MiB, contado no JSON serializado** (base64 incluído). O cliente corta o lote por tamanho; o limite de 100 itens vale junto.
  - **Status por item:** `ok`; `conflict` (`baseRev` diferente da atual, inclusive maior, ou rid inexistente com `baseRev` > 0; `current` com o blob atual ou `null`); `rejected` com `reason`: `size` (vivo fora de 540..262172 B), `tombstone_size` (`deleted` sem 284 B exatos), `duplicate_rid`, `quota` (2 GiB ou 300 mil registros por condomínio, via `condos.records_count`; encolher nunca é recusado) e `invalid` (extensão do doc: rid, `baseRev`, `deleted` ou base64 malformado). Só corpo fora de forma, sem `changes` ou com 0 ou mais de 100 itens dá 400.
  - **`reason` desconhecido:** o cliente trata como rejeição genérica, mantém o item sujo e não reenvia em laço; só uma nova gravação local o reenvia.
  - **Conflito com orçamento:** os blobs de `current` somam no máximo 4 MiB de base64 por resposta. Esgotado o orçamento, ou com `baseRev` acima da rev atual (o blob nem é lido), o item vem `conflict` com `current: {rev, deleted}` sem `blob` e `truncated: true`; o cliente busca o registro pelo pull.
- **Pull:** `since`, `limit` (1 a 1000, padrão 500) e `full=1`. Página cortada por quantidade e por 4 MiB de base64 (sempre ao menos 1 item). Resposta: `changes`, `next`, `hasMore`, `epoch`, `head`. A consulta final (depois dos registros) relê `head`, `gc_rev`, `key_id` e se o aparelho foi revogado: GC no meio da leitura dá 410 (sem `full=1`), revogação no meio dá 403.
  - **`full=1` em todas as páginas** do pull inicial e do resync, **sempre começando em `since=0`**; as páginas seguintes seguem `next` com `full=1`. Sem `full=1`, `since < gc_rev` (inclusive 0) dá 410 `resync_required`.
- **GC** (`gcTombstones`; job diário `startGcJob`, 1º disparo 60 s após o boot, sem sobreposição): apaga tombstones com `deleted_on` anterior a hoje menos 90 dias, por condomínio e em lotes sob o `FOR UPDATE`; abate `bytes_used` e `records_count` e leva `gc_rev` à maior rev apagada. Cada transação usa `SET LOCAL statement_timeout = 60000` (a API usa 5 s). Índice parcial `records_gc` (migration 0002). Erros logam só nome e código. O shutdown espera o GC em curso (até o teto de 10 s do desligamento; uma transação interrompida dá rollback).
- **Base64** (`decodeB64`): um alfabeto por valor (`+/` ou `-_`, nunca misturados), padding exato ou nenhum, forma canônica.
- Erro de rota que aceita corpo antes de ler o corpo fecha a conexão (`Connection: close`).
- Sync não grava no diário de segurança (não é evento de segurança).

### Limites e garantias (leia antes de operar)

- **500 pode ter efeito aplicado.** A resposta pode se perder depois do COMMIT (ou a linha `commit` do diário falhar). O cliente reenvia: as operações são idempotentes (revogar quem já está revogado é 204 sem efeito novo).
- **A cadeia `h` não protege contra adversário.** É SHA-256 sem chave: detecta corrupção e edição no meio do arquivo, mas quem tem acesso de escrita ao volume pode refazer a cadeia inteira. A proteção contra isso é o volume separado com permissões 0700/0600 e a cópia externa (ID-041).
- **Virada do dia dos limites é em UTC** (ou no fuso do banco): `current_date` do Postgres define "hoje" nos limites de 2 revogações e 5 adições, e o `Retry-After` conta até essa meia-noite.
- **Expurgo de 365 dias dos `security_events` ainda não existe.** A API não tem `DELETE` nem `UPDATE` nessa tabela nem acesso a `schema_migrations` (a migration `0001` revoga); o expurgo precisará rodar com o dono do schema.

## Banco: dois papéis

`deploy/roles.sql` cria, sem superusuário, sem `CREATEROLE` e sem `CREATEDB`:

- `portaria_owner`: dono do banco e das tabelas; só as migrations o usam.
- `portaria_app`: o que a API usa. `SELECT/INSERT/UPDATE/DELETE` nas tabelas (exceto `security_events`, só `SELECT/INSERT`, e `schema_migrations`, sem acesso: a migration `0001` revoga, já que o `roles.sql` roda antes das tabelas existirem) e `USAGE` nas sequences, inclusive nas tabelas de migrations futuras (default privileges), mais `idle_in_transaction_session_timeout = 15s`. Não consegue `CREATE TABLE`, `DROP`, `ALTER` nem `TRUNCATE`.

No compose, o script roda uma vez na criação do volume (`/docker-entrypoint-initdb.d`). Para refazer, `docker compose down -v` (apaga os dados).

## Testes

- `npm test`: roda no Windows sem Docker (PGlite). `npm run typecheck`: tsc estrito.
- Contra um Postgres de verdade, defina `TEST_DATABASE_URL` (o `pg.test.ts` APAGA as tabelas do app, use um banco descartável; os testes de concorrência da API usam um schema próprio, criado e removido por eles) e, para o teste de privilégios, `TEST_APP_DATABASE_URL` (depois de rodar `deploy/roles.sql` com `psql`). O CI faz isso com um service container e também roda um `docker build` de verificação.

## Docker (deploy/)

```
cd deploy
sh gerar-segredos.sh     # cria secrets/ com 3 senhas aleatórias (chmod 700 na pasta, 600 nos arquivos)
cp env.example .env      # opcional: CORS_ORIGIN
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
docker compose down -v   # -v apaga o volume do banco
```

- `api-migrate` (execução única, só ele tem a senha do dono) aplica as migrations; a `api` espera `service_completed_successfully` e só recebe a senha do `portaria_app`. Todos os serviços usam `json-file` com `max-size 10m` e `max-file 3`.
- `db` (postgres:17-alpine) usa `POSTGRES_PASSWORD_FILE` (Docker secrets) e não publica porta. `api` lê as senhas de `/run/secrets/*`.
- Senhas: `secrets/` fica fora do git. Mantenha `chmod 600` nos arquivos e `700` na pasta. Atenção: o container da api roda como uid 1000 (`node`); num servidor Linux, o dono dos arquivos precisa ser esse uid (ou o do usuário que os lê no container), senão a leitura falha com "não foi possível ler o arquivo". O script de roles roda como `postgres` dentro do container, que também precisa ler as senhas. Não é verificado no Windows.
- Rede `backend` (`internal: true`, só db + api, sem saída) e `edge` (única com a porta publicada, hoje em `127.0.0.1:8080`).
- Os dois serviços têm `no-new-privileges`, limite de memória e de processos; a api roda como usuário `node`, com sistema de arquivos somente leitura e `cap_drop: ALL`.
- **Ficam para o ID-041:** Caddy (HTTPS, única porta publicada), serviço de backup (`pg_dump`) e fixar as imagens por digest.

## Migrations

`migrations/NNNN_nome.sql` (minúsculas). Qualquer outro arquivo na pasta, inclusive `.SQL`, é erro. Aplicadas em ordem, cada uma numa transação junto com o registro (versão e checksum SHA-256) em `schema_migrations`, sob `pg_advisory_xact_lock($1)`. Idempotente. Editar uma migration já aplicada, aplicar uma com número menor que a última ou perder o arquivo de uma aplicada é erro. Por rodarem em transação, não podem usar `CREATE INDEX CONCURRENTLY`: para tabela grande, faça o passo à mão e depois uma migration com `IF NOT EXISTS`. A `0001` ainda não foi publicada e pode ser editada até o primeiro deploy.

### Pareamento, recuperação, rotação e recadastro (ID-034)

- **Pareamento** (`src/pairing.ts`): `POST /v1/pairings` (até 3 ativos por condomínio, 5 min), `GET /v1/pairings/:id` (criador), `POST .../claim` (sem token; 10/h por IP em /48; claim e aparelho pendente na mesma transação sob `lockCondo`; 5 falhas travam o pareamento), `POST .../confirm` (`{code, deviceId, tokenHash}`; `UPDATE ... WHERE claimed_device = $deviceId` + conferência do `token_hash`; confere o limite de novo; 404 se não bater), `POST .../reject`, `GET .../result` (entrega única: `DELETE ... RETURNING`). Job de limpeza a cada 5 min (`sweepPairings`): pendentes vencidos viram `pairing-expired` (com `token-revoked`).
- **Recuperação** (`src/recovery.ts`): `PUT /v1/condo/recovery` (regra única: com `currentAuth` troca; sem, só se não há código e o ator é `recovery_reset_device`), `POST /v1/recovery/claim` (consome o código; fora do limite diário; 5/h por IP em /48, dividido com o revoke) e `POST /v1/recovery/revoke` (sem limite diário, `via_recovery`; não consome o código).
- **Rotação e recadastro** (`src/rotation.ts`): `POST /v1/rotation` (idempotente por `rotationId`; `X-Key-Id` == `key_id` para id novo; exige o código atual ou o código `rotation` da CLI; apaga records e pairings, zera contadores, revoga os outros com `key-rotated`), `GET /v1/rotation/:id` (só a vigente) e `POST /v1/condos/:id/reenroll` (código `reenroll`; só com zero aparelhos ativos ou pendentes; `keyId` novo apaga os records e troca o epoch; 5/h por IP em /48). Locks na ordem do push: condomínio, depois o aparelho (`assertActorActive`).
- **Diário:** além de `token-revoked`, `recovery-set`, `recovery-retired` e `key-id`. **Só a API escreve**, e ela roda como **instância única** (o `seq` e o `h` ficam na memória; réplicas quebrariam a cadeia). Na subida a API toma um `pg_try_advisory_lock` numa conexão dedicada (`src/writer-lock.ts`): uma segunda instância recusa subir, e se a conexão cair a API encerra. A CLI nunca abre o arquivo: `reset-recovery` vai pelo listener administrativo (`src/admin-server.ts`, `127.0.0.1:ADMIN_PORT`, segredo de 32 bytes em `ADMIN_SECRET_PATH`; outras rotas dão 404, segredo errado 401). Falha ao gravar a linha `commit` depois do COMMIT envenena o diário.
- **CLI** (`node src/cli.ts ...`): `enroll`, `reset-recovery <condoId> <deviceId>` (pela API; falha se ela não estiver rodando), `authorize-rotation <condoId>` (só para condomínio sem código de recuperação) e `reenroll <condoId>`. Os códigos são de uso único: `rotation` vale 24 h, `reenroll` 2 h. O resultado do pareamento (`delivered_at`, migração 0003) pode ser buscado de novo pelo mesmo aparelho por 1 h. Limites de 1 h: um mapa por finalidade, IPv4 em /24 e IPv6 em /48. Atrás de CGNAT, todo o bloco /24 divide o mesmo saldo.
- **Testes com Postgres real** (concorrência e papel restrito): `TEST_DATABASE_URL` (dono) e `TEST_APP_DATABASE_URL` (`portaria_app`); `tests/pairing-pg.test.ts`.
