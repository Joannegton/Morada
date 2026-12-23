# Servidor

> **Migração em andamento (PR 2b, servidor central).** O sync E2E antigo (`/v1/*`, `ADMIN_PORT`, diário, pareamento, recuperação, rotação, CLI de códigos e `restore.sh`/`restore-journal`) foi removido do código e as tabelas caem na migration 0009. O servidor agora expõe `GET /healthz` e `/api/v1/auth/*` (login, logout, me, password, activity); variáveis novas: `APP_ORIGIN` (obrigatória), `ACCESS_LOG`, `TRUST_PROXY` obrigatório com origem https. O restante deste README descreve o sync antigo e é reescrito no PR 9; `deploy/restore.sh` e o backup do diário são reescritos no PR 3. Desenho em `../docs/arquitetura-servidor-central.md`.

Guarda blobs cifrados de ponta a ponta e metadados mínimos. Desenho completo em `../docs/arquitetura-sync.md`.
Estado do sync antigo (removido no PR 2b; as rotas `/v1/*` descritas abaixo não existem mais): `GET /healthz`, adaptador de banco, migrations, cadastro (`POST /v1/condos`), autenticação por token, rotas de aparelhos, limites diários, rate limit, CORS, diário de segurança, push/pull, pareamento, recuperação, rotação e recadastro. Deploy com Caddy, backup, `restore.sh` e o guia de operação: ID-041 (seção Operação).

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
| `APP_ORIGIN` | **sim** | origem do app, a mesma da API (sem CORS): `https://host[:porta]` (`http://localhost` só em desenvolvimento). O CSRF exige `Origin` igual a ela nas gravações, inclusive no login (S8) |
| `ACCESS_LOG` | não | `on` grava o IP completo dos logins no `access_log` (S11). Padrão `off`, até a confirmação jurídica do Marco Civil, art. 15. Atrás do proxy, a porta de origem fica para o PR 3 (`X-Client-Port` do Caddy) |
| `TRUST_PROXY` | **sim, com `APP_ORIGIN` https** | `caddy` (último item do `X-Forwarded-For`, que o Caddy sobrescreve) ou `cloudflare` (`CF-Connecting-IP`). Sem ele a API **não sobe** com origem https: todo cliente teria o IP do proxy e o bloqueio por (conta, prefixo de IP) não valeria nada (S4). Vazia só em desenvolvimento (`http://localhost`) |
| `TRUST_PROXY_FROM` | com `TRUST_PROXY` | CIDRs dos proxies confiáveis, separados por vírgula. Os cabeçalhos de proxy só valem se o socket estiver nesta lista; sem ela com `TRUST_PROXY`, a API não sobe |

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
- **A cadeia `h` não protege contra adversário.** É SHA-256 sem chave: detecta corrupção e edição no meio do arquivo, mas quem tem acesso de escrita ao volume pode refazer a cadeia inteira. A proteção contra isso é o volume separado com permissões 0700/0600 e a cópia externa opcional do diário (ver Operação).
- **Virada do dia dos limites é em UTC** (ou no fuso do banco): `current_date` do Postgres define "hoje" nos limites de 2 revogações e 5 adições, e o `Retry-After` conta até essa meia-noite.
- **Expurgo de 365 dias dos `security_events` ainda não existe.** A API não tem `DELETE` nem `UPDATE` nessa tabela nem acesso a `schema_migrations` (a migration `0001` revoga); o expurgo precisará rodar com o dono do schema.

## Banco: dois papéis

`deploy/roles.sql` (variáveis `owner_pw`, `app_pw` e `backup_pw`) cria, sem superusuário, sem `CREATEROLE` e sem `CREATEDB`:

- `portaria_owner`: dono do banco e das tabelas; só as migrations o usam.
- `portaria_backup`: o `pg_dump` do serviço `backup`. só `SELECT` nas tabelas e sequences do schema `public` (com `ALTER DEFAULT PRIVILEGES` para as futuras), sessão somente leitura e `CONNECTION LIMIT 2`; não escreve nada. Num servidor que já existia, rode `roles.sql` de novo (é idempotente) com `-v backup_pw=...` e crie `secrets/backup_password`.
- `portaria_maint` (servidor central, migration `0008`): `BYPASSRLS`, dono só das funções `auth_*` e do gatilho da auditoria; é o papel da CLI de suporte e do expurgo (serviço `support`). O segredo `secrets/maint_password` **não** é montado no contêiner `api`. Num servidor que já existia, rode `roles.sql` de novo com `-v maint_pw=...` e crie `secrets/maint_password` **antes** de subir a versão nova: sem isso a migration `0008` falha de propósito (papel ausente) e o `api-migrate` fica em crash-loop, com a API parada. O `maint` não tem `CREATE` no schema: a migration concede só durante o `ALTER FUNCTION ... OWNER` e revoga. Também ganha `BYPASSRLS` o `portaria_backup` (o `pg_dump` precisa ler tudo).
- `portaria_app`: o que a API usa. `SELECT/INSERT/UPDATE/DELETE` nas tabelas (exceto `security_events`, só `SELECT/INSERT`, e `schema_migrations`, sem acesso: a migration `0001` revoga, já que o `roles.sql` roda antes das tabelas existirem) e `USAGE` nas sequences, inclusive nas tabelas de migrations futuras (default privileges), mais `idle_in_transaction_session_timeout = 15s`. Não consegue `CREATE TABLE`, `DROP`, `ALTER` nem `TRUNCATE`.

No compose, o script roda uma vez na criação do volume (`/docker-entrypoint-initdb.d`). Para refazer, `docker compose down -v` (apaga os dados).

## Servidor central: esquema e RLS (migration 0008)

- Tabelas: `condos`, `units`, `users`, `sessions`, `packages`, `package_events`, `signatures`, `contacts`, `resident_invites`, `audit_log`, `access_log` (mais `login_failures` e `instance_settings`). A `condos` da sincronização antiga virou `sync_condos` (as rotas `/v1` seguem até o PR 2b).
- RLS `ENABLE` + `FORCE` em toda tabela com `condo_id`, pelo `app.condo_id` da transação. Sem ele, zero linhas. FKs compostas `(condo_id, id)`.
- Rotas só consultam por `withCondo` (`src/db-central.ts`); `tests/central-lint.test.ts` recusa `.query(` solto fora de `db*.ts`. A `portaria_app` não lê `sessions` nem `users.password_hash` (então `SELECT * FROM users` falha: liste as colunas), não faz UPDATE/DELETE em `audit_log` e `package_events` e não apaga `packages`/`signatures` (expurgo é do `portaria_maint`).
- `audit_log` encadeado por hash (`audit_verify`, que também confere o início da cadeia, e `audit_head`, com os 16 últimos caracteres do hash). Linha canônica: array JSON; `action` em `[a-z0-9-]` e `actor_support` com charset fechado. Apagar linhas do fim da cadeia só se percebe comparando a cabeça anotada.
- `access_log` existe e está desligado (`instance_settings.access_log = false`) até a decisão jurídica (S11). A API só grava por `auth_ok`/`auth_fail`; passar o IP só com `ACCESS_LOG=on` será feito no PR 2b (hoje não existe a variável).
- Limites de sessão: `sessions.expires_at` no máximo 12 h depois da criação (o morador, de 90 dias, exigirá migration no PR 10); `auth_touch` só renova sessão válida. Erros de senha ficam por (usuário digitado, prefixo de IP), sem FK, e o expurgo é `maint_purge_login_failures()` (job `expurgar` da CLI, veja "Suporte (CLI)").
- **O que a RLS cobre:** bug de escopo da API (consulta sem filtro, id de outro condomínio). Uma API comprometida escolhe o `app.condo_id` e chama `auth_ok`: contra isso valem a operação e os limites (S4, S5), não a RLS.
- Testes: `tests/central-rls.test.ts` (PGlite, papéis criados na hora) e, no `pg.test.ts`, os mesmos cenários com os papéis reais (`TEST_APP_DATABASE_URL`; `TEST_MAINT_DATABASE_URL` opcional liga a cadeia da instalação).

## Suporte (CLI)

O suporte cria o condomínio e o síndico, redefine senhas e lê a auditoria pela CLI, sem painel web. Roda no serviço `support` do compose (profile `support`: não sobe com `up`, sem a rede `proxy`, sem log do Docker), com o segredo do `portaria_maint` (`secrets/maint_password`), que a `api` não tem. Usa a **mesma imagem** da `api` (`portaria-server:local`, sem build próprio): rode `docker compose build api` (ou `up -d --build`) antes e depois de cada atualização, senão a CLI roda código antigo. Exporte `SUPPORT_OPERATOR=$(id -un)` para o usuário do host ir na auditoria:

```sh
cd deploy
export SUPPORT_OPERATOR=$(id -un)
docker compose run --rm support condo criar --nome "Residencial Aurora" --por "Fulano"
docker compose run --rm support condo listar --por "Fulano"
docker compose run --rm support sindico criar --condo <id> --usuario maria.silva --nome "Maria Silva" --por "Fulano"
docker compose run --rm support sindico trocar --condo <id> --usuario joao.lima [--nome "João Lima"] --por "Fulano"
docker compose run --rm support senha redefinir --usuario maria.silva --por "Fulano"
docker compose run --rm support usuario desbloquear --usuario maria.silva --por "Fulano"
docker compose run --rm support auditoria --condo <id|instalacao> [--desde 120|2026-12-01] --por "Fulano"
docker compose run --rm support expurgar --por expurgo-diario
```

- **`--por` é obrigatório em todo comando, inclusive de leitura** (letras, números, espaço e `. _ @ -`, até 60) e é **declarado, não verificado**: quem sabe qual operador rodou é o `meta.ssh` (usuário do host, de `SUPPORT_OPERATOR`), que também é declarado pelo ambiente de quem roda; a identidade real é a do SSH. Cada execução grava uma linha em `audit_log` (`actor_kind = 'suporte'`) na cadeia do condomínio afetado ou, sem condomínio (`condo listar`, `expurgar`), na cadeia da instalação. **Recusa por formato** (opção errada, `--por` ou usuário inválido, falta de argumento) não grava nada. **Recusa depois de consultar o banco** (usuário ou condomínio inexistente, síndico já existe etc.) grava uma linha `recusado` na cadeia da instalação, em transação própria, só com `{comando}` (nunca o usuário digitado). O síndico vê as linhas do condomínio em Ajustes, Auditoria (PR 6).
- **Senha provisória (S7):** `sindico criar`, `sindico trocar` e `senha redefinir` sorteiam uma senha (17 caracteres, alfabeto legível), mostram **uma vez** no terminal de quem rodou e gravam só o hash scrypt (mesmos parâmetros da API), com `must_change_password` e validade de 72 h; as sessões da pessoa caem. Entregue em mãos ou por canal privado; ela nunca vai para log, auditoria nem mensagem de erro (por isso o serviço `support` usa `logging: none`: nada fica no `docker logs`). Depois de 72 h sem uso, `senha redefinir` de novo.
- **Um síndico ativo por condomínio:** `sindico criar` falha se já existe. A troca é `sindico trocar`: desativa o atual (e derruba as sessões dele) e cria o novo ou promove um porteiro/subsíndico do mesmo condomínio (`--nome` só é obrigatório para usuário novo).
- **`auditoria`** mostra as linhas, a cabeça da cadeia (linha e 16 caracteres do hash, para o síndico anotar) e verifica a cadeia (saída ≠ 0 se estiver inconsistente). `--desde` aceita número de linha ou data.
- **`expurgar`** (rode todo dia, por exemplo no cron do host, sem TTY e com a saída num arquivo do host, já que o serviço não tem log do Docker: `cd /caminho/deploy && docker compose run --rm -T support expurgar --por expurgo-diario >> /var/log/portaria-expurgo.log 2>&1`): erros de login com mais de 1 dia, sessões vencidas, encomendas baixadas (entregue, devolvida, cancelada) além de `retention_days`, com eventos e assinatura (pendentes nunca), `access_log` com mais de 6 meses (S11) e linhas de `audit_log` com mais de 365 dias. O corte da auditoria é sempre antes da primeira linha recente. Antes de apagar auditoria o job grava uma linha âncora (`expurgo-auditoria`, com `a_partir_de` e o `hash_ate` do trecho apagado) na própria cadeia; a função `audit_verify_anchored` (migration 0010), usada pela API e pela CLI, verifica a partir da última âncora e exige `a_partir_de` válido e `prev_hash` da linha inicial igual a `hash_ate`. Cadeia já inconsistente não é apagada (o comando sai com 1 e a linha `expurgo` lista os ids em `cadeias_puladas`). A execução também fica na cadeia da instalação (`expurgo`, com as contagens).
- Erros: mensagem curta em pt-BR, status ≠ 0, sem stack; falha inesperada só mostra o código do Postgres.

**Aviso honesto (S6):** a auditoria protege contra erro e dá transparência; **não** protege contra um operador mal-intencionado com acesso ao servidor. Quem tem a chave do `portaria_maint` (ou o SSH da VPS) pode editar o banco por fora da CLI; a cadeia de hash e a cabeça anotada pelo síndico permitem perceber, depois, que linhas mudaram, mas não impedem. O acesso à VPS (SSH com chave FIDO2, sem root, disco cifrado) é o controle real; veja o PR 9 e `docs/arquitetura-servidor-central.md`.

## Testes

- `npm test`: roda no Windows sem Docker (PGlite). `tests/restore.test.ts` simula dump e restauração (PGlite com `dumpDataDir`) e `tests/deploy.test.ts` confere compose, Caddyfile, permissões e rotação do `backup.sh` (usa `sh`; o `shellcheck` roda se estiver instalado). `npm run typecheck`: tsc estrito.
- Contra um Postgres de verdade, defina `TEST_DATABASE_URL` (o `pg.test.ts` APAGA as tabelas do app, use um banco descartável; os testes de concorrência da API usam um schema próprio, criado e removido por eles) e, para o teste de privilégios, `TEST_APP_DATABASE_URL` (depois de rodar `deploy/roles.sql` com `psql`, passando `owner_pw`, `app_pw` e `backup_pw`). O CI faz isso com um service container e também roda um `docker build` de verificação, a partir da raiz do repositório: `docker build -f server/Dockerfile .` (o contexto precisa incluir `shared/`; no compose, `context: ../..` e `dockerfile: server/Dockerfile`).

## Docker (deploy/)

Serviços do `docker-compose.yml`: `db` (Postgres), `api-migrate` (migrations, execução única), `api`, `caddy` (TLS, única porta publicada), `backup` (dump diário) e, opcional, `journal-offsite` (profile `offsite`). Todas as imagens estão fixadas por digest.

- `api-migrate` (execução única, só ele tem a senha do dono) aplica as migrations; a `api` espera `service_completed_successfully` e só recebe a senha do `portaria_app`. Todos os serviços usam `json-file` com `max-size 10m` e `max-file 3`, `no-new-privileges`, limite de memória e de processos.
- `db` (postgres:17-alpine) usa `POSTGRES_PASSWORD_FILE` (Docker secrets), não publica porta e roda com `log_statement=none`, `log_connections=off`, `log_disconnections=off`, `log_hostname=off`, `log_min_duration_statement=-1`, `log_min_error_statement=panic` e `archive_mode=off`: sem IP, sem SQL e sem tempos nos logs.
- `api`: usuário `node`, sistema de arquivos somente leitura, `cap_drop: ALL`, `/tmp` em tmpfs. **Não publica porta.** Está só nas redes `backend` e `proxy`, ambas `internal: true` (sem saída para a internet).
- `caddy`: imagem própria (`deploy/caddy/Dockerfile`, base fixada por digest) rodando como uid 1001 (próprio, diferente do dono de `secrets/`, `backups/` e do diário), sem capabilities (`cap_drop: ALL`; as portas 80/443 vêm do sysctl `net.ipv4.ip_unprivileged_port_start=0`), `admin off`. Portas 80 e 443, TLS automático, corpo de no máximo 4 MiB, HSTS, `read_body 30s`/`idle 2m`, só `/healthz` e `/v1/*` chegam à API (o resto é 404), remove `CF-Connecting-IP` vindo de fora, log sem IP, URL nem cabeçalhos.
- `journal_state` (migration 0006) tem um trigger que recusa `seq` menor que o atual, então nem a API consegue fazê-lo regredir.
- `db`: `cap_drop: ALL` com só `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` e `SETUID` (o que o entrypoint do Postgres precisa).
- Redes: `backend` (db, api, backup) e `proxy` (api, caddy; sub-rede fixa `172.29.41.0/24`, a mesma de `TRUST_PROXY_FROM`) são internas. `edge` é a única com saída para a internet (caddy e o `journal-offsite`).
- Senhas em `secrets/` (fora do git). `gerar-segredos.sh` deixa a pasta `750` e as senhas `640`, dono `1000:70` (uid 1000 = `node` da API e usuário do backup; gid 70 = grupo `postgres` do container do banco, que lê as senhas no initdb); a chave SSH e o `known_hosts` ficam `600`, dono 1000, e `backups/` `700`, dono 1000. Os `chown` só valem com root/sudo: rode o script assim num servidor Linux (ou ajuste depois à mão). O script confere que cada senha gerada tem 32 caracteres e o initdb aborta se alguma senha vier vazia. Não é verificado no Windows.

## Operação

Guia do zero até o `/healthz` verde, mais backup e restauração. Tudo a partir de `server/deploy/`, num servidor Linux com **Docker Engine 25 ou mais novo** (o healthcheck do backup usa `start_interval`) e Compose v2.

### 1. Subir

```sh
cd server/deploy
sh gerar-segredos.sh        # secrets/ (4 senhas + 2 arquivos vazios opcionais) e backups/ (0700)
cp env.example .env         # edite SITE_ADDRESS (o domínio) e CORS_ORIGIN (a origem do PWA)
docker compose up -d --build
docker compose ps           # api, db, backup e caddy "healthy"
curl https://SEU_DOMINIO/healthz      # {"ok":true}
```

Rode `sudo sh gerar-segredos.sh` (ou ajuste depois): sem root os `chown` de `secrets/` (1000:70) e `backups/` (1000) não valem e o container não lê as senhas.

Em `localhost` (teste na própria máquina) o Caddy usa um certificado local, que o navegador não confia: use `curl -k`.

### 2. Expor na internet

- **Recomendado:** domínio próprio (ou DuckDNS) apontando para o IP do servidor, portas **80 e 443** abertas no roteador para o servidor, e `SITE_ADDRESS=seu.dominio` no `.env`. O Caddy obtém e renova o certificado (Let's Encrypt); a 80 precisa estar aberta para a emissão. Nenhum terceiro fica no caminho dos dados.
- **Atrás de CGNAT (sem como abrir portas):** Cloudflare Tunnel, com `TRUST_PROXY=cloudflare`. **Atenção: neste modo a Cloudflare termina o TLS e vê tudo em claro, inclusive senhas, cookies de sessão e os dados do condomínio (nomes, apartamentos, assinaturas).** Passa a ser um operador terceiro (suboperador, LGPD) e **precisa constar no termo e no aviso**; se isso não for aceitável, use o domínio próprio com portas abertas. Não vem pronto no compose, e o modo exige: (1) o `cloudflared` numa **sub-rede própria** (rede dedicada ao túnel, apontando para `http://api:8080`), e `TRUST_PROXY_FROM` só com essa sub-rede, nunca a do Caddy; (2) o **Caddy sem `ports`** (nada de 80/443 publicados: quem alcançar o Caddy por fora não pode forjar o cabeçalho; o Caddy também remove `CF-Connecting-IP`); (3) `TRUST_PROXY=cloudflare` no `.env`.
- **Conferir o que está exposto:** `docker compose ps` deve mostrar portas publicadas só no `caddy` (80, 443). A 8080 da API **não** é publicada. Do lado de fora: `curl -I https://SEU_DOMINIO/healthz` responde 200 e `https://SEU_DOMINIO/qualquer` responde 404.
- **IPv6:** o Docker publica a 80/443 em IPv6 por um proxy em espaço de usuário, e nesse caminho a API pode ver só o IP do gateway do Docker (todos os clientes dividiriam o mesmo saldo de limites). Faça uma destas: `"userland-proxy": false` em `/etc/docker/daemon.json` (e reinicie o Docker), ou habilite IPv6 na rede `edge` (`enable_ipv6: true` com `ipam`), ou aceite só IPv4 (sem registro AAAA no DNS). Confira com `curl -4` e `curl -6` no `/healthz`.


**Limites de 1 h por IP.** Os limites de 1 h (cadastro, claim de pareamento, recuperação, recadastro) agregam IPv4 em **/24** e IPv6 em **/48**. Atrás de CGNAT ou de uma rede móvel, todo o bloco /24 divide o mesmo saldo: se vários aparelhos legítimos estiverem no mesmo bloco, uma rajada de tentativas de um deles bloqueia os outros por até 1 h (`429` com `Retry-After`). O IP vem do último item do `X-Forwarded-For` posto pelo Caddy, e só vale se o socket for da sub-rede `proxy`.

**Escritor único do diário.** A API é **instância única** (o `seq` e o `h` da cadeia vivem na memória). Tirar a porta 8080 do host não é o que garante isso: a garantia é o **advisory lock** do Postgres (`src/writer-lock.ts`, `pg_try_advisory_lock` numa conexão dedicada, presa enquanto o processo vive). Uma segunda instância recusa subir ("advisory lock ocupado") e, se a conexão do lock cair, a API encerra. Por isso **não escale** a `api` e nunca rode `node src/index.ts` à mão contra o mesmo banco. O `restore-journal` toma o mesmo lock, então também não roda com a API no ar.

### 3. Backup

O serviço `backup` (papel `portaria_backup`, só leitura; sem internet):

- **Dump diário** (`pg_dump -Fc`) às `BACKUP_HOUR` (UTC, padrão 3 h), e um na subida se não houver nenhum nas últimas 24 h. Cada dump leva um `.sha256` ao lado, e o `restore.sh` o confere (compara o SHA-256 do dump com o do arquivo). Isso detecta **corrupção**, não **adulteração**: quem altera o dump altera o `.sha256` junto. A proteção contra adulteração é a permissão `0600`/`0700` e uma cópia dos dumps fora do host. Rotação: **7 diários e 4 semanais** (domingo), 30 dias no total.
- **Cópia do diário** ao lado de cada dump (`journal-daily/` e `journal-weekly/`, mesma rotação). O diário é montado só leitura.
- **Permissões:** `umask 077`: diretórios `0700` e arquivos `0600`, do uid 1000. O dump é cifrado de ponta a ponta nos registros, mas guarda metadados, hashes de token e o código de recuperação embrulhado: trate como sensível.
- Saúde: o healthcheck do serviço falha se faltar um dump com menos de 26 h. Para forçar um dump: `docker compose exec backup backup.sh dump`.

```
backups/
  daily/   portaria-AAAAMMDD-HHMMSS.dump     (7)
  weekly/  portaria-....dump                 (4)
  journal-daily/  security-....log           (7)
  journal-weekly/ security-....log           (4)
```

**Cópia horária do diário para fora do host (opcional).** Roda no serviço `journal-offsite` (profile `offsite`), que não tem acesso ao banco nem à senha dele:

1. `ssh-keygen -t ed25519 -N '' -f secrets/backup_ssh_key` e `chmod 600 secrets/backup_ssh_key` (dono uid 1000).
2. No destino, em `authorized_keys`, restrinja a chave a escrita: `restrict,command="rrsync -wo /caminho/do/diario" ssh-ed25519 AAAA...`.
3. `ssh-keyscan -t ed25519 destino > secrets/backup_known_hosts` (confira a impressão digital; o host é verificado de forma estrita).
4. No `.env`: `JOURNAL_RSYNC_TARGET=usuario@destino:/caminho/do/diario/`.
5. `docker compose --profile offsite up -d --build`.

Esta cópia, como a de `journal-daily/`, é um **"diário de backup"**: serve para auditoria e para comparar `seq` e data; na restauração, o guia manda usar o **modo sem diário** com ela (ver 4).

O destino recebe `security-AAAAMMDD-HH.log` (um arquivo por hora: cópias de horas diferentes não se sobrescrevem). Atenção: a chave só de escrita (`rrsync -wo`) **ainda pode sobrescrever ou apagar** arquivos que já estão lá, então uma cópia comprometida do servidor poderia estragar as antigas. Proteja o destino com **imutabilidade** (`chattr +i` depois de fechada a hora) ou **snapshots** (ZFS/btrfs/LVM). A rotação é do destino: por exemplo, um cron lá com `find /caminho -name 'security-*.log' -mtime +30 -delete`.

**Teste de restauração (mensal).** Num servidor de teste (outro diretório/projeto: `COMPOSE_PROJECT_NAME=teste`, outro `SITE_ADDRESS`), suba a stack e rode `restore.sh` com um dump recente (4). Confirme `/healthz` verde.

### 4. Restaurar

`restore.sh` restaura um dump e reaplica o diário de segurança. A lógica está em `src/restore.ts` (`node src/cli.ts restore-journal`), testada com PGlite; o `.sh` só orquestra.

**Escolha o modo:**

| Situação | Modo |
|---|---|
| O volume `journal` é o do servidor, intacto (ex.: banco corrompido, dump mais antigo é a melhor cópia do banco) | `--diario-vivo` |
| Servidor ou disco perdido, diário vindo de backup ou da cópia externa, diário inexistente ou adulterado | `--sem-diario` |

Um diário restaurado de backup é mais antigo que o servidor que caiu: não tem os eventos posteriores. Reaplicá-lo ressuscitaria tokens e códigos. No modo sem diário nada disso importa, porque tudo é revogado.

```sh
sh restore.sh backups/daily/portaria-20271002-030000.dump --diario-vivo     # ou --sem-diario
```

O que o script faz, em ordem (para no primeiro erro):

1. **Confere a cadeia do diário** (só leitura, antes de qualquer pergunta) e mostra o último `seq` válido, a data da gravação do arquivo e o `token-revoked` mais recente. Com a cadeia **quebrada**, **para** (código de saída 3) e mostra o último `seq` válido, sem alterar nada; só segue em modo sem diário se você digitar `sem-diario`. **Sem arquivo de diário em `--diario-vivo`: para aqui, antes de parar a API (código 4)**; use `--sem-diario` se ele realmente não existe mais. Antes disso confere o SHA-256 do dump (`.sha256` ao lado; sem ele o script para, a menos que você passe `--sem-checksum`).
2. Pede a confirmação `restaurar`, **para a API** (`--sim` pula as perguntas, para scripts) e **confere a cadeia de novo** (a API ainda podia estar escrevendo na primeira vez).
3. **Grava a marca `restore-pending`** no volume do diário. Com ela, **a API se recusa a subir** (mensagem "NÃO suba a API"); só um `restore-journal` bem-sucedido a remove. Se qualquer passo a partir daqui falhar, o script avisa **"NÃO suba a API; rode restore-journal de novo"** e a API continua bloqueada, em vez de subir com tokens revogados ressuscitados.
4. Guarda o banco atual em `backups/pre-restauracao-*.dump` (com `.sha256`; **removido sozinho depois de 7 dias**; `--sem-copia-previa` pula). `BACKUP_DIR` vem do ambiente ou do `.env` (lido sem executá-lo).
5. `pg_restore --clean --single-transaction` **conectado como `portaria_owner`** (não como superusuário): se falhar, o banco continua como estava.
6. Aplica as migrations (o dump pode ser de um esquema mais antigo).
7. **`restore-journal`**, com a API parada, o lock de escritor tomado e sem os timeouts de 5/6 s da API:
   - **Diário mais antigo que o dump:** o banco guarda o `seq` do diário (tabela `journal_state`, gravada na mesma transação do `intent`). Em `--diario-vivo`, se o `seq` do dump for maior que o do diário (código 5, nada é alterado), o diário não cobre o dump: use `--sem-diario`. Dumps anteriores à migration 0006 não têm esse `seq` e escapam desta conferência.
   - **Cada `token-revoked` do diário** vale já com o `intent`: o aparelho é revogado com o motivo do diário (revogar a mais é seguro).
   - **`recovery-set`, `recovery-retired` e `key-id` só valem com `commit`.** O código de recuperação final é o último `recovery-set` não aposentado depois; se não sobrar nenhum, fica sem código. Do último `key-id` saem `key_id` e `last_rotation_id`; se o `key_id` do dump for outro, os `records` do condomínio são apagados e os aparelhos reenviam.
   - Um condomínio com **`intent` de `recovery-*` ou `key-id` sem `commit`** (queda entre o COMMIT e a linha `commit`, inclusive no meio de uma rotação) tem estado incerto e cai sozinho no **modo sem diário**, só ele.
   - `UPDATE cli_codes SET used = true`: códigos da CLI de antes do dump são recusados; gere novos se precisar.
   - Apaga **todos** os `pairings` do condomínio e expira os aparelhos pendentes que ficaram sem pareamento.
   - Troca o `epoch` de cada condomínio e grava o evento `restore-applied`.
   - **Modo sem diário** (um condomínio ou todos): revoga **todos** os aparelhos (ativos e pendentes) com `reason=restore`, registrando `token-revoked` no diário (com `intent` e `commit`), apaga o código de recuperação, o `last_rotation_id` e os pareamentos. O diário só cresce: o `seq` nunca volta. Cadeia quebrada: o arquivo é copiado para `security.log.corrompido-seqN` (0600) e cortado no último `seq` válido. Guarde a quarentena só até a investigação acabar (sugestão: no máximo 30 dias, como os dumps) e apague-a: ela é o diário adulterado inteiro, com hashes de token.
8. Sobe a API e o Caddy (`up -d --wait api caddy`) e espera o `/healthz`: `OK: /healthz verde.`

**Depois.**

- **Condomínio em modo diário:** os aparelhos ativos continuam; o `epoch` novo os faz sincronizar de novo. Uma rotação cujo `commit` está no diário termina normalmente (`GET /v1/rotation/:id` = 200).
- **Condomínio em modo sem diário:** o aparelho recebe `403 revoked` com `reason=restore` e mostra "Servidor restaurado. Peça o código de recadastro ao administrador." Para cada condomínio listado pelo script: `docker compose exec api node src/cli.ts reenroll <condoId>` e entregue o código (vale 2 h). O primeiro aparelho recadastra, cria um código de recuperação novo e os demais pareiam a partir dele. Uma rotação pendente (M′) é descartada pelo aparelho depois de `GET /v1/rotation/:id` = 404; ele recadastra com o M ativo.
- **Diário de backup:** os clientes que viram um `jseq` maior que o do servidor restaurado **suspendem** e mostram "Servidor restaurado com diário antigo. Avise o administrador." (um `403` com `reason=restore` tem precedência). Eles se recuperam com o recadastro.
- Se o dump for de antes de uma troca de chave, o cliente mostra "Servidor restaurado de antes da troca de chave. Avise o administrador." e nada é apagado no aparelho.

**Servidor novo (disco perdido):** `gerar-segredos.sh`, `.env`, `docker compose up -d --build` (cria banco, papéis e schema) e depois `restore.sh <dump> --sem-diario`. As senhas em `secrets/` podem ser novas.

### 5. Verificar permissões

```sh
ls -ld secrets backups backups/*            # drwx------ (0700)
ls -l secrets backups/daily backups/journal-daily   # -rw------- (0600)
docker compose exec api ls -ld /journal; docker compose exec api ls -l /journal   # 0700 e security.log 0600
docker compose ps --format '{{.Service}} {{.Ports}}'   # só o caddy com portas publicadas
docker compose logs db | grep -ci 'host='       # 0: sem IP nos logs
docker compose exec backup ls -l /backups/daily  # cada .dump com .sha256, -rw-------
```

### 6. Atualização das imagens

As imagens estão fixadas por digest (`postgres:17-alpine`, `node:24-alpine`, `caddy:2-alpine`, em `docker-compose.yml`, `Dockerfile`, `backup/Dockerfile` e `caddy/Dockerfile`). Checklist **mensal**:

1. `docker buildx imagetools inspect postgres:17-alpine` (idem `node:24-alpine`, `caddy:2-alpine`) e copie o `Digest:`.
2. Troque o digest em `docker-compose.yml`, `server/Dockerfile` (node), `backup/Dockerfile` (postgres) e `caddy/Dockerfile` (caddy).
3. `docker compose up -d --build` (isso reconstrói a imagem `portaria-server:local`, que a CLI `support` reaproveita), confira o `/healthz` e `docker compose ps`. Teste a CLI: `docker compose run --rm support condo listar --por "Fulano"`.
4. Caddy (uid 1001): num servidor que já tinha os volumes criados com outro dono, ajuste uma vez: `docker run --rm -v PROJETO_caddy_data:/data -v PROJETO_caddy_config:/config alpine chown -R 1001:1001 /data /config` (troque `PROJETO` pelo nome do projeto do compose; `docker volume ls` mostra).
5. Uma atualização maior do Postgres (17 para 18) exige dump e restauração, não só trocar o digest.

## Migrations

`migrations/NNNN_nome.sql` (minúsculas). Qualquer outro arquivo na pasta, inclusive `.SQL`, é erro. Aplicadas em ordem, cada uma numa transação junto com o registro (versão e checksum SHA-256) em `schema_migrations`, sob `pg_advisory_xact_lock($1)`. Idempotente. Editar uma migration já aplicada, aplicar uma com número menor que a última ou perder o arquivo de uma aplicada é erro. Por rodarem em transação, não podem usar `CREATE INDEX CONCURRENTLY`: para tabela grande, faça o passo à mão e depois uma migration com `IF NOT EXISTS`. A `0001` ainda não foi publicada e pode ser editada até o primeiro deploy.

### Pareamento, recuperação, rotação e recadastro (ID-034)

- **Pareamento** (`src/pairing.ts`): `POST /v1/pairings` (até 3 ativos por condomínio, 5 min), `GET /v1/pairings/:id` (criador), `POST .../claim` (sem token; 10/h por IP em /48; claim e aparelho pendente na mesma transação sob `lockCondo`; 5 falhas travam o pareamento), `POST .../confirm` (`{code, deviceId, tokenHash}`; `UPDATE ... WHERE claimed_device = $deviceId` + conferência do `token_hash`; confere o limite de novo; 404 se não bater), `POST .../reject`, `GET .../result` (entrega única: `DELETE ... RETURNING`). Job de limpeza a cada 5 min (`sweepPairings`): pendentes vencidos viram `pairing-expired` (com `token-revoked`).
- **Recuperação** (`src/recovery.ts`): `PUT /v1/condo/recovery` (regra única: com `currentAuth` troca; sem, só se não há código e o ator é `recovery_reset_device`), `POST /v1/recovery/claim` (consome o código; fora do limite diário; 5/h por IP em /48, dividido com o revoke) e `POST /v1/recovery/revoke` (sem limite diário, `via_recovery`; não consome o código).
- **Rotação e recadastro** (`src/rotation.ts`): `POST /v1/rotation` (idempotente por `rotationId`; `X-Key-Id` == `key_id` para id novo; exige o código atual ou o código `rotation` da CLI; apaga records e pairings, zera contadores, revoga os outros com `key-rotated`), `GET /v1/rotation/:id` (só a vigente) e `POST /v1/condos/:id/reenroll` (código `reenroll`; só com zero aparelhos ativos ou pendentes; `keyId` novo apaga os records e troca o epoch; 5/h por IP em /48). Locks na ordem do push: condomínio, depois o aparelho (`assertActorActive`).
- **Diário:** além de `token-revoked`, `recovery-set`, `recovery-retired` e `key-id`. **Só a API escreve**, e ela roda como **instância única** (o `seq` e o `h` ficam na memória; réplicas quebrariam a cadeia). Na subida a API toma um `pg_try_advisory_lock` numa conexão dedicada (`src/writer-lock.ts`): uma segunda instância recusa subir, e se a conexão cair a API encerra. A CLI nunca abre o arquivo: `reset-recovery` vai pelo listener administrativo (`src/admin-server.ts`, `127.0.0.1:ADMIN_PORT`, segredo de 32 bytes em `ADMIN_SECRET_PATH`; outras rotas dão 404, segredo errado 401). Falha ao gravar a linha `commit` depois do COMMIT envenena o diário.
- **CLI** (`node src/cli.ts ...`): `enroll`, `reset-recovery <condoId> <deviceId>` (pela API; falha se ela não estiver rodando), `authorize-rotation <condoId>` (só para condomínio sem código de recuperação), `reenroll <condoId>` e `restore-journal [--check] [--sem-diario]` (restauração, com a API parada; usado pelo `deploy/restore.sh`). Os códigos são de uso único: `rotation` vale 24 h, `reenroll` 2 h. O resultado do pareamento (`delivered_at`, migração 0003) pode ser buscado de novo pelo mesmo aparelho por 1 h. Limites de 1 h: um mapa por finalidade, IPv4 em /24 e IPv6 em /48. Atrás de CGNAT, todo o bloco /24 divide o mesmo saldo.
- **Testes com Postgres real** (concorrência e papel restrito): `TEST_DATABASE_URL` (dono) e `TEST_APP_DATABASE_URL` (`portaria_app`); `tests/pairing-pg.test.ts`.
