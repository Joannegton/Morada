# Servidor de sincronização (esqueleto)

Guarda blobs cifrados de ponta a ponta e metadados mínimos. Desenho completo em `../docs/arquitetura-sync.md`.
Estado atual (ID-027): `GET /healthz` (e `HEAD`), adaptador de banco, migrations e esquema da seção 4.1. Sem rotas `/v1` ainda.

## Requisitos e execução

- Node 24 (>= 24.16): roda TypeScript direto por type stripping nativo, sem flag e sem build. Por isso o código usa `import './x.ts'` e só sintaxe "apagável" (`erasableSyntaxOnly`: sem `enum`, `namespace` ou parameter properties).
- `npm install`, depois `DATABASE_URL=postgres://... npm start`.

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL` | sim | Conexão da API, com o papel `portaria_app`: `postgres://portaria_app@host:5432/banco` |
| `DATABASE_PASSWORD_FILE` | não | Arquivo com a senha; é montada na URL (que então não pode ter senha) |
| `MIGRATION_DATABASE_URL` | não | Conexão das migrations, com o dono do schema (`portaria_owner`). **Sem ela, as migrations usam `DATABASE_URL`**, o que só funciona se esse papel puder criar tabelas (desenvolvimento) |
| `MIGRATION_DATABASE_PASSWORD_FILE` | não | Idem, para a conexão das migrations |
| `PORT` | não | padrão 8080 |
| `CORS_ORIGIN` | não | origem do PWA (`https://host`); lida e validada, aplicada no ID-032 |

Config inválida encerra o processo com mensagem clara (nunca ecoando URL nem senha). Migrations rodam no boot, com a conexão do dono (sem timeout de comando) e depois a API abre o pool com `statement_timeout` de 5 s e `query_timeout` de 6 s. SIGTERM/SIGINT encerram com graça. `unhandledRejection`/`uncaughtException` e erros do pool são logados só com nome e código, e `EADDRINUSE` tem mensagem própria.

Senhas de arquivo: 16 a 128 caracteres de `A-Z a-z 0-9 . _ ~ -`, sem espaço nem outros símbolos, e nunca o texto de exemplo ("troque..."). Uma senha fora disso é recusada na subida.

## Dependências

- Runtime: **só `pg`**, o driver oficial do Postgres. HTTP usa `node:http`; um framework traria dezenas de pacotes transitivos para poucas rotas.
- Dev: `typescript`, `@types/node`, `@types/pg`, `@electric-sql/pglite` (Postgres real em WASM, para testes sem Docker). Testes usam `node:test`, sem runner extra.

## HTTP

Limites: `headersTimeout` 10 s, `requestTimeout` 30 s, `keepAliveTimeout` 5 s, cabeçalhos até 8 KiB, 256 conexões, 100 requisições por conexão. Rota desconhecida: 404; método errado: 405 com `Allow`; corpo em rota que não o espera: 400. `readBody` (`src/app.ts`) aplica o teto de 2 MiB: 411 sem tamanho, 413 acima do teto (a conexão é derrubada). Toda resposta leva CSP `default-src 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. O resultado do `/healthz` fica em cache por 1 s. Erros internos viram `500 {"error":"internal"}` sem detalhe. Logs: método, rota-modelo, status e duração.

## Banco: dois papéis

`deploy/roles.sql` cria, sem superusuário, sem `CREATEROLE` e sem `CREATEDB`:

- `portaria_owner`: dono do banco e das tabelas; só as migrations o usam.
- `portaria_app`: o que a API usa. Só `SELECT/INSERT/UPDATE/DELETE` nas tabelas e `USAGE` nas sequences, inclusive nas tabelas de migrations futuras (default privileges), mais `idle_in_transaction_session_timeout = 15s`. Não consegue `CREATE TABLE`, `DROP`, `ALTER` nem `TRUNCATE`.

No compose, o script roda uma vez na criação do volume (`/docker-entrypoint-initdb.d`). Para refazer, `docker compose down -v` (apaga os dados).

## Testes

- `npm test`: roda no Windows sem Docker (PGlite). `npm run typecheck`: tsc estrito.
- Contra um Postgres de verdade, defina `TEST_DATABASE_URL` (o teste APAGA as tabelas do app, use um banco descartável) e, para o teste de privilégios, `TEST_APP_DATABASE_URL` (depois de rodar `deploy/roles.sql` com `psql`). O CI faz isso com um service container e também roda um `docker build` de verificação.

## Docker (deploy/)

```
cd deploy
sh gerar-segredos.sh     # cria secrets/ com 3 senhas aleatórias (chmod 700 na pasta, 600 nos arquivos)
cp env.example .env      # opcional: CORS_ORIGIN
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
docker compose down -v   # -v apaga o volume do banco
```

- `db` (postgres:17-alpine) usa `POSTGRES_PASSWORD_FILE` (Docker secrets) e não publica porta. `api` lê as senhas de `/run/secrets/*`.
- Senhas: `secrets/` fica fora do git. Mantenha `chmod 600` nos arquivos e `700` na pasta. Atenção: o container da api roda como uid 1000 (`node`); num servidor Linux, o dono dos arquivos precisa ser esse uid (ou o do usuário que os lê no container), senão a leitura falha com "não foi possível ler o arquivo". O script de roles roda como `postgres` dentro do container, que também precisa ler as senhas. Não é verificado no Windows.
- Rede `backend` (`internal: true`, só db + api, sem saída) e `edge` (única com a porta publicada, hoje em `127.0.0.1:8080`).
- Os dois serviços têm `no-new-privileges`, limite de memória e de processos; a api roda como usuário `node`, com sistema de arquivos somente leitura e `cap_drop: ALL`.
- **Ficam para o ID-041:** Caddy (HTTPS, única porta publicada), serviço de backup (`pg_dump`) e fixar as imagens por digest.

## Migrations

`migrations/NNNN_nome.sql` (minúsculas). Qualquer outro arquivo na pasta, inclusive `.SQL`, é erro. Aplicadas em ordem, cada uma numa transação junto com o registro (versão e checksum SHA-256) em `schema_migrations`, sob `pg_advisory_xact_lock($1)`. Idempotente. Editar uma migration já aplicada, aplicar uma com número menor que a última ou perder o arquivo de uma aplicada é erro. Por rodarem em transação, não podem usar `CREATE INDEX CONCURRENTLY`: para tabela grande, faça o passo à mão e depois uma migration com `IF NOT EXISTS`. A `0001` ainda não foi publicada e pode ser editada até o primeiro deploy.
