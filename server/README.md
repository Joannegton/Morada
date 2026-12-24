# Servidor

> **Migração em andamento (PR 2b, servidor central).** O sync E2E antigo (`/v1/*`, `ADMIN_PORT`, diário, pareamento, recuperação, rotação, CLI de códigos e `restore.sh`/`restore-journal`) foi removido do código e as tabelas caem na migration 0009. O servidor agora expõe `GET /healthz` e `/api/v1/auth/*` (login, logout, me, password, activity); variáveis novas: `APP_ORIGIN` (obrigatória), `ACCESS_LOG`, `TRUST_PROXY` obrigatório com origem https. O restante deste README descreve o sync antigo e é reescrito no PR 9; o backup e o `deploy/restore.sh` foram reescritos no PR 3 (dump cifrado com age; guia em `../docs/deploy-vps.md`). Desenho em `../docs/arquitetura-servidor-central.md`.

API do servidor central: login, sessão e permissões aplicados no servidor, dados em Postgres com RLS por condomínio. Desenho em `../docs/arquitetura-servidor-central.md`; guia de deploy em `../docs/deploy-vps.md`. O sync E2E antigo (`/v1/*`, diário, pareamento, recuperação, rotação, `ADMIN_PORT`, `admin-server`, `cli.ts enroll`, `restore-journal`) foi removido e não existe mais; o `docs/arquitetura-sync.md` é histórico.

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
| `ACCESS_LOG` | não | `on` grava o IP completo dos logins no `access_log` (S11). Padrão `off`, até a confirmação jurídica do Marco Civil, art. 15. Atrás do Caddy, grava `ip:porta` (o Caddy repassa `X-Client-Port`, lido só com `TRUST_PROXY=caddy` e socket em `TRUST_PROXY_FROM`) |
| `TRUST_PROXY` | **sim, com `APP_ORIGIN` https** | `caddy` (último item do `X-Forwarded-For`, que o Caddy sobrescreve) ou `cloudflare` (`CF-Connecting-IP`). Sem ele a API **não sobe** com origem https: todo cliente teria o IP do proxy e o bloqueio por (conta, prefixo de IP) não valeria nada (S4). Vazia só em desenvolvimento (`http://localhost`) |
| `TRUST_PROXY_FROM` | com `TRUST_PROXY` | CIDRs dos proxies confiáveis, separados por vírgula. Os cabeçalhos de proxy só valem se o socket estiver nesta lista; sem ela com `TRUST_PROXY`, a API não sobe |

Config inválida encerra o processo com mensagem clara (nunca ecoando URL nem senha). Migrations rodam no boot, com a conexão do dono (sem timeout de comando) e depois a API abre o pool com `statement_timeout` de 5 s e `query_timeout` de 6 s. SIGTERM/SIGINT encerram com graça. `unhandledRejection`/`uncaughtException` e erros do pool são logados só com nome e código, e `EADDRINUSE` tem mensagem própria.

Senhas de arquivo: 16 a 128 caracteres de `A-Z a-z 0-9 . _ ~ -`, sem espaço nem outros símbolos, e nunca o texto de exemplo ("troque..."). Uma senha fora disso é recusada na subida.

## Dependências

- Runtime: **só `pg`**, o driver oficial do Postgres. HTTP usa `node:http`; um framework traria dezenas de pacotes transitivos para poucas rotas.
- Dev: `typescript`, `@types/node`, `@types/pg`, `@electric-sql/pglite` (Postgres real em WASM, para testes sem Docker). Testes usam `node:test`, sem runner extra.

## HTTP

Limites: `headersTimeout` 10 s, `requestTimeout` 30 s, `keepAliveTimeout` 5 s, cabeçalhos até 8 KiB, 256 conexões, 100 requisições por conexão. Rota desconhecida: 404; método errado: 405 com `Allow`; corpo em rota que não o espera: 400. `readBody` (`src/app.ts`) aplica o teto de 2 MiB: 411 sem tamanho, 413 acima do teto (a conexão é derrubada). Toda resposta leva CSP `default-src 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. O resultado do `/healthz` fica em cache por 1 s. Erros internos viram `500 {"error":"internal"}` sem detalhe. Logs: método, rota-modelo, status e duração.

## API

Rotas em `/api/v1/*` (hoje `auth/login`, `auth/logout`, `auth/password`, `auth/activity` e `GET auth/me`) e `GET /healthz` (`{"ok":true}`). Toda rota declara sua `action` (matriz rotas x papéis em `tests/`). Gravações exigem `Origin` própria e `Content-Type: application/json`; sessão por cookie `__Host-sid`. Rate limit por IP em memória; o IP do cliente vem do `X-Forwarded-For` que o Caddy sobrescreve, só de um socket em `TRUST_PROXY_FROM`. As rotas de encomendas chegam no PR 4.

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

O suporte cria o condomínio e o síndico, redefine senhas e lê a auditoria pela CLI, sem painel web. Roda no serviço `support` do compose (profile `support`: não sobe com `up`, sem a rede `proxy`, sem log do Docker), com o segredo do `portaria_maint` (`secrets/maint_password`), que a `api` não tem. Usa o estágio `support` do mesmo Dockerfile da API (`portaria-support:local`: o código da `api` mais o binário `age`, que a `api` não tem): rode `docker compose --profile support build support` a cada atualização, senão a CLI roda código antigo. A lista completa de comandos (trocar síndico, sessões, suspender, exportar, pedidos de titulares, fim de contrato, auditoria) e o roteiro de cada um estão em `../docs/suporte-cli.md`. Exporte `SUPPORT_OPERATOR=$(id -un)` para o usuário do host ir na auditoria:

```sh
cd deploy
export SUPPORT_OPERATOR=$(id -un)
docker compose run --rm support condo criar --nome "Residencial Aurora" --por "Fulano"
docker compose run --rm support condo listar --por "Fulano"
docker compose run --rm support sindico criar --condo <id> --usuario maria.silva --nome "Maria Silva" --por "Fulano"
docker compose run --rm support sindico substituir --condo <id> --usuario joao.lima [--nome "João Lima"] --por "Fulano"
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

- `npm run bench:scrypt`: mede ms/hash do scrypt na máquina (S10; alvo de 100 a 300 ms na VPS; ajuste `DEFAULT_SCRYPT_PARAMS` em `src/password.ts`).
- `npm test`: roda no Windows sem Docker (PGlite). `tests/restore.test.ts` simula dump e restauração (PGlite com `dumpDataDir`) e `tests/deploy.test.ts` confere compose, Caddyfile, permissões e rotação do `backup.sh` (usa `sh`; o `shellcheck` roda se estiver instalado). `npm run typecheck`: tsc estrito.
- Contra um Postgres de verdade, defina `TEST_DATABASE_URL` (o `pg.test.ts` APAGA as tabelas do app, use um banco descartável; os testes de concorrência da API usam um schema próprio, criado e removido por eles) e, para o teste de privilégios, `TEST_APP_DATABASE_URL` (depois de rodar `deploy/roles.sql` com `psql`, passando `owner_pw`, `app_pw` e `backup_pw`). O CI faz isso com um service container e também roda um `docker build` de verificação, a partir da raiz do repositório: `docker build -f server/Dockerfile .` (o contexto precisa incluir `shared/`; no compose, `context: ../..` e `dockerfile: server/Dockerfile`).

## Docker (deploy/)

Serviços do `docker-compose.yml`: `db` (Postgres), `api-migrate` (migrations, execução única), `api`, `caddy` (TLS, única porta publicada), `backup` (dump diário cifrado com age) e, opcional, `offsite` (profile `offsite`, cópia externa dos dumps cifrados) e `support` (profile `support`). Todas as imagens estão fixadas por digest.

- `api-migrate` (execução única, só ele tem a senha do dono) aplica as migrations; a `api` espera `service_completed_successfully` e só recebe a senha do `portaria_app`. Todos os serviços usam `json-file` com `max-size 10m` e `max-file 3`, `no-new-privileges`, limite de memória e de processos.
- `db` (postgres:17-alpine) usa `POSTGRES_PASSWORD_FILE` (Docker secrets), não publica porta e roda com `log_statement=none`, `log_connections=off`, `log_disconnections=off`, `log_hostname=off`, `log_min_duration_statement=-1`, `log_min_error_statement=panic` e `archive_mode=off`: sem IP, sem SQL e sem tempos nos logs.
- `api`: usuário `node`, sistema de arquivos somente leitura, `cap_drop: ALL`, `/tmp` em tmpfs. **Não publica porta.** Está só nas redes `backend` e `proxy`, ambas `internal: true` (sem saída para a internet).
- `caddy`: imagem própria (`deploy/caddy/Dockerfile`, base fixada por digest) rodando como uid 1001 (próprio, diferente do dono de `secrets/`, `backups/` e do diário), sem capabilities (`cap_drop: ALL`; as portas 80/443 vêm do sysctl `net.ipv4.ip_unprivileged_port_start=0`), `admin off`. Portas 80 e 443, TLS automático, corpo de no máximo 4 MiB, HSTS, `read_body 30s`/`idle 2m`, serve o app (`dist/`, embutido na imagem) com os mesmos cabeçalhos de `public/_headers` (CSP, HSTS com `includeSubDomains` etc.; teste compara) e `/sw.js` com `no-cache`; só `/healthz` e `/api/*` chegam à API, com `X-Forwarded-For` sobrescrito (`{remote_host}`) e `X-Client-Port` (S4, S11), remove `CF-Connecting-IP` vindo de fora, log sem IP, URL nem cabeçalhos.
- `db`: `cap_drop: ALL` com só `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` e `SETUID` (o que o entrypoint do Postgres precisa).
- Redes: `backend` (db, api, backup) e `proxy` (api, caddy; sub-rede fixa `172.29.41.0/24`, a mesma de `TRUST_PROXY_FROM`) são internas. `edge` é a única com saída para a internet (caddy e o `offsite`, opcional).
- Senhas em `secrets/` (fora do git). `gerar-segredos.sh` deixa a pasta `750` e as senhas `640`, dono `1000:70` (uid 1000 = `node` da API e usuário do backup; gid 70 = grupo `postgres` do container do banco, que lê as senhas no initdb); a chave SSH e o `known_hosts` ficam `600`, dono 1000, e `backups/` `700`, dono 1000. Os `chown` só valem com root/sudo: rode o script assim num servidor Linux (ou ajuste depois à mão). O script confere que cada senha gerada tem 32 caracteres e o initdb aborta se alguma senha vier vazia. Não é verificado no Windows.

## Operação

> Guia completo e atual, do zero à produção (DNS, chaves age, cron, SSH com FIDO2, medição do scrypt): **`docs/deploy-vps.md`**. As seções abaixo são a referência de cada parte.

Guia do zero até o `/healthz` verde, mais backup e restauração. Tudo a partir de `server/deploy/`, num servidor Linux com **Docker Engine 25 ou mais novo** (o healthcheck do backup usa `start_interval`) e Compose v2.

### 1. Subir

```sh
cd server/deploy
sh gerar-segredos.sh        # secrets/ (4 senhas + 2 arquivos vazios opcionais) e backups/ (0700)
cp env.example .env         # edite SITE_ADDRESS, APP_ORIGIN e TRUST_PROXY_FROM; crie age-recipients.txt (docs/deploy-vps.md)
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


### 3. Backup (S19)

O serviço `backup` (papel `portaria_backup`, só leitura; sem internet) faz `pg_dump -Fc | age` **por pipe**: nenhum byte do dump existe em claro em disco. Na VPS ficam só as chaves **públicas** (`age-recipients.txt`, **2 ou mais**: uma por cópia offline da privada; o script recusa menos de 2 e recusa uma chave privada colada no arquivo). A privada nunca está na VPS. O `age` está só na imagem do backup.

- **Dump diário** às `BACKUP_HOUR` (UTC, padrão 3 h) e um na subida se não houver nenhum nas últimas 24 h: `backups/daily/portaria-AAAAMMDD-HHMMSS.dump.age`, com `.sha256` (do arquivo cifrado) ao lado. O SHA-256 detecta corrupção, não adulteração (o `age` autentica o conteúdo: arquivo alterado não decifra). Rotação: **7 diários e 4 semanais** (domingo), 30 dias.
- `umask 077`: diretórios `0700` e arquivos `0600`, uid 1000. Saúde: o healthcheck falha sem dump com menos de 26 h. `docker compose exec backup backup.sh dump` força um agora.
- **Cópia externa (opcional):** serviço `offsite` (profile), só rsync/ssh dos `.dump.age` já cifrados, sem banco nem chave privada.
- Passo a passo (chaves, 2 cópias offline, cron, cópia externa e o texto honesto sobre o volume em claro): `docs/deploy-vps.md`.

```
backups/
  daily/   portaria-AAAAMMDD-HHMMSS.dump.age (+ .sha256)   (7)
  weekly/  portaria-....dump.age             (+ .sha256)   (4)
  pre-restauracao-*.dump.age                               (7 dias)
```

**Teste de restauração (trimestral, e no CI a cada PR):** `docs/deploy-vps.md`, item 10. O teste `tests/backup-restore.test.ts` gera um par de chaves age de teste, faz backup de um Postgres real com o `backup.sh`, restaura num banco limpo e confere os dados (roda quando há `age`, `pg_dump` e `TEST_ADMIN_DATABASE_URL`).

### 4. Restaurar

```sh
install -m 600 /caminho/da/privada.txt /dev/shm/chave.txt      # memória, não disco; traga de uma das 2 cópias offline
sh restore.sh backups/daily/portaria-20271002-030000.dump.age --chave /dev/shm/chave.txt
```

Ordem (para no primeiro erro): confere o SHA-256 -> confere que a chave decifra o dump inteiro (sem gravar) -> confirmação (`restaurar`; `--sim` pula) -> para a API -> dump pré-restauração **também cifrado** (`backups/pre-restauracao-*.dump.age`, 7 dias; `--sem-copia-previa` pula) -> `pg_restore` como `portaria_owner`, `--no-owner --no-acl --single-transaction` (se falhar, o banco continua como estava) -> migrations -> `portaria_apply_grants()` (migration 0011: refaz TODOS os REVOKE/GRANT e os donos das funções `auth_*`; o pg_restore sozinho deixaria a API com o que os default privileges dão; migration futura que mude privilégio recria essa função) -> sobe API e Caddy -> `/healthz`. O dump decifrado só existe no pipe `age -d | pg_restore`; a chave entra por stdin num contêiner descartável. Falha depois do `pg_restore`: o script avisa "NÃO suba a API". Aceita só `.dump.age`.

**Servidor novo (disco perdido):** `gerar-segredos.sh`, `.env`, `age-recipients.txt`, `docker compose up -d --build` (cria banco, papéis e schema) e depois `restore.sh <dump> --chave ...`. As senhas em `secrets/` podem ser novas. Os usuários e sessões vêm do dump: as sessões antigas caem sozinhas por inatividade.

### 5. Verificar permissões

```sh
ls -ld secrets backups backups/*            # drwx------ (0700)
ls -l secrets backups/daily   # -rw------- (0600)
docker compose ps --format '{{.Service}} {{.Ports}}'   # só o caddy com portas publicadas
docker compose logs db | grep -ci 'host='       # 0: sem IP nos logs
docker compose exec backup ls -l /backups/daily  # cada .dump com .sha256, -rw-------
```

### 6. Atualização das imagens

As imagens estão fixadas por digest (`postgres:17-alpine`, `node:24-alpine`, `caddy:2-alpine`, em `docker-compose.yml`, `Dockerfile`, `backup/Dockerfile` e `caddy/Dockerfile`). Checklist **mensal**:

1. `docker buildx imagetools inspect postgres:17-alpine` (idem `node:24-alpine`, `caddy:2-alpine`) e copie o `Digest:`.
2. Troque o digest em `docker-compose.yml`, `server/Dockerfile` (node), `backup/Dockerfile` (postgres) e `caddy/Dockerfile` (caddy).
3. `docker compose up -d --build` e `docker compose --profile support build support` (a imagem da CLI é um estágio à parte), confira o `/healthz` e `docker compose ps`. Teste a CLI: `docker compose run --rm support condo listar --por "Fulano"`.
4. Caddy (uid 1001): num servidor que já tinha os volumes criados com outro dono, ajuste uma vez: `docker run --rm -v PROJETO_caddy_data:/data -v PROJETO_caddy_config:/config alpine chown -R 1001:1001 /data /config` (troque `PROJETO` pelo nome do projeto do compose; `docker volume ls` mostra).
5. Uma atualização maior do Postgres (17 para 18) exige dump e restauração, não só trocar o digest.

## Migrations

`migrations/NNNN_nome.sql` (minúsculas). Qualquer outro arquivo na pasta, inclusive `.SQL`, é erro. Aplicadas em ordem, cada uma numa transação junto com o registro (versão e checksum SHA-256) em `schema_migrations`, sob `pg_advisory_xact_lock($1)`. Idempotente. Editar uma migration já aplicada, aplicar uma com número menor que a última ou perder o arquivo de uma aplicada é erro. Por rodarem em transação, não podem usar `CREATE INDEX CONCURRENTLY`: para tabela grande, faça o passo à mão e depois uma migration com `IF NOT EXISTS`. A `0001` ainda não foi publicada e pode ser editada até o primeiro deploy.
