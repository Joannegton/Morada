# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [ ] **ID-004 Lembrete de backup semanal** — os dados só existem naquele celular. Se ele quebrar ou for roubado, perde-se tudo. O README pede backup toda semana, mas o app não lembra nem mostra quando foi o último. Critérios de aceite: (1) `Settings` ganha `lastBackupAt` (opcional, cifrado junto com os demais ajustes), gravado quando "Baixar backup" termina sem erro; (2) Ajustes mostra "Último backup: dd/mm/aaaa" ou "Nenhum backup feito"; (3) se passaram mais de 7 dias (ou nunca houve backup e existe pelo menos 1 encomenda), a aba "Na portaria" mostra uma faixa discreta "Faça o backup semanal" com um botão que leva a Ajustes; (4) a regra "precisa lembrar?" é uma função pura em `src/domain/`, com teste; (5) typecheck, test e e2e passam. Esforço: P
- [ ] **ID-025 Recebimento rápido com muitos registros** — (manutenção, BAIXA; levantado no ID-024) para checar etiqueta duplicada entre abas, receive decifra todas as encomendas do banco a cada recebimento; com milhares de registros pode pesar em celular fraco. Critérios: (1) cache de registros decifrados por id+iv (só refaz a decifragem do que mudou); (2) a checagem de duplicidade continua valendo entre abas (teste do ID-024 segue passando); (3) teste de desempenho simples com 3 000 registros abaixo de um limite razoável; (4) typecheck, test e e2e passam. Esforço: P
- [ ] **ID-009 Lista de apartamentos válidos do condomínio** — com pressa, o porteiro digita "3020" em vez de "302", e o morador nunca é avisado. A lista guarda só números de bloco e apto, nenhum dado de morador. Critérios de aceite: (1) em Ajustes, o síndico cola a lista de aptos (um por linha, com bloco opcional "A-101"), normalizada com `normalizeUnit`/`normalizeBlock` e guardada cifrada em `Settings`; (2) com a lista preenchida, ao salvar um recebimento com apto fora dela, o app pede confirmação "Apto X não está na lista. Salvar mesmo assim?"; (3) sem lista, nada muda; (4) parser e checagem são funções puras com testes (linhas vazias, duplicadas, lixo); (5) limite de 2.000 aptos. Esforço: M
- [ ] **ID-011 [precisa de decisão] Foto do pacote na chegada (prova de avaria)** — ajudaria em disputas sobre pacote danificado, mas a foto da etiqueta mostra nome e endereço do morador (dado pessoal novo) e ocupa muito espaço no aparelho e nos backups. Decisões necessárias: o síndico aceita guardar essa imagem? A foto é opcional, só para avaria? Qual o tamanho máximo e a retenção? Critérios de aceite, se aprovado: (1) foto opcional, comprimida (máx. ~150 KB), cifrada como as assinaturas e apagada junto com o registro pela retenção; (2) entra no backup cifrado; (3) o aviso de LGPD no README é atualizado. Esforço: M (depois da decisão)
- [ ] **ID-012 [precisa de decisão] Sincronizar entre aparelhos da portaria** — vários celulares por turno hoje não compartilham dados. Exige servidor com autenticação (ex.: Supabase com RLS), o que quebra o princípio "dados só no aparelho" e muda o modelo de ameaça e de LGPD. Decisões necessárias: aceitar backend? Quem hospeda e paga? Os dados vão cifrados ponta a ponta? Se aprovado, este item precisa ser quebrado em vários PRs (desenho de arquitetura, autenticação, sincronização, resolução de conflitos). Esforço: G (quebrar antes de executar)

## Feito
- [x] **ID-008 Desfazer o último recebimento (10 s no painel de registro)** — branch feature/id-008-desfazer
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
