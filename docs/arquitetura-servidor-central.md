# Arquitetura do servidor central (decisão de 2026-12-23)

Status: desenho alvo, referência da migração. O cofre no aparelho e a sincronização E2E foram removidos no PR 9.

## Decisão

Em 2026-12-23 o usuário decidiu que os dados ficam num **Postgres numa VPS, legível pelo servidor**. Login, permissões e hierarquia são aplicados no servidor. O suporte (o próprio usuário) troca o síndico e redefine senhas.

Esta decisão **substitui a do ID-012** (servidor que guarda só blobs cifrados de ponta a ponta). Ficam superados `docs/historico/arquitetura-sync.md` e `docs/historico/cofre-fechaduras.md`. A proteção deixa de ser criptografia de ponta a ponta e passa a ser controle de acesso e operação.

## Visão geral

```
celular (PWA, mesma origem)
  | HTTPS, cookie __Host-sid (HttpOnly, Secure, SameSite=Strict)
Caddy (TLS; serve dist/; /api/* -> api; log sem IP/URL)
  | rede interna
API Node 24 (node:http) --- Postgres 17 (papel portaria_app, RLS por condomínio)
  |
contêiner `support` (CLI via SSH, papel portaria_maint)
```

- Mesma origem para app e API (`/api/v1/*`): sem CORS, `connect-src 'self'`. `VITE_SYNC_ORIGIN` deixa de existir.
- Vários condomínios por instalação. Toda tabela de condomínio tem `condo_id`; quem decide o condomínio é a **sessão**, nunca o cliente.
- `username` único na instalação; a tela é só usuário e senha, e não lembra o último usuário.
- PWA vira cliente fino da API. Sem dependência nova de runtime (scrypt do `node:crypto`, `node:http`).

## Camadas

- `shared/domain/`: regras puras usadas por `src/` e `server/`.
- `src/domain/`: só o que é da tela.
- `src/api/`: `fetch` (substitui `src/db/`).
- `src/ui/`: telas.
- `server/`: importa `shared/`, nunca `src/`.

## Modelo de dados

Tabelas: `condos`, `units`, `users`, `sessions`, `packages`, `package_events`, `signatures`, `contacts`, `audit_log` e, na fase morador, `resident_invites`. Ids `uuid`.

- RLS `ENABLE` + `FORCE` em toda tabela com `condo_id`, com `USING`/`WITH CHECK` sobre `app.condo_id`.
- `withCondo(condoId, fn)` (transação + `set_config(..., true)`) é a única via de consulta das rotas autenticadas.
- FKs compostas `(condo_id, id)`: nada aponta para outro condomínio.
- Um síndico ativo por condomínio. `audit_log` e `package_events` só de acréscimo para `portaria_app`.
- Papéis: `portaria_owner` (migrations), `portaria_app` (API, sem DDL, sem SELECT em `sessions` nem em `password_hash`), `portaria_maint` (BYPASSRLS; funções `auth_*` SECURITY DEFINER, CLI e expurgo, só no contêiner `support`).

## Autenticação e sessão

- Hash `scrypt` (N=2^15, r=8, p=3, sal de 16 bytes), `timingSafeEqual`, fila com teto (2 em execução, 20 esperando; acima, 503).
- Senha nova: 8+ caracteres (12+ para síndico e subsíndico), até 64, com número, maiúscula e caractere especial, sem senha fácil, e diferente do usuário, da senha atual e da provisória. Aplicada **no servidor**.
- Senha provisória sorteada pelo sistema, mostrada uma vez, válida por 72 h; `must_change_password` aplicado no servidor (403 `troque_a_senha`).
- Cookie `__Host-sid` (32 bytes, só o sha256 no banco). Equipe: inatividade de 2 a 30 min e limite de 12 h; morador: 30 dias e 90 dias. No máximo 5 sessões por usuário.
- Só gravações e `POST /auth/activity` renovam a inatividade; o polling não.
- CSRF: `Origin` próprio (inclusive no login); sem `Origin` aceita só `Sec-Fetch-Site: same-origin`; sem os dois, 403. `Content-Type: application/json` exato (415 nos demais).
- Bloqueio progressivo por (conta, prefixo de IP), checado antes do scrypt; o acerto zera só (conta, prefixo); teto alto por conta só alerta (`login-ataque`).
- `TRUST_PROXY` obrigatório em produção; o Caddy sobrescreve `X-Forwarded-For`.

## Permissões

- Cada rota declara sua `action`; rota sem `action` impede a API de subir. Um único `authorize()` usa `can`/`canManage` de `shared/domain/permissions.ts`; o papel é relido do banco a cada requisição.
- Ninguém age sobre si. Subsíndico não mexe em síndico nem em outro subsíndico. Trocar o síndico é só com o suporte.
- Morador: `rank` 0, nasce só por convite, vê só o próprio apto.
- Testes obrigatórios: matriz rotas x papéis derivada do registro de rotas e isolamento entre condomínios A x B em todas as rotas.

## Aparelho e offline

- Nenhum dado pessoal persistido no aparelho (IndexedDB, localStorage, cache do service worker). O SW cacheia só o shell e `/assets/*`; nunca intercepta `/api/`.
- Na primeira abertura do cliente novo, apagar bancos IndexedDB, chaves `pe:*` e `sessionStorage` antigos. O logout responde `Clear-Site-Data: "cache"` e usa `location.replace('./')`.
- v1: abre sem rede e grava só online ("Sem conexão. Nada foi salvo."). Toda gravação leva `clientOpId` (reenvio não duplica; conteúdo diferente dá 409).

## Suporte

CLI no contêiner `support`, via SSH com chave FIDO2, sem painel web. Todo comando exige `--por "<operador>"` e grava `audit_log` com `actor_kind='suporte'`; leituras também auditam. O síndico vê essas linhas em Ajustes, Auditoria, com a cabeça da cadeia de hash para anotar. `condo exportar` só vai ao stdout ou cifrado com `age`. SSH sem root e sem senha, com chave FIDO2, e laptop do suporte com disco cifrado.

## Segurança e LGPD (texto honesto)

- O servidor e quem o opera **leem tudo**: nomes, aptos, códigos, assinaturas e telefones de todos os condomínios. A frase "o servidor não consegue lê-los" não vale mais.
- **Auditoria (S6):** protege contra erro e dá transparência; **não** protege contra um operador mal-intencionado com acesso ao servidor.
- **Papéis (S19):** o condomínio é o controlador (síndico); o usuário, que opera suporte e hospedagem, é o operador (termo com cada condomínio: finalidade, segurança, prazos, incidentes, devolução ou exclusão); o provedor da VPS é suboperador (preferir datacenter no Brasil; fora é transferência internacional, art. 33).
- **Incidente:** plano com prazos, comunicação ao controlador e à ANPD. **Registro das operações** (art. 37) com modelo em `docs/operacao.md`.
- **Titulares (S20):** moradores e também os porteiros (nome, usuário, trilha). Direitos: a administração apaga telefones, desativa moradores e corrige nome de retirada (com evento); o suporte exclui um registro a pedido (auditado) e exporta ou apaga o condomínio; o morador vê as próprias encomendas. Teto de 5000 pendentes por condomínio.
- **Backups (S19):** dumps sempre cifrados com `age`; chave privada fora da VPS, em 2 cópias separadas; dump pré-restauração também cifrado; cópia externa; 7 diários e 4 semanais (até 30 dias). O volume do Postgres fica em claro se o provedor não cifrar.
- **Retenção:** baixadas após `retention_days` (padrão 180), com eventos e assinaturas; pendentes nunca; `audit_log` 365 dias.
- **Minimização:** os dados de hoje, mais `username` e hash da senha; sem CPF, RG nem e-mail. Para o bloqueio de login (S4), `login_failures` guarda por 1 dia o usuário digitado e o prefixo de IP (/24 ou /64) das tentativas que falharam, e o expurgo apaga; não é o `access_log` de logins (S11), que fica desligado.
- **Logs:** sem IP, usuário, corpo, cookie nem senha; erros só com o código.
- **Marco Civil, art. 15 (S11): pendente de confirmação jurídica do usuário.** A tabela `access_log` (só logins, IP com porta, 6 meses) fica pronta e **desligada** (`ACCESS_LOG=off`) até a confirmação. O texto de LGPD muda conforme a decisão.

## Futuro (S23)

2FA (TOTP) para síndico, subsíndico e suporte. Fora deste lote.

## Ordem dos PRs

0 docs e regras; 1 `shared/domain/`; 2a esquema e RLS; 2b auth; 2c contêiner `support`; 3 staging; 4 encomendas no servidor; 5a e 5b cliente; 6 equipe; 7 condomínio; 8 CLI completa; 9 remoção do cofre e da sync, README final e guia de operação; 10 morador; 11 fila offline (opcional).

## Códigos de erro da API (encomendas, PR 4)

O corpo de erro é `{ "error": "<código>", "message"?: "<texto em pt-BR>" }`. Códigos de autenticação (`credenciais_invalidas`, `troque_a_senha`, ...) estão no PR 2b.

| Status | Código | Quando |
|---|---|---|
| 400 | `bad_request` | corpo, id, filtro, cursor, busca (> 64) ou `since` (> 400 dias) inválido |
| 401 | `nao_autenticado` | sem sessão, expirada ou derrubada |
| 403 | `sem_permissao` | papel sem a ação; porteiro abrindo assinatura de retirada alheia |
| 403 | `so_quem_recebeu` | desfazer por quem não recebeu |
| 404 | `nao_encontrada` | encomenda inexistente, de outro condomínio ou id malformado; sem assinatura |
| 409 | `duplicado_pendente` | já há pendente com a mesma etiqueta |
| 409 | `ja_baixada` | a encomenda (ou alguma do lote) já foi baixada |
| 409 | `fora_do_prazo` | desfazer depois de 15 s |
| 409 | `operacao_divergente` | `clientOpId` repetido com conteúdo diferente (S21) |
| 413 | `too_large` | corpo acima do teto (64 KiB; 256 KiB na retirada) |
| 422 | `etiqueta_invalida`, `informe_apto`, `fora_da_lista`, `limite_de_pendentes` | recebimento |
| 422 | `informe_o_motivo`, `informe_quem_retirou`, `aptos_diferentes`, `assinatura_invalida` | baixas |
| 429 | `muitas_tentativas` | mais de 30 retiradas por minuto por pessoa (com `Retry-After`) |

Respostas repetidas de `POST /packages` e `POST /deliveries` com o mesmo `clientOpId` e o mesmo conteúdo voltam com 200 (a primeira, 201). `GET /packages/pending` traz `ETag` e responde 304 a `If-None-Match` (`*` é ignorado). O Caddy comprime `/api/*` com zstd/gzip.

## Condomínio (PR 7)

Rotas (todas com `action` no registro): `GET/PUT /condo/settings` (`ajustes`), `GET /units` (`receber`: a equipe lê a lista para sugerir o apto) e `PUT /units` (`lista-aptos`), `GET/PUT/DELETE /contacts` (`telefones`, só administração), `POST /contacts/notice` (`avisar`), `GET /export/packages` (`exportar-csv`), `GET /reports/monthly` (`relatorios`) e `POST /packages/:id/picked-up-by` (`corrigir-retirada`). O porteiro nunca recebe a lista de telefones: só os links do WhatsApp de um apto por pedido. O fuso do condomínio é fixo, America/Sao_Paulo (-03:00, sem horário de verão): planilha, relatório mensal e texto do aviso usam esse fuso, não o do servidor.

| Status | Código | Quando |
|---|---|---|
| 400 | `bad_request` | ajustes fora da faixa (retenção 30–3650 dias, bloqueio 2–30 min), `days` da planilha fora de 1–366, mês ou ano inválido no relatório, `kind` do aviso desconhecido |
| 403 | `sem_permissao` | papel sem a ação (porteiro em ajustes, aptos, telefones, planilha, relatório e correção) |
| 404 | `nao_encontrada` | telefone a apagar que não existe; encomenda de outro condomínio |
| 404 | `sem_encomenda` | aviso sem encomenda aguardando (chegada) ou sem retirada recente (até 3 h) naquele apto |
| 409 | `nao_entregue` | corrigir quem retirou numa encomenda que não está entregue |
| 422 | `lista_invalida` | lista de aptos ilegível, com mais de 2000 aptos ou texto acima de 60 000 caracteres |
| 422 | `telefone_invalido` | telefone fora do padrão (DDD + número), repetido, mais de 2 ou nenhum |
| 422 | `informe_apto`, `fora_da_lista` | apto vazio; apto fora da lista (também ao cadastrar telefone) |
| 422 | `informe_quem_retirou` | nome vazio na correção |
| 422 | `prazo_correcao` | correção de quem retirou depois de 30 dias da retirada |
| 422 | `periodo_grande` | planilha com mais de 20 000 linhas |
| 429 | `muitas_tentativas` | aviso: mais de 30 por minuto ou 60 por hora por pessoa, ou 300 por hora por condomínio; planilha: mais de 10 por hora por pessoa (com `Retry-After`) |

Regras que valem por trás dos códigos:
- Cada aviso deixa um evento `aviso` em cada encomenda envolvida (quem e quando; nunca o telefone) e uma linha `aviso-consultado` na auditoria; receber, avisar e desfazer continua registrado. O aviso de retirada conta só a retirada mais recente (as encomendas da mesma assinatura).
- `PUT /units` troca a lista inteira e, na mesma transação, apaga os telefones dos aptos que saíram; devolve `contactsRemoved` e a auditoria guarda só a contagem. Lista vazia desliga a exigência.
- Corrigir quem retirou: só administração, só entregue, até 30 dias depois; grava evento `reparo` sem nomes e auditoria com o id da encomenda e o sha256 do nome anterior (nunca o nome). A administração vê o id da encomenda, não o hash.
- Planilha: CSV com `;`, BOM, sem telefone, com `= + - @` (também depois de espaço, tab ou quebra de linha) neutralizados; cada download é auditado. O `days` é validado antes de gastar a cota.

**Nota para migration futura (privilégios a reduzir).** Hoje `portaria_app` tem `UPDATE` em `condos(name, retention_days, auto_lock_minutes)`, `DELETE` em `units` e `contacts` e `UPDATE` em `packages(picked_up_by, ...)`. Vale restringir: tirar `name` do `UPDATE` de `condos` (nenhuma rota o altera) e trocar o `UPDATE` amplo de `packages` por funções que só aceitem as transições previstas (baixa, correção de apto e de retirada). Não entrou no PR 7.

## Equipe e auditoria (PR 6)

Rotas (todas com `action` no registro): `GET/POST /users`, `PATCH /users/:id`, `POST /users/:id/{reset-password,deactivate,activate}` e `GET /audit`. Só equipe (morador recebe 403 nelas; os moradores têm rotas próprias no PR 10).

| Status | Código | Quando |
|---|---|---|
| 403 | `sem_permissao` | papel sem a ação; agir sobre si, sobre quem está acima ou no mesmo nível; criar ou promover a papel que `canCreateUser` nega (inclui morador) |
| 404 | `nao_encontrada` | pessoa inexistente, de outro condomínio ou morador |
| 409 | `usuario_indisponivel` | usuário já usado, neste ou em outro condomínio (mesma resposta, S17; o risco de oráculo do usuário único na instalação é aceito) |
| 409 | `conta_desativada` | redefinir a senha de conta desativada |
| 422 | `usuario_invalido` | formato, reservado ou parecido com CPF/telefone |
| 422 | `informe_o_nome` | nome vazio |
| 429 | `muitas_tentativas` | 20 criações/h e 20 redefinições/h por ator, e 40/h por condomínio (com `Retry-After`); as tentativas recusadas também contam |

- Os limites ficam em memória: valem **por instância** da API (hoje há uma). Com mais de uma instância, o teto efetivo multiplica.
- Promoção para subsíndico (nível de administração): a conta passa a exigir troca de senha (`must_change_password`, sem prazo), para que a senha antiga (8+) vire uma de 12+ antes de qualquer outra rota.
- `password_hash` só muda por `auth_set_password` (migration 0014); a API não tem UPDATE direto na coluna.
- `GET /audit` mostra só o `meta` que uma lista permite por ação; `ssh`, hashes de expurgo e ids anteriores não saem.

## Área do morador (PR 10)

Rotas (todas com `action` no registro e na matriz): `GET /residents`, `POST /residents/invites`, `POST /residents/invites/:id/revoke`, `POST /residents/:id/deactivate` e `POST /units/move-out` (administração, ação `convites-morador`); `POST /invites/redeem` (pública, `auth: none`) e `GET /me/packages` (só morador, ação `minhas-encomendas`). Para o morador, todas as demais rotas respondem 403; `/auth/*` vale como sempre. Migration 0016.

- **Convite**: 16 bytes aleatórios em base64url (128 bits), só o sha256 no banco, 72 h (CHECK `expires_at <= created_at + 72 h`), uso único (CHECK: nunca usado e revogado juntos), com "usado por". O código aparece só na resposta `201` da criação; nenhuma consulta o devolve, nem log nem auditoria. Teto de 3 pendentes e 5 moradores ativos por apto. Com lista de aptos, o apto precisa constar. O link é `<app>#convite=<código>`: o fragmento não vai ao servidor e é apagado da barra de endereço (`history.replaceState`) ao abrir; o código fica só na memória da tela.
- **Resgate**: limite de 10 tentativas por IP em 15 min e teto global de 300/h (S22), contados também para código inválido. Inválido, malformado, vencido, usado, revogado e condomínio suspenso dão a mesma resposta `410 convite_invalido` (`auth_invite_condo` só enxerga convite pendente). O morador escolhe o usuário (único na instalação; `409 usuario_indisponivel`, mensagem genérica) e a senha (`validatePasswordChange`, 8+). O convite é reconferido com `FOR UPDATE` e o apto é travado: resgate concorrente tem um só vencedor. Sem `must_change_password`: a senha já é dele.
- **Sessão do morador**: 90 dias no total (`auth_ok` recusa mais que 12 h para a equipe e mais que 90 dias para o morador; o CHECK da tabela é o teto geral de 90 dias), 30 dias de inatividade (`auth_touch` e `auth_session`), cookie com `Max-Age` de 90 dias. A tela oculta não derruba o morador (`auth_hidden` não age e `hidden_expired` é sempre falso) e o cliente não faz logout ao fechar o app nem aplica o prazo de 60 s. Como GET não renova, o cliente chama `POST /auth/activity` ao abrir e a cada volta à tela. Máximo de 5 sessões, como na equipe.
- **`/me/packages`**: condomínio, bloco e apto vêm da sessão; query e corpo são ignorados. Resposta pela projeção `unit-projection`: pendentes e baixadas dos últimos 60 dias (até 200), final do código (nunca inteiro), nome abreviado ("Ana S.") só depois da janela de 15 min e nunca em cancelada, id opaco (HMAC com chave sorteada a cada partida da API). Nunca saem quem retirou, assinatura, motivo, eventos, porteiro nem telefone.
- **Administração**: `GET /residents` lista moradores ativos e convites pendentes. Revogar convite: 404 (inexistente ou de outro condomínio) ou 409 `convite_encerrado`. Desativar morador (`canManage`) derruba as sessões. "Mudança do apto" (`POST /units/move-out`) desativa os moradores, revoga os convites e derruba as sessões numa transação; tirar um apto da lista (`PUT /units`) faz o mesmo na mesma transação (D5). Criação de convite: 20/h por ator e 60/h por condomínio.
- **Auditoria** (`meta` público): `convite-criado`, `convite-revogado`, `convite-usado`, `morador-desativado`, `mudanca-apto` (bloco, apto e contagens; nunca o código).
- **Expurgo**: convites usados, revogados ou vencidos há mais de 30 dias saem no `expurgar`.

| Status | Código | Quando |
|---|---|---|
| 409 | `convites_demais` | 3 convites pendentes no apto |
| 409 | `apto_cheio` | 5 moradores ativos no apto (no resgate; o convite continua pendente) |
| 409 | `convite_encerrado` | revogar convite já usado, revogado ou vencido |
| 410 | `convite_invalido` | qualquer convite que não vale (resposta única) |
| 422 | `fora_da_lista` | apto fora da lista do condomínio (criar convite) |
| 429 | `muitas_tentativas` | limites de convite e de resgate (com `Retry-After`) |

## Requisitos de segurança S1–S23

Revisão de segurança de 2026-12-23. Cada item indica o PR em que entra e os testes que exige; são obrigatórios nesse PR. Em conflito com o resumo acima, **vale esta seção**. Referências a "§1–9" e "PR 5" abaixo são ao plano original; a ordem vigente dos PRs é a tabela ao fim.

Sx = item da revisão. Cada um indica o PR em que entra e os testes que exige.

### Obrigatórios (S1–S14)

**S1 (crítica). Service worker e restos no aparelho.** PRs 5a e 9.
- O SW passa a ter uma lista **do que pode**: só a navegação do shell (`./`, `./index.html`), `manifest`, `icon` e `/assets/*` da própria origem. Todo o resto passa direto. Nada de `/api/` em cache, em nenhuma hipótese.
- No PR 5a, o `activate` apaga **todos** os caches `portaria-shell-*` anteriores ao primeiro build do servidor central, sem manter o imediatamente anterior nessa transição.
- O logout responde com `Clear-Site-Data: "cache"`.
- Na primeira abertura, o cliente novo apaga os bancos IndexedDB antigos (`indexedDB.deleteDatabase` com o nome do banco atual), as chaves de `localStorage` (`pe:*`, incluindo `pe:cofre-v4`) e o `sessionStorage`.
- Risco aceito (3): o `autocomplete="off"` dos campos de entrada é um pedido, não uma garantia; o navegador pode oferecer salvar a senha. Aparelho compartilhado: a tela orienta "toque em Nunca salvar". O bloqueio de 60 s vive só na memória: fechar ou recarregar a página também encerra a sessão (logout keepalive no `pagehide`).
- Testes:
  - vitest do SW: rota fora da lista não é interceptada; `/api/*` nunca chama `cache.put`;
  - e2e: depois de login, receber, retirar e logout, `caches.keys()` e o conteúdo de cada cache não têm nenhuma URL `/api/`;
  - e2e: um perfil com IndexedDB e localStorage antigos semeados fica vazio depois da primeira abertura;
  - e2e: com o `sw.js` da versão anterior controlando a página, o cliente troca o service worker antes da primeira chamada à API e nenhuma URL `/api/` fica no Cache Storage (o antigo gravava tudo que não começava com `/v1/`; o `Clear-Site-Data: "cache"` não limpa o Cache Storage, então o logout também apaga as entradas `/api/` dos caches do shell antes de recarregar);
  - teste de cabeçalho do logout.

**S2. RLS e papéis.** PR 2, e PR 8 para a CLI.
- **Papéis:**
  - `portaria_maint` (BYPASSRLS, NOLOGIN para a API) é dono só das funções `auth_login(username)`, `auth_session(token_hash)`, `auth_fail(user_id, ip_prefix)` e `auth_ok(user_id, token_hash, …)`. São `SECURITY DEFINER` com `SET search_path = pg_catalog, public`, e o `EXECUTE` vai só para `portaria_app` (REVOKE de PUBLIC);
  - `portaria_app` **não** tem SELECT direto em `sessions` nem na coluna `password_hash` (GRANT por coluna em `users`, sem ela);
  - a comparação do scrypt roda na API: `auth_login` devolve o hash só para essa chamada, nunca por SELECT.
- **CLI e expurgo** rodam num contêiner próprio (`support`, profile do compose, sem rede `proxy`), com o segredo do `portaria_maint`. Esse segredo **não** é montado no contêiner `api`. O expurgo diário roda nesse contêiner (cron do próprio contêiner ou `docker compose run`).
- **Política:** em todas as tabelas com `condo_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, com `USING (condo_id = NULLIF(current_setting('app.condo_id', true), '')::uuid)` e o mesmo `WITH CHECK`.
- **Acesso ao banco:** `withCondo(condoId, fn)` (transação + `set_config(..., true)`) é a **única** via de consulta das rotas autenticadas. O `db.query` cru não é exportado para as rotas, e um teste de lint (grep no CI) recusa `db.query` fora de `db/`.
- **Só acréscimo:** REVOKE UPDATE e DELETE em `audit_log` e `package_events` para `portaria_app`. O expurgo apaga pelo `portaria_maint`.
- **Testes** (Postgres real no CI, com os papéis de produção):
  - consulta sem `set_config` devolve **zero linhas** em toda tabela;
  - INSERT com outro `condo_id` falha (WITH CHECK);
  - `portaria_app` falha em `SELECT password_hash` e em `SELECT * FROM sessions`;
  - UPDATE e DELETE em `audit_log` e `package_events` falham;
  - as funções têm `search_path` fixo (consulta em `pg_proc.proconfig`).

**S3. Polling não renova a inatividade.** PRs 4 e 5a.
- `last_seen_at` só avança em gravações (POST, PUT, PATCH, DELETE) e em `POST /auth/activity`. Esse endpoint é chamado pelo cliente por interação, com no máximo 1 chamada a cada 30 s. Os GETs (pendentes, histórico) não renovam.
- **Segundo plano no servidor (PR 5a):** ao ficar oculta, a tela chama `POST /auth/hidden` (keepalive, não renova); o servidor grava `sessions.hidden_at` (migration 0013). Qualquer requisição autenticada com a marca mais antiga que 60 s apaga a sessão e responde 401, mesmo com o app morto pelo sistema (que nunca chama o logout). Ao voltar em menos de 60 s o cliente chama `/auth/activity`, que limpa a marca; gravações também limpam; GET não. Testes: oculto + 61 s dá 401 e a sessão some; oculto + atividade em menos de 60 s continua; GET não limpa; isolamento entre sessões e condomínios; e2e com a marca envelhecida pelo servidor de teste.
- Testes: com polling contínuo e sem interação, a sessão expira e o GET seguinte dá **401**; `POST /auth/activity` renova; o cliente volta para a entrada ao receber 401.

**S4. TRUST_PROXY.** PRs 2 e 3.
- Em produção atrás do Caddy, `TRUST_PROXY=caddy` e `TRUST_PROXY_FROM` são **obrigatórios**: a API não sobe sem eles se `NODE_ENV=production`.
- O Caddy **sobrescreve** `X-Forwarded-For` com `{remote_host}` (`header_up X-Forwarded-For {remote_host}`), em vez de anexar.
- Testes: config recusa produção sem TRUST_PROXY; `deploy.test.ts` confere o `header_up` no Caddyfile; um X-Forwarded-For forjado pelo cliente não muda a chave de limite.

**S5. Bloqueio de tentativas (substitui os limites de §1.4).** PR 2.
- O bloqueio progressivo é por **(conta, prefixo de IP)** (/24 ou /64): depois de 5 erros, 1 min, dobrando até 15 min. Um atacante não tranca o síndico em outra rede.
- Por conta, só um **teto alto** (ex.: 100 erros/h, somando todos os IPs). Ele atrasa e grava `audit_log` `login-ataque` (alerta ao síndico e ao suporte), mas não tranca para sempre.
- Usuário inexistente usa **a mesma chave** (username normalizado + prefixo de IP) e o mesmo caminho.
- O bloqueio é checado **antes** do scrypt (não gasta CPU).
- Fila de scrypt com teto (2 em execução e 20 esperando; acima disso, **503** com `Retry-After`).
- O acerto zera só (conta, prefixo).
- Testes: erros de outro IP não bloqueiam o IP do síndico; teto por conta gera o alerta; inexistente e existente dão o mesmo status e o mesmo `Retry-After`; bloqueado não chama o scrypt (espião); fila cheia devolve 503.

**S6. Suporte: honestidade e encadeamento.** PRs 0, 2, 3 e 8.
- **Texto honesto** (README e termo): "A auditoria protege contra erro e dá transparência; **não** protege contra um operador mal-intencionado com acesso ao servidor."
- **`audit_log` encadeado por hash:** `h = sha256(h_anterior || linha canônica)`, por condomínio, calculado na inserção (função do `portaria_maint`). A **cabeça** (últimos 8 caracteres de `h` e o número da linha) aparece ao síndico em Ajustes → Auditoria, para ele anotar e comparar depois.
- **Operação:** SSH com chave **FIDO2** (`sk-ed25519`), sem root e sem senha; laptop do suporte com disco cifrado (documentado no `server/README`).
- **`condo exportar`** escreve só no stdout ou cifrado com `age` (`--para <chave pública>`), nunca em arquivo em claro na VPS.
- **Leitura pela CLI também audita** (`auditoria`, `exportar`, qualquer consulta a dados): `actor_kind='suporte'`, ação `leitura`.
- Testes: a cadeia quebra se uma linha for alterada (verificador); todo comando da CLI, inclusive de leitura, gera linha; `exportar` sem `--para` só escreve no stdout.

**S7. Senha provisória.** PRs 2 e 6.
- Expira em **72 h** (`temp_password_expires_at`). Depois disso, o login recusa com a mesma mensagem genérica, e quem está acima redefine de novo.
- `must_change_password` é aplicado **no servidor**: qualquer rota fora de `GET /auth/me`, `POST /auth/password` e `POST /auth/logout` dá **403** `troque_a_senha`.
- A senha nova precisa ser diferente da provisória.
- O primeiro login fica auditado (`primeiro-acesso`).
- A provisória nunca entra em log, nem na saída de erro da CLI.
- Testes: provisória expirada é recusada; com `must_change`, `GET /packages/pending` dá 403; a nova igual à provisória é recusada; o logger capturado não contém a provisória.

**S8. Origin e media type.** PR 2.
- A checagem de Origin vale **também no login**.
- Sem `Origin` **e** sem `Sec-Fetch-Site`, o servidor recusa.
- Com `Origin` ausente, aceita só `Sec-Fetch-Site: same-origin`.
- O `Content-Type` precisa ser exatamente `application/json` (opcionalmente com `; charset=utf-8`); qualquer outro dá **415**.
- Testes: login com Origin de fora dá 403; sem os dois cabeçalhos, 403; `application/json-x`, `text/plain` e multipart dão 415.

**S9. Logs do banco e da API.** PRs 2 e 3.
- Postgres mantém `log_min_error_statement=panic` e `log_error_verbosity=terse` (já estão no compose; o `deploy.test.ts` passa a exigir).
- O logger da API registra de erros só `err.code` (SQLSTATE ou código do HttpError), nunca `message`, `detail` nem `stack` de erro de banco.
- Teste: provocar violação de unicidade com um username e confirmar que a linha de log não contém o valor.

**S10. scrypt p=3.** PR 2. N=2^15, r=8, **p=3**, com o tempo medido no teste de carga (alvo entre 100 e 300 ms no VPS); o parâmetro fica no formato do hash.

**S11. Marco Civil, art. 15 (pendente de confirmação jurídica do usuário).** PR 2 (deixar pronto) e PR 8 (CLI).
- Tabela `access_log` **só de logins**: user_id, condo_id, momento e IP completo com porta. Retenção de 6 meses, expurgada pelo `portaria_maint`.
- Sem GRANT para `portaria_app`, que grava só por `auth_ok` e `auth_fail`. Leitura só pela CLI (auditada).
- **Desligada por padrão** (`ACCESS_LOG=off`) até o usuário confirmar com um jurídico se a aplicação se enquadra como provedor de aplicação obrigado ao art. 15. O texto da LGPD muda conforme a decisão.
- Testes: desligado, nada é gravado; ligado, grava só no login; expurgo com 6 meses e 1 dia.
- **Porta atrás do proxy (anotado no PR 2b):** o IP do `access_log` leva a porta de origem só quando a API fala direto com o cliente. Atrás do Caddy, a API grava o IP sem porta; feito no PR 3: o Caddy repassa `X-Client-Port` e a API o lê só com o socket em `TRUST_PROXY_FROM`, gravando `ip:porta`.

**S12. Assinatura.** PRs 4 e 5b.
- Na gravação, lê o **IHDR**: largura ≤ 1600 px e altura ≤ 800 px (a tela desenha 600×220), tipo PNG válido, CRC de cada chunk, sem chunks além de IHDR, IDAT, IEND (e PLTE/tRNS, este conforme a especificação: único, antes do IDAT, proibido com canal alfa, no tipo 3 só depois da PLTE e com no máximo uma entrada por cor da paleta), nada depois do IEND, até **128 KiB** (a coluna `signatures.png` aceita até 512 KiB; o teto da API é menor), e no máximo 30 retiradas por pessoa por minuto.
- `GET /signature` com `Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin`, `Content-Disposition: inline`, `nosniff`, `no-store`.
- O **porteiro** vê só a assinatura das retiradas que ele registrou (`delivered_by = ele`). A administração vê todas.
- Testes: PNG 10000×10000 pequeno (bomba de descompressão) é recusado; chunk `tEXt` é recusado; cabeçalhos presentes; porteiro B recebe 403 na assinatura da retirada do porteiro A.

**S13. FKs compostas.** PR 2 e PR 4. Toda referência entre tabelas de condomínio é `(condo_id, id)` para `(condo_id, id)`, com `UNIQUE (condo_id, id)` nas tabelas pai: encomenda, evento, assinatura, usuário, sessão e convite não apontam para outro condomínio. Teste: inserir um evento com o `package_id` de outro condomínio falha.

**S14. Sessão.** PRs 2 e 5a.
- O login sempre cria um token novo e apaga o anterior deste navegador (não reaproveita o cookie recebido).
- A troca de senha gera um token novo para a sessão atual e apaga as outras.
- Condomínio `suspenso` recusa login e sessões existentes (403 `condominio_suspenso`).
- No máximo **5 sessões** por usuário: a mais antiga cai.
- O logout no cliente usa `location.replace('./')`, sem voltar pelo histórico.
- Testes: o cookie muda no login e na troca de senha; o token velho dá 401; condomínio suspenso dá 403; a 6ª sessão derruba a 1ª; e2e: depois do logout, o "voltar" do navegador não mostra dados.

### Recomendados (S15–S23), aceitos

- **S15** (PR 2): uma rota sem `action` declarada faz a API **não subir**. A matriz de teste rotas × papéis é **derivada do registro de rotas**, então não há lista mantida à mão.
- **S16** (PRs 1 e 10):
  - `morador` tem `rank` 0 e nasce **só por convite**; `POST /users` recusa o papel morador;
  - **ninguém age sobre si**: `canManage(ator, alvo)` é falso quando é o mesmo id; a própria senha só por `/auth/password`;
  - `/me/packages` usa o apto **da sessão** e ignora qualquer parâmetro.
- **S17** (PR 6): "usuário já existe" tem mensagem genérica e limite (20 criações/h por ator), para não virar oráculo de usernames de outros condomínios.
- **S18** (PR 10):
  - convite com 128 bits aleatórios (b64url), guardando só o sha256;
  - o convite registra "usado por";
  - a administração pode revogar convites pendentes;
  - "Mudança do apto" desativa todos os moradores e convites do apto.
- **S19** (PRs 3 e 9):
  - o `restore.sh` faz um dump **pré-restauração** também cifrado com age;
  - **2 cópias** da chave privada age em lugares separados;
  - teste de restauração documentado e roteiro trimestral;
  - texto honesto: o volume do Postgres na VPS fica **em claro** se o provedor não cifrar.
- **S20** (PRs 0 e 9), LGPD:
  - plano de incidente (prazos, comunicação ao controlador e à ANPD);
  - registro das operações (art. 37), com o modelo no `server/README`;
  - porteiros também são titulares (nome, usuário, trilha) e entram no aviso;
  - a administração pode **corrigir** um nome de retirada errado (com evento) e o suporte pode **excluir** um registro a pedido (auditado);
  - teto de 5000 pendentes por condomínio.
- **S21** (PRs 3 e 4):
  - a CSP do Caddy é **igual** ao `public/_headers` atual (o teste compara as duas);
  - a API responde com `Cache-Control: no-store` e `Vary: Cookie`;
  - `clientOpId` repetido com **conteúdo diferente** dá 409 `operacao_divergente` (o servidor guarda o hash do corpo);
  - tolerância de **60 s** em segundo plano antes de bloquear (hoje são 30 s), por causa do porteiro que alterna para o WhatsApp; aplicada também no servidor (`POST /auth/hidden`, ver S3).
- **S22** (PRs 2, 3 e 9):
  - `dev-server.ts` e PGlite ficam **fora** da imagem de produção (o Dockerfile copia só `src/` de produção; um teste confere);
  - saem as rotas `/v1` antigas e o `ADMIN_PORT` com o `admin-server.ts` (a CLI vai direto ao banco pelo contêiner `support`);
  - limites em `/auth/password`, `reset-password` e `redeem-invite`;
  - `LIKE` da busca do histórico escapa `%`, `_` e `\`;
  - `/healthz` mínimo (`{"ok":true}`, sem versão nem detalhes).
- **S23** (futuro, fora deste lote): 2FA (TOTP) para síndico, subsíndico e suporte, registrado como próximo passo no doc de arquitetura.

### PRs revisados (ordem vigente)

| # | PR | Depende | Tamanho | Muda com a revisão |
|---|---|---|---|---|
| 0 | Docs e regras (S6, S19 e S20 nos textos; S11 como pendência jurídica; S23 como futuro) | — | P | textos honestos novos |
| 1 | `shared/domain/` + matriz (morador rank 0, sem agir sobre si: S16) + senha com composição | 0 | M | — |
| 2a | **Servidor, esquema e RLS:** migration central com FKs compostas (S13), papéis `portaria_maint`/`app`, funções `auth_*` SECURITY DEFINER, `withCondo` único, REVOKEs, `audit_log` encadeado, `access_log` desligado (S2, S6, S11, S13) | 1 | M | **novo** (saiu do PR 2) |
| 2b | **Servidor, auth:** login e sessão (S14), scrypt p=3 com fila e 503 (S5, S10), bloqueio por (conta, prefixo), Origin e 415 (S8), provisória com 72 h e `must_change` (S7), `/auth/activity` (S3), TRUST_PROXY obrigatório (S4), logger só `err.code` (S9), rota sem action não sobe (S15), healthz mínimo, remoção de `/v1` e ADMIN_PORT (S22) | 2a | M | aumentou |
| 2c | **Contêiner `support`:** CLI mínima (`condo criar`, `sindico criar`, `senha redefinir`, `usuario desbloquear`), toda leitura auditada (S6), expurgo; segredo do maint fora da `api` (S2) | 2a | P | **novo** |
| 3 | Deploy de staging: Caddy sobrescrevendo XFF (S4), CSP igual ao `_headers` (S21), backup e pré-restauração com age e 2 chaves (S19), imagem sem dev-server (S22), `deploy.test.ts` ampliado (S9) | 2b, 2c | P→M | aumentou |
| 4 | Servidor, encomendas: PNG com IHDR, cabeçalhos e escopo do porteiro (S12), `clientOpId` divergente dá 409, `no-store` e `Vary` (S21), LIKE escapado (S22), teto de pendentes (S20), GET não renova sessão (S3) | 2b | M | aumentou |
| 5a | Cliente: `src/api/`, entrada e "Crie sua senha", **SW com lista do que pode + limpeza de caches, IndexedDB e localStorage antigos + `Clear-Site-Data` e `location.replace` no logout (S1, S14)**, `/auth/activity`, 60 s em segundo plano (S21), Na portaria | 3, 4 | M→G | aumentou (S1 é crítica e fica aqui) |
| 5b | Cliente: Receber, Retirar, Histórico, assinatura escopada (S12) | 5a | M | — |
| 6 | Equipe e hierarquia: provisória e primeiro acesso (S7), usuário existente genérico com limite (S17), limites em reset (S22) | 5b | M | leve aumento |
| 7 | Condomínio: ajustes, aptos, telefones, CSV, relatório; correção de nome de retirada (S20) | 5b | M | leve aumento |
| 8 | CLI completa: `sindico substituir`, `exportar` (stdout ou age), `excluir-registro`, `access-log` (S6, S11, S20) | 2c, 6 | P | — |
| 9 | Remoção + README e LGPD + guia de operação (FIDO2, laptop cifrado, incidente, art. 37: S6, S19, S20) | 5b–8 | M | aumentou a parte de docs |
| 10 | Morador: convite de 128 bits, "usado por", revogar, mudança do apto (S16, S18) | 9 | M | leve aumento |
| 11 | (opcional) fila offline | 5b | M | — |

**Marco visível:** 0 → 1 → 2a → 2b → 2c → 3 → 4 → 5a, dois PRs a mais que antes.
