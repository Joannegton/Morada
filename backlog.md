# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [ ] **ID-053 e2e: semear volume por backup restaurado (helper compartilhado)** — hoje `e2e/historico-periodo.spec.ts` semeia o volume por conta própria; extrair um helper que restaura um backup com muitos registros, para os e2e que precisam de volume.
- [ ] **ID-054 Testes: `receive-cache.test.ts` estável sob carga** — 3 testes estouram 30 s quando a suíte roda junto com outra (visto em 3 branches); passam sozinhos. Medir em vez de depender do tempo, ou reduzir o volume (3000 encomendas) sem perder o que o teste prova.
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md (rev. 4, após três revisões de segurança); quebrado em ID-027 a ID-041 abaixo.
<!-- Itens da sincronização (ordem do desenho, seção 8 de docs/arquitetura-sync.md) -->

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
  - **da revisão do ID-034:** ao tirar a porta 8080 do host, o escritor único do diário fica garantido só pelo advisory lock (`writer-lock.ts`); manter `ADMIN_PORT` sem publicar e documentar `ADMIN_SECRET_PATH` (tmpfs) e o /24 de IPv4 nos limites de 1 h;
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
- [x] **ID-052 Histórico rápido com 20 mil registros** — branch feature/id-052-historico-rapido (índice pré-computado, busca binária no período, debounce de 150 ms, teto de 500 itens no DOM)
- [x] **ID-051 Histórico: filtro por período e Mostrar mais** — branch feature/id-051-historico-periodo
- [x] **ID-050 Histórico: trilha legível e foco acessível** — branch feature/id-050-historico-acessivel
- [x] **ID-048 Corrigir apartamento confere a lista de aptos** — branch feature/id-048-corrigir-apto
- [x] **ID-038 App: juntar dados ao parear** — branch feature/id-038-juntar-dados (entrada em duas fases: revisão só leitura e "Enviar meus dados")
- [x] **ID-042 e2e instáveis sob carga** — branch feature/id-042-e2e-estavel (corrige também o foco que pulava do Bloco para o Apartamento em Receber)
- [x] **ID-037 App: pareamento em duas etapas** — branch feature/id-037-pareamento (inclui o e2e com dois navegadores pendente do ID-036)
- [x] **ID-036 App: motor de sincronização + ativação** — branch feature/id-036-motor-sync (e2e com dois navegadores fica no ID-037)
- [x] **ID-035 App: origem da API, CSP e transporte** — branch feature/id-035-app-transporte
- [x] **ID-034 Servidor: pareamento, recuperação, rotação e recadastro** — branch feature/id-034-servidor-pareamento
- [x] **ID-033 Servidor: push, pull, epoch, GC e cotas** — branch feature/id-033-servidor-sync
- [x] **ID-032 Servidor: cadastro, autenticação, aparelhos, limites, diário** — branch feature/id-032-servidor-auth
- [x] **ID-029 Primitivas de cripto da sincronização (chaves, rid, envelope, pareamento)** — branch feature/id-029-cripto-sync
- [x] **ID-031 Backup v3 com chave de backup (sem M, manifest cifrado, M novo na restauração)** — branch feature/id-031-backup-v3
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
