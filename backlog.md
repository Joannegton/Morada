# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer

- [ ] **ID-066 Morador: área do morador** — decidido (2026-12-22): o morador tem a parte dele no app, só consulta na v1, sem push, com o histórico das encomendas do próprio apto (situação, datas, transportadora, final do código e nome da etiqueta abreviado, "Ana S."; nunca quem retirou nem assinatura). Desenho em `docs/area-morador.md` (rev. 2, após revisão de segurança). Chave por apartamento (K_u) **aditiva**: a cifra do condomínio não é reescrita e o morador nunca recebe M. Convidar e remover exigem permissão conferida pelo servidor. Trocar a chave do condomínio revoga os moradores. Quebrado em ID-067 a ID-075; ID-076 (ações do morador) é futuro. Esforço: G (somado). Depende de: nada (o ID-067 abre).
- [ ] **ID-068 Cripto da área do morador** — M. Ver `docs/area-morador.md`, seção 10. Depende de: ID-067.
- [ ] **ID-069 Servidor: permissão, aptos, convites, membros e caixas** — G. Ver `docs/area-morador.md`, seção 10. Depende de: ID-068.
- [ ] **ID-070 Portaria: Ajustes → Moradores e publicação** — M. Ver `docs/area-morador.md`, seção 10. Depende de: ID-069, ID-059.
- [ ] **ID-071 App do morador (só consulta)** — M. Ver `docs/area-morador.md`, seção 10. Depende de: ID-070.
- [ ] **ID-072 Remover celular, mudança e troca da chave do apto** — M. Ver `docs/area-morador.md`, seção 10. Depende de: ID-071.
- [ ] **ID-073 Reabilitar aptos depois da troca de chave** — P. Ver `docs/area-morador.md`, seção 10. Depende de: ID-072.
- [ ] **ID-074 README, LGPD e aviso aos moradores** — P. Ver `docs/area-morador.md`, seção 10. Depende de: ID-071.
- [ ] **ID-075 Cobertura ampliada (opcional)** — P. Ver `docs/area-morador.md`, seção 10. Depende de: ID-070.
- [ ] **ID-076 Canal do morador para a portaria** `[futuro; v1 é só consulta]` — M. Ver `docs/area-morador.md`, seção 10. Depende de: ID-071.

## Feito
- [x] **ID-067 Situação do apto e projeção mínima (sem servidor)** — branch feature/id-067-situacao-apto (`domain/unit-projection.ts`: `projectUnit`, `shortName`, `applyBoxNames`, `formatUnitSituation`; botão "Situação do apto" em Na portaria e no Histórico, texto sem nome; ver `docs/area-morador.md`)
- [x] **ID-054 Testes: `receive-cache.test.ts` estável sob carga** — branch feature/id-054-receive-cache-estavel (PBKDF2 reduzido só no teste, volume 3000→200, prova por contagem de decifragens; teste do "refaz só o que mudou" ganhou volume para pegar cache quebrado)
- [x] **ID-053 e2e: semear volume por backup restaurado** — branch feature/id-053-semear-backup (helper e2e/seed-backup.ts; migrados historico-periodo, buscar-paradas, devolver-lote)
- [x] **ID-049 Relatório mensal para o síndico** — branch feature/id-049-relatorio-mensal (cartão em Ajustes, texto para copiar, só contagens)
- [x] **ID-052 Histórico rápido com 20 mil registros** — branch feature/id-052-historico-rapido (índice pré-computado, busca binária no período, debounce de 150 ms, teto de 500 itens no DOM)
- [x] **ID-051 Histórico: filtro por período e Mostrar mais** — branch feature/id-051-historico-periodo
- [x] **ID-050 Histórico: trilha legível e foco acessível** — branch feature/id-050-historico-acessivel
- [x] **ID-048 Corrigir apartamento confere a lista de aptos** — branch feature/id-048-corrigir-apto
- [x] **ID-040 App: rotação da chave do condomínio** — branch feature/id-040-rotacao-chave (duas fases: R′ aparece antes do envio e a cada desbloqueio; M′ só vale depois do 200; cancelar consulta o servidor)
- [x] **ID-047 Devolver em lote as encomendas paradas** — branch feature/id-047-devolver-lote (no filtro "Só paradas", seleção por encomenda ou apto, motivo de até 80 caracteres, confirmação com contagem e gravação única com `Session.closeMany`)
- [x] **ID-046 Resumo do turno para a passagem** — branch feature/id-046-resumo-turno (card "Seu turno" em Na portaria e cópia do resumo sem apto, nome nem código; início do turno só em memória; conta pelo nome do porteiro, então eventos do mesmo nome vindos do sync também entram)
- [x] **ID-045 Aviso de retirada para o morador** — branch feature/id-045-aviso-retirada (painel após "Confirmar retirada"; `NoticeActions`/`noticeLinks` recebem o tipo do aviso)
- [x] **ID-043 Retirada: conferir cada pacote lendo a etiqueta** — branch feature/id-043-conferir-retirada (regra em domain/pickup-scan; conferência só em memória)
- [x] **ID-044 Na portaria: buscar apto e ver as paradas primeiro** — branch feature/id-044-buscar-paradas (busca, ordem, filtro 7+ dias e cópia da lista de paradas sem nome nem código)
- [x] **ID-039 App: código de recuperação, aparelhos, revogação, segurança** — branch feature/id-039-recuperacao-aparelhos (entrada por código em duas etapas atômicas, tela Segurança, recadastro)
- [x] **ID-038 App: juntar dados ao parear** — branch feature/id-038-juntar-dados (entrada em duas fases: revisão só leitura e "Enviar meus dados")
- [x] **ID-041 Operação e documentação** — branch feature/id-041-operacao (Caddy, backup, `restore.sh` + `restore-journal`, guia de operação, README e CLAUDE.md)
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
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md (rev. 4, após três revisões de segurança); quebrado em ID-027 a ID-041 abaixo.

## Descartado
- [-] **ID-011 Foto do pacote na chegada** — descartado por decisão do usuário (2026-12-18): sem foto (dado pessoal na etiqueta, LGPD; backup maior).
