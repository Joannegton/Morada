# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md (rev. 4, após três revisões de segurança); quebrado em ID-027 a ID-041 abaixo.
<!-- Itens da sincronização (ordem do desenho, seção 8 de docs/arquitetura-sync.md) -->
- [ ] **ID-042 e2e instáveis sob carga** (manutenção) — `resumo.spec.ts`, `lista-aptos.spec.ts` e `historico-busca.spec.ts` falham ocasionalmente quando a máquina está ocupada (vários agentes rodando) e passam isolados. Investigar esperas implícitas/relógio e tornar determinísticos. Esforço: P
- [ ] **ID-029 Primitivas de cripto** (M). Inclui:
  - `keys.ts` (inclui `Kc` e o HMAC do código de confirmação);
  - `envelope.ts` (faixas vivas a partir de 512 B, tombstone com **256 B de texto claro / 284 B cifrado**);
  - `unwrapKey` para HKDF, `backup-key.ts`.
  *Aceite:*
  - vetores fixos;
  - troca de AAD falha;
  - **nenhuma faixa viva tem o tamanho do tombstone**;
  - chaves não extraíveis;
  - PIN errado falha no `unwrapKey`.
- [ ] **ID-031 Backup v3 com chave de backup** (M). Inclui:
  - BK aleatória embrulhada pelo PIN, sem M;
  - restauração gera M novo;
  - aviso "N mudanças ainda não enviadas serão perdidas".
  *Aceite:*
  - round-trip;
  - o arquivo não contém M;
  - fixtures v1 e v2;
  - adulteração não apaga nada;
  - a restauração limpa `sync` e `sync-config`;
  - o aviso mostra o número de `dirty` e não aparece com zero.
- [ ] **ID-032 Servidor: cadastro, autenticação, aparelhos, limites, diário** (M). Inclui:
  - CLI `enroll`; `POST /v1/condos` (grava `recovery_reset_device` = criador);
  - autenticação por hash; token pendente só em `/result`;
  - rotas de `devices` com `revoked_reason`;
  - **revogar pendente grava `pairing-rejected`** (não conta);
  - limite de 2 revogações/dia e de 5 adições/dia com as **consultas exatas de 4.1**, sob `FOR UPDATE`;
  - rate limit por IP (/64, `TRUST_PROXY`) sem limite global; CORS, cabeçalhos, logs sem IP;
  - **diário** (4.2): `intent` + `fsync` antes do COMMIT, `commit` + `fsync` depois, `seq` + `h` encadeado, `token-revoked` em **todos** os motivos, `jseq` em toda resposta autenticada.

  *Aceite:*
  - código de uso único;
  - 403 `revoked` com `reason`/`on`;
  - `403 pending` fora de `/result`;
  - duas revogações concorrentes não passam do limite (Docker);
  - revogar pendente e "Não fui eu" não contam;
  - 6º aparelho do dia → `429 add_limit`;
  - CORS e cabeçalhos;
  - log sem IP e sem token;
  - **cada motivo de revogação gera `token-revoked` no diário**;
  - **queda simulada entre o COMMIT e a linha `commit` deixa só o `intent`**;
  - **a cadeia `h` confere**;
  - `jseq` cresce a cada evento.
- [ ] **ID-033 Servidor: push, pull e epoch** (M). Inclui:
  - rev com `FOR UPDATE`;
  - **status por item** (`ok`/`conflict`/`rejected` com motivo);
  - `baseRev` maior que a atual → `conflict`;
  - tombstone só com 284 B;
  - GC, 410, cotas como `rejected`, `X-Key-Id`, `epoch`/`head`.
  *Aceite:*
  - push, pull, conflito, paginação e 410;
  - item inválido não derruba o lote;
  - pushes concorrentes sem buraco (Docker).
- [ ] **ID-034 Servidor: pareamento, recuperação, rotação e recadastro** (M). Inclui:
  - **pareamento:** criação; claim + aparelho na mesma transação, com limite de adição (`added_today + pending_now`); status com `tokenHash`; **confirm com `{code, deviceId, tokenHash}`** e `UPDATE … WHERE claimed_device = $deviceId`, que **confere de novo o limite de adição**; reject; result; job dos pendentes expirados;
  - **recuperação:** regra única do `recovery_reset_device`; claim **fora do limite diário** (só rate limit por IP); revogação por código;
  - **diário:** `recovery-set` e `recovery-retired` em troca, uso, rotação e `reset-recovery`;
  - **rotação em duas fases:** idempotente por `rotationId`; **`X-Key-Id` igual a `condos.key_id` para `rotationId` novo**; exige o código atual e o troca na mesma transação; **apaga os pairings ativos**; revogações `key-rotated` como `device-revoked` com `via_recovery=true`; `key-id` no diário;
  - **CLI e recadastro:** `reset-recovery`, `authorize-rotation`, `reenroll`; recadastro **só com zero aparelhos ativos**, adotando o `keyId` apresentado, gravando `recovery_reset_device` e consumindo o código atomicamente.

  *Aceite:*
  - **pareamento:**
    - dois claims simultâneos: só um vence (Docker);
    - **confirm com `deviceId` ou `tokenHash` diferente do reivindicado → 404/409, sem ativar**;
    - **confirm quando o limite já foi atingido entre o claim e o confirm → 429**;
    - `result` só depois do confirm, uma vez;
    - pendente expirado é revogado;
  - **recuperação:**
    - PUT sem `currentAuth` recusado fora da regra;
    - código usado deixa de valer;
    - **claim por código não conta no limite de adição**;
    - revogação por código ignora o limite;
  - **rotação:**
    - sem o código atual → 403;
    - **`rotationId` novo com `X-Key-Id` antigo → 409 `key_mismatch`**;
    - mesmo `rotationId` → 200 com o mesmo epoch;
    - **`GET /v1/rotation/:id` de rotação anterior à última → 404**;
    - **pairings ativos somem**;
    - revogações da rotação não contam no limite;
  - **recadastro:**
    - **`reenroll` com aparelho ativo → 409 `devices_active`**;
    - **`keyId` diferente → records apagados e epoch novo**;
    - código consumido não serve de novo;
  - **todo fluxo gera `security_events` e as linhas de diário corretas** (`recovery-set`, `recovery-retired`, `key-id`, `token-revoked`).
- [ ] **ID-035 App: origem da API, CSP e transporte** (M). Inclui:
  - `VITE_SYNC_ORIGIN` validada (**até 200 caracteres**);
  - `connect-src` e `_headers` gerados;
  - transporte com `redirect:'error'` e `AbortController`;
  - **classificação de 401/403 (só JSON válido com `error` conhecido)**.
  *Aceite:*
  - sem a variável, CSP e headers idênticos aos atuais;
  - origens inválidas ou com mais de 200 caracteres quebram o build;
  - resposta malformada é rejeitada antes de decifrar;
  - bloquear aborta as requisições;
  - **401/403 com HTML ou `error` desconhecido é tratado como falha transitória**.
- [ ] **ID-036 App: motor de sincronização + ativação** (G). Inclui:
  - **Notas das revisões do ID-028/ID-030 (obrigatórias):** ativar o condomínio chama `renewLocalMaster` antes (M novo que nunca esteve num backup) e exige o ID-031 já entregue; com sync ativo, `changePin` só reembrulha; armazenar por item o `seenAt` local (baixa e assinatura órfã) usado pelas regras de exclusão; quarentena local da assinatura perdedora; tombstone ignorado é reenviado como dirty sobre a rev do tombstone; guardar a versão anterior de contato/ajustes para desfazer; Reparar em v2 não troca M.
  - **Notas do domínio (ID-028):** persistir `closedSeenAt`/`seenAt` (itens já existentes: `seenAt = deliveredAt`/`at`; atualizar quando a baixa vencedora mudar) e `GraceSeen` de retenção e autoLock; apagar encomenda apaga junto `signaturesLeftOrphan`; passar o predicado `prefer` no merge de sig; `unitList` gravada canônica, ordenada e omitida se vazia (≈1500 aptos cabem em 16 KiB); `parseEnvelope` antes de todo merge; contadores de suspeito e aviso de `conflictingClosures` no histórico; ajustes remotos passam por `effectiveRetention`/`effectiveAutoLock`.
  - **Notas da reconferência (obrigatórias):** o expurgo local (`purgeExpired`) passa a usar `isPackageExpired` com `closedSeenAt` e a retenção efetiva; na ativação, preencher `closedSeenAt`/`seenAt` só dos registros que já existiam e normalizar registros locais fora do formato estrito; calcular e gravar `signatureSha256` ao registrar a retirada e, na ativação, para as encomendas antigas.
  - `syncActive()` só considera o sync ativo se `sync-config` decifrar com a chave de dados e passar na validação (na dúvida, a troca de PIN recifra).
  - Não reenviar o mesmo local mais de uma vez para a mesma rev remota (evita laço entre aparelhos com locais incompatíveis); validar com o parser de sync antes de qualquer envio.
  - Lembrar localmente os ids expurgados até o GC dos tombstones (90 dias) e tratar como suspeita uma versão viva de id expurgado (evita ressuscitar dado vencido ou pendente falsa).

  - `dirty`, push com `rejected`, pull com merge sempre;
  - resync com reconciliação C2/N10; tombstone pela regra do `reconcile`;
  - data futura, carência, suspeitos, trava entre abas, `data-changed`;
  - **Ativar** (PIN 8+);
  - tombstones do expurgo de pkg e de audit;
  - suspensão e confirmação de 401/403;
  - Sair e revogação confirmada → limpa `sync` e gera M local novo, **exceto `reason=restore`, que só suspende e oferece o recadastro** (código da CLI, `reenroll`);
  - **`jseq`** guardado na `sync-config`;
  - aviso de `key_mismatch` com epoch novo.

  *Aceite:*
  - **convergência e não regressão:**
    - convergência com servidor falso;
    - blob antigo não faz regredir;
    - epoch novo → resync;
  - **respostas do servidor nunca apagam dados:**
    - 401/403/410/ausência não apagam dados no prazo;
    - primeiro 401 válido só suspende; a confirmação limpa a configuração e mantém os dados;
    - depois de Sair, o `keyId` local muda;
  - **regras de tombstone e push:**
    - tombstone de pkg não expirado é ignorado;
    - tombstone de audit com menos de 365 dias é ignorado;
    - `rejected` não entra em laço;
  - **restauração do servidor:**
    - **`403 reason=restore` → suspende sem gerar M novo e sem limpar a `sync-config`; o recadastro com código válido volta a sincronizar e reenvia tudo**;
    - **`jseq` menor que o guardado → suspende, mostra "Servidor restaurado com diário antigo" e não envia nem aplica nada**;
    - `key_mismatch` com epoch novo mostra o aviso e não oferece parear;
  - **ambiente:**
    - e2e com dois contextos;
    - offline;
    - sem configuração, nenhuma requisição.
- [ ] **ID-037 App: pareamento em duas etapas** (G). Inclui:
  - QR, claim, código de 6 dígitos (HMAC de `Kc`); o porteiro digita em A o código mostrado em B;
  - **texto contra engenharia social em A** ("Digite só o código que aparece no aparelho novo que está na sua mão. Ninguém da administração pede este código por telefone ou mensagem.");
  - Confirmar envia `{code, deviceId, tokenHash}`; Não fui eu;
  - mensagem de QR já usado em B;
  - conferência de `condoId`/`apiOrigin`, PIN 8+, rótulo com AAD, aparelho vazio.

  *Aceite:*
  - e2e com dois contextos;
  - código errado não confirma;
  - `tokenHash` trocado pelo servidor → código diferente, sem confirmar;
  - **a UI nunca chama `/confirm` sem a conferência local do código, nem depois de timeout ou nova tentativa** (teste com transporte falso que falha e repete: o `confirm` só sai com o código conferido para o mesmo `deviceId`/`tokenHash`);
  - QR usado, expirado ou de outro host é tratado;
  - gerador fora do bundle inicial.
- [ ] **ID-038 App: juntar dados ao parear** (M). Recifra para o M do condomínio, envia e sinaliza duplicatas. Também usado para reparear depois de restaurar backup, sair ou rotacionar.
  *Aceite:*
  - união de dois aparelhos;
  - duplicatas sinalizadas;
  - LWW nos contatos.
- [ ] **ID-039 App: código de recuperação, aparelhos, revogação, segurança** (M). Inclui:
  - gerar, trocar (pede o código atual) e imprimir;
  - entrar com o código (consome e obriga a gerar outro);
  - lista de aparelhos com motivo e data;
  - remover, com o caminho do código quando o limite acaba;
  - tela Segurança;
  - **tela de recadastro** ("Servidor restaurado. Peça o código de recadastro ao administrador.").

  *Aceite:*
  - troca sem o código atual é recusada;
  - após uso, exige código novo;
  - limite esgotado oferece o código de recuperação;
  - revogado mostra motivo, data e "Confirme com o síndico antes de parear de novo";
  - **`reason=restore` mostra a tela de recadastro, e não "pareie de novo"**;
  - evento sem par cifrado aparece destacado.
- [ ] **ID-040 App: rotação da chave do condomínio** (G). Inclui:
  - fase 1 local (`pending-rotation` com M′ e R′);
  - **R′ exibido já na fase 1, com "Anotei", e reexibido a cada desbloqueio enquanto houver `pending-rotation`**;
  - `POST /v1/rotation` com o código atual e `X-Key-Id`;
  - M′ só ativo depois do 200;
  - retomada idempotente; cancelar só depois de `GET` = 404 (inclui o caso "rotação anterior à última");
  - reenvio.

  *Aceite:*
  - **R′ aparece antes do POST e volta a aparecer depois de reiniciar o app com a rotação pendente**;
  - queda antes do 200 → retomada sem perder M′;
  - queda depois do 200 → o desbloqueio conclui;
  - cancelar não descarta M′ se a rotação foi aplicada;
  - aparelho revogado com o M antigo não decifra blobs novos;
  - os outros aparelhos repareiam sem perder mudanças.
- [ ] **ID-041 Operação e documentação** (M). Inclui:
  - Caddy; backup `0700`/`0600` com rotação;
  - volume do diário separado (`0600`); **cópia horária opcional do diário para fora do host**;
  - **`restore.sh`:** confere a cadeia e mostra `seq` e data; reaplica `token-revoked` com `intent`; reaplica `recovery-*` e `key-id` só com `commit` (grava `key_id` e `last_rotation_id`); faz `UPDATE cli_codes SET used=true`; troca o epoch; cai no modo sem diário por condomínio quando há `intent` sem `commit` ou quando o diário veio de backup;
  - Postgres sem logs com IP; digest das imagens;
  - guia de exposição e de restauração;
  - README (2.4, 2.7); nova redação do CLAUDE.md.

  *Aceite:*
  - o guia leva até `/healthz` verde;
  - **revogações e rotações:**
    - dump anterior a uma revogação + diário → token continua recusado;
    - dump anterior a uma rotação + diário → `key_id` e `last_rotation_id` atuais, records antigos apagados, aparelhos reenviam;
  - **código de recuperação e da CLI:**
    - **troca de código depois do dump + diário → vale o código novo, o antigo é recusado**;
    - **código da CLI emitido antes do dump é recusado depois da restauração**;
  - **rotação pendente + restauração:**
    - **com o `commit` da rotação no diário, `GET /v1/rotation/:id` = 200 e o aparelho conclui**;
    - **sem `commit`, o condomínio vai para o modo sem diário e o aparelho recadastra com o M ativo, descartando M′ depois de `GET` = 404**;
  - **diário com problema:**
    - **`intent` de `recovery-*` sem `commit` → modo sem diário naquele condomínio**;
    - **cadeia adulterada → o `restore.sh` para e mostra o último `seq` válido**;
    - **diário restaurado de backup (mais antigo) → os clientes que viram um `jseq` maior suspendem**;
    - restauração sem diário → todos revogados com `reason=restore`, código apagado, `reenroll` funciona com zero aparelhos ativos;
  - permissões conferidas;
  - documentação atualizada.

## Feito
- [x] **ID-028 Regras puras de sincronização no domínio (merge, tombstone, envelope, códigos)** — branch feature/id-028-merge-dominio-na-pilha
- [x] **ID-027 Esqueleto do servidor (Postgres, migrations, healthz, compose, CI)** — branch feature/id-027-servidor-esqueleto
- [x] **ID-030 Cofre v2 + IndexedDB v3 + migração** — branch feature/id-030-cofre-v2-na-pilha
- [x] **ID-025 Recebimento rápido com muitos registros (cache por IV + tag)** — branch feature/id-025-recebimento-rapido
- [x] **ID-009 Lista de apartamentos válidos do condomínio** — branch feature/id-009-lista-aptos-na-pilha
- [x] **ID-008 Desfazer o último recebimento (10 s no painel de registro)** — branch feature/id-008-desfazer
- [x] **ID-004 Lembrete de backup semanal** — branch feature/id-004-lembrete-na-pilha
- [x] **ID-005 Botão "Mesmo apto" no recebimento em sequência** — branch feature/id-005-mesmo-apto
- [x] **ID-019 Telefones no backup cifrado (backup v2, v1 continua restaurável)** — branch feature/id-019-backup-telefones
- [x] **ID-020 Ajustes: telefones por apartamento (cadastrar, editar, apagar, apagar todos)** — branch feature/id-020-ajustes-telefones-na-pilha
- [x] **ID-021 LGPD: README atualizado e teste de que a planilha não leva telefone** — branch feature/id-020-ajustes-telefones-na-pilha
- [x] **ID-022 Botão "Avisar no WhatsApp" depois de salvar um recebimento** — branch feature/id-022-avisar-whatsapp-na-pilha
- [x] **ID-023 Avisar por apartamento em "Na portaria" (WhatsApp, copiar, compartilhar)** — branch feature/id-022-avisar-whatsapp-na-pilha
- [x] **ID-007 Histórico: buscar por quem retirou e filtrar por bloco** — branch feature/id-007-historico-na-pilha
- [x] **ID-018 Telefones por apartamento cifrados (IndexedDB v2, chave aleatória, troca de PIN recifra e descarta ilegíveis)** — branch feature/id-018-contatos-cifrados
- [x] **ID-026 E2E "tecla segurada não adia o bloqueio" estável sob carga** — branch feature/id-026-e2e-estavel-na-pilha
- [x] **ID-017 Funções puras de telefone e aviso por WhatsApp** — branch feature/id-017-telefone-whatsapp
- [x] **ID-024 Várias abas/janelas sem corromper o banco (lock entre abas, conferência do cofre dentro da gravação, aviso entre abas)** — branch feature/id-024-varias-abas
- [x] **ID-016 Service worker sem cache de erro, versionado por build e funcionando offline de verdade** — branch feature/id-016-sw-sem-cache-de-erro
- [x] **ID-015 Gravação atômica e fila de escrita (troca de PIN, entrega em lote, retenção, apagar tudo, backup)** — branch feature/id-015-gravacao-atomica
- [x] **ID-003 PIN atual em ações sensíveis (trocar PIN, apagar tudo, planilha e backup) e espera de 60 s no "Esqueci o PIN"** — branch feature/id-003-pin-acoes-sensiveis
- [x] **ID-002 Backup malformado mostra mensagem clara (e restauração realmente atômica)** — branch feature/id-002-backup-malformado
- [x] **ID-014 Bloquear ao voltar do segundo plano depois de 30 s** — branch feature/id-014-bloqueio-segundo-plano. Risco residual baixo: atrasar o relógio só um pouco (menos que o tempo oculto) ainda engana a regra; mitigação possível com performance.now()
- [x] **ID-013 Bloqueio automático também na tela "Quem está no turno?"** — branch feature/id-013-autolock-tela-turno
- [x] **ID-001 Restauração de backup valida encomendas, assinaturas e ajustes antes de apagar** — branch feature/id-001-restauracao-valida-tudo
- [x] **ID-010 Resumo do período para o síndico** — branch feature/id-010-resumo-na-pilha

## Descartado
- [-] **ID-011 Foto do pacote na chegada** — descartado por decisão do usuário (2026-12-18): sem foto (dado pessoal na etiqueta, LGPD; backup maior).
