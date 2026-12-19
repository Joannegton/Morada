# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md (rev. 3, após duas revisões de segurança); quebrado em ID-027 a ID-041 abaixo.
<!-- Itens da sincronização (ordem do desenho, seção 8 de docs/arquitetura-sync.md) -->
- [ ] **ID-027 Esqueleto do servidor** (P). Inclui:
  - `server/`, `node:http`, `/healthz`;
  - adaptadores pg e PGlite, runner de migrations;
  - `0001_init.sql` com **o esquema completo de 4.1 (rev. 3)**: `cli_codes`, `condos.epoch`/`last_rotation_id`/`recovery_reset_device`, `devices.pending`/`revoked_reason`, `CHECK` de tamanho em `records`, `pairings.blob ≤ 512`, `security_events.via_recovery` com os tipos novos;
  - compose `db`+`api` e CI.
  *Aceite:*
  - PGlite roda no Windows sem Docker;
  - `/healthz` responde 200;
  - migrations idempotentes;
  - os `CHECK` recusam tombstone ≠ 284 B e registro vivo < 540 B;
  - o app não muda.
- [ ] **ID-028 Regras puras de sincronização no domínio** (M). Inclui:
  - `merge.ts`, `sync-rules.ts` (`applyTombstone` com a mesma regra do `reconcile`, `effectiveRetention`, `rejectsFuture`);
  - `sync-envelope.ts` (UUID para pkg/sig/audit, **`BLOCO|APTO` para contact**);
  - `recovery-code.ts`, `pairing-qr.ts`, `pairing-confirm.ts` (u32 BE mod 10^6), `duplicates.ts`, `extraSignatureIds`.
  *Aceite:*
  - merge comutativo, associativo, idempotente e monotônico;
  - **servidor reenviando versão antiga de pkg, contato ou ajustes → aparelho não regride**;
  - assinatura imutável;
  - tombstone de pkg só apaga se `isExpired` com a retenção efetiva (piso de 30 dias, carência de 7);
  - tombstone de audit só com mais de 365 dias;
  - data mais de 24 h no futuro é recusada;
  - `reconcile` só apaga o que já expirou;
  - id de contato inválido (bloco/apto não normalizado) é recusado;
  - vetor fixo do código de confirmação.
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
- [ ] **ID-030 Cofre v2 + IndexedDB v3 + migração** (G). Inclui:
  - cabeçalho v2, `DB_VERSION=3`, migração;
  - `changePin(currentPin,newPin)`, `assertVaultCurrent` por bytes;
  - **Reparar** com PIN, que antes oferece a cópia bruta cifrada dos registros ilegíveis e avisa que eles não entram no backup;
  - máquina de "M local novo" reutilizável (para o N14).
  *Aceite:*
  - um v1 completo migra;
  - falha simulada deixa o v1 intacto;
  - aba antiga não grava nem conta tentativa errada;
  - telefones ilegíveis geram aviso;
  - registro corrompido não faz a migração rodar a cada desbloqueio;
  - Reparar sem PIN é recusado;
  - a cópia bruta contém exatamente os ilegíveis;
  - troca de PIN não muda IVs;
  - outra aba detecta a troca;
  - os e2e passam.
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
- [ ] **ID-032 Servidor: cadastro, autenticação, aparelhos, limites** (M). Inclui:
  - CLI `enroll`;
  - `POST /v1/condos` (grava `recovery_reset_device` = criador);
  - autenticação por hash; token pendente só em `/result`;
  - rotas de `devices` com `revoked_reason`;
  - limite de **2 revogações/dia contado em `security_events` sob `FOR UPDATE`**, sem contar pendentes;
  - limite de **5 aparelhos adicionados/dia**;
  - rate limit por IP (/64, `TRUST_PROXY`) sem limite global;
  - CORS, cabeçalhos, logs sem IP;
  - diário só de acréscimo (escrita antes do COMMIT, `fsync`).
  *Aceite:*
  - código de uso único;
  - 403 `revoked` traz `reason` e `on`;
  - token pendente recebe `403 pending` fora de `/result`;
  - **duas revogações concorrentes não ultrapassam o limite** (Docker);
  - revogar pendente não conta;
  - o 6º aparelho do dia recebe `429 add_limit`;
  - CORS e cabeçalhos corretos;
  - o log não tem IP nem token;
  - revogação aparece no diário.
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
- [ ] **ID-034 Servidor: pareamento, recuperação e rotação** (M). Inclui:
  - pareamento: criação, **claim e criação do aparelho na mesma transação**, status com `tokenHash`, confirm, reject, result;
  - **job diário que revoga pendentes expirados**;
  - recuperação com a regra única do `recovery_reset_device`;
  - CLI `reset-recovery`, `authorize-rotation`, `reenroll` + rota de recadastro;
  - **rotação em duas fases, idempotente por `rotationId`, que exige o código atual e troca o código na mesma transação**;
  - eventos e diário.
  *Aceite:*
  - **dois claims simultâneos: só um vence** (Docker);
  - `result` só depois de `confirm`, e uma única vez;
  - reject revoga sem contar no limite;
  - pendente expirado é revogado pelo job;
  - PUT de recuperação sem `currentAuth` recusado quando já existe código ou quando o ator não é `recovery_reset_device`;
  - código usado deixa de valer;
  - revogação por código ignora o limite;
  - **rotação sem o código atual → 403**;
  - rotação repetida com o mesmo `rotationId` → 200 com o mesmo epoch;
  - outro `rotationId` → 409;
  - rotação troca epoch, `key_id` e código de recuperação e revoga os outros aparelhos com `key-rotated`;
  - sem código cadastrado, só com o código `rotation` da CLI;
  - `reenroll` confere o `keyId`;
  - todo fluxo gera `security_events` e linha no diário.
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
  - `dirty`, push com tratamento de `rejected`, pull com merge sempre;
  - resync com reconciliação C2/N10, tombstone pela regra do `reconcile`;
  - data futura, carência, suspeitos, trava entre abas, `data-changed`;
  - **Ativar** (PIN 8+);
  - tombstones do expurgo de pkg e de audit;
  - **suspensão e confirmação de 401/403**;
  - Sair e revogação confirmada → limpa `sync` e **gera M local novo**;
  - aviso de `key_mismatch` com epoch novo.
  *Aceite:*
  - convergência com servidor falso;
  - blob antigo não faz regredir;
  - 401/403/410/ausência não apagam dado dentro do prazo;
  - **o primeiro 401 válido só suspende; a confirmação limpa a configuração e mantém os dados**;
  - epoch novo dispara resync;
  - tombstone de pkg não expirado pela retenção efetiva é ignorado;
  - tombstone de audit com menos de 365 dias é ignorado;
  - item `rejected` não entra em laço;
  - **depois de Sair, a chave dos dados locais não é mais a do condomínio** (`keyId` diferente);
  - `key_mismatch` com epoch novo mostra o aviso e não oferece parear;
  - e2e com dois contextos;
  - offline;
  - sem configuração, nenhuma requisição.
- [ ] **ID-037 App: pareamento em duas etapas** (G). Inclui:
  - QR, claim, código de 6 dígitos (HMAC de `Kc`);
  - **o porteiro digita em A o código mostrado em B**;
  - Confirmar e Não fui eu;
  - mensagem "Este QR já foi usado. No outro aparelho, toque em Não fui eu" em B no 404;
  - conferência de `condoId`/`apiOrigin`, PIN 8+, rótulo com AAD, aparelho vazio.
  *Aceite:*
  - e2e com dois contextos;
  - código digitado errado não confirma;
  - `tokenHash` trocado pelo servidor (servidor falso) produz código diferente e não confirma;
  - QR usado mostra a mensagem;
  - QR expirado ou de outro host é recusado;
  - gerador de QR fora do bundle inicial.
- [ ] **ID-038 App: juntar dados ao parear** (M). Recifra para o M do condomínio, envia e sinaliza duplicatas. Também usado para reparear depois de restaurar backup, sair ou rotacionar.
  *Aceite:*
  - união de dois aparelhos;
  - duplicatas sinalizadas;
  - LWW nos contatos.
- [ ] **ID-039 App: código de recuperação, aparelhos, revogação, segurança** (M). Inclui:
  - gerar, trocar (pede o código atual) e imprimir;
  - entrar com o código (consome e obriga a gerar outro);
  - lista de aparelhos com motivo e data;
  - remover, com o caminho do código quando o limite diário acaba;
  - tela Segurança.
  *Aceite:*
  - troca sem o código atual é recusada;
  - depois de usar o código, o app exige um novo;
  - limite esgotado oferece o código de recuperação;
  - revogado mostra motivo, data e "Confirme com o síndico antes de parear de novo";
  - evento sem par cifrado aparece destacado.
- [ ] **ID-040 App: rotação da chave do condomínio** (G). Inclui:
  - fase 1 local (`pending-rotation` com M′ e R′);
  - `POST /v1/rotation` com o código atual;
  - **M′ só ativo depois do 200**;
  - retomada idempotente, cancelar só após `GET` responder 404;
  - reenvio, R′ exibido.
  *Aceite:*
  - queda antes do 200 → retomada sem perder M′;
  - queda depois do 200 → o desbloqueio conclui;
  - cancelar não descarta M′ se a rotação foi aplicada;
  - aparelho revogado com M antigo não decifra blobs novos;
  - os outros aparelhos repareiam sem perder mudanças.
- [ ] **ID-041 Operação e documentação** (M). Inclui:
  - Caddy, backup `0700`/`0600` com rotação;
  - **volume do diário separado, `0600`**;
  - **`restore.sh` que troca o epoch e reaplica o diário (sem diário: revoga todos, apaga o código, recadastro via `reenroll`)**;
  - Postgres sem logs com IP, digest das imagens;
  - guia de exposição;
  - README (2.4, 2.7);
  - nova redação do CLAUDE.md.
  *Aceite:*
  - o guia leva até `/healthz` verde;
  - **dump anterior a uma revogação + diário → o token revogado continua recusado**;
  - **dump anterior a uma rotação + diário → `key_id` atual, records antigos apagados, aparelhos reenviam**;
  - **restauração sem diário → todos revogados, código apagado, `reenroll` funciona**;
  - permissões conferidas;
  - documentação atualizada.

## Feito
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
