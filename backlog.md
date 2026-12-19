# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md; quebrado em ID-027 a ID-040 abaixo.
<!-- Itens da sincronização (ordem do desenho) -->
- [ ] **ID-027 Esqueleto do servidor** (P). Inclui:
  - pasta `server/` com `package.json` próprio, `node:http` e `GET /healthz`;
  - adaptador de banco (pg e PGlite);
  - runner de migrations com `0001_init.sql` (esquema completo de 4.1);
  - compose com `db` e `api`, tsconfig e job de CI.

  *Aceite:* `npm test` em `server/` passa no Windows sem Docker. `docker compose up` sobe e `/healthz` responde 200. As migrations são idempotentes. O app não muda.
- [ ] **ID-028 Merge e formatos puros no domínio** (M). `merge.ts`, `duplicates.ts`, `sync-envelope.ts` (parse), `recovery-code.ts`, `pairing-qr.ts` e o campo `extraSignatureIds`.

  *Aceite:* testes de propriedade (comutativa, associativa, idempotente, monotônica). Casos cobertos: entregue × cancelado, dois entregues, aguardando × desfeito, apto alterado × entregue, telefone removido × editado. Os parsers rejeitam entrada grande ou malformada. Nenhuma tela muda.
- [ ] **ID-029 Primitivas de cripto da sincronização** (M). `keys.ts` e `envelope.ts`.

  *Aceite:* vetores de teste fixos. Envelope com AAD de outro condomínio ou de outro rid falha. Os tamanhos caem nas faixas. As chaves derivadas são não extraíveis.
- [ ] **ID-030 Cofre v2 com chave mestra e migração** (G). Inclui:
  - cabeçalho v2;
  - migração preguiçosa e atômica no desbloqueio;
  - `changePin(currentPin, newPin)` que só reembrulha M;
  - conferência v2 entre abas.

  *Aceite:* um banco v1 com encomendas, assinaturas, telefones e ajustes migra sem perda. Uma falha simulada no meio deixa o v1 intacto. A troca de PIN não recifra registros (os IVs ficam iguais). Outra aba bloqueia. Os e2e existentes passam.
- [ ] **ID-031 Backup v3** (M). Exporta o cabeçalho v2 e restaura v1, v2 e v3.

  *Aceite:* round-trip do v3. Fixtures v1 e v2 restauram e migram. Um backup adulterado não apaga nada. O backup não contém `sync` nem `sync-config` (teste).
- [ ] **ID-032 Servidor: cadastro, aparelhos, rate limit, CORS** (M). Inclui:
  - CLI `enroll` e `POST /v1/condos`;
  - autenticação por hash do token;
  - rotas de `devices`;
  - limites de corpo, rate limit, CORS e logs sem IP.

  *Aceite:* o código de cadastro é de uso único e expira. Token revogado recebe 403. Outra origem é recusada pelo CORS. 429 vem com `Retry-After`. Um teste confirma que o log não tem token nem IP.
- [ ] **ID-033 Servidor: push e pull** (M). Inclui:
  - rev por condomínio com `FOR UPDATE` e conflitos;
  - tombstones, `gc_rev` e job diário;
  - resposta 410, cotas e `X-Key-Id`.

  *Aceite:* com PGlite, push, pull, conflito, paginação e 410 funcionam. No job com Docker, dois pushes concorrentes não deixam buraco nem rev repetida, e um pull concorrente não perde mudanças.
- [ ] **ID-034 App: origem da API, CSP, transporte, IndexedDB v3** (M). Inclui:
  - `VITE_SYNC_ORIGIN` validada;
  - `connect-src` e `_headers` gerados;
  - `sync-transport.ts`;
  - store `sync` e `sync-config` cifrado.

  *Aceite:* sem a variável, a CSP e o `_headers` ficam byte a byte iguais aos de hoje. Com ela, só aquela origem é liberada. A migração v2 → v3 preserva os dados. Uma resposta malformada é rejeitada antes de qualquer decifragem.
- [ ] **ID-035 App: motor de sincronização e ativação no primeiro aparelho** (G). Inclui:
  - marcação de `dirty`, push, pull, merge e reconciliação;
  - trava `portaria-sync` e mensagem `data-changed`;
  - gatilhos, recuo e indicador de status;
  - card com **Ativar** (código de cadastro + push inicial);
  - expurgo enviando tombstones;
  - restauração de backup desligando a sincronização.

  *Aceite:* com um servidor falso em memória, dois aparelhos convergem depois de edições offline cruzadas, o tombstone propaga e o 410 reconcilia. Um e2e com dois contextos roda contra a API sobre PGlite. Sem rede, o app grava e envia quando a conexão volta. Sem configuração, nenhuma requisição sai (teste).
- [ ] **ID-036 App: pareamento por QR** (G). Inclui:
  - QR mostrado no aparelho autorizado, com o gerador carregado sob demanda;
  - leitura do QR na primeira tela e claim;
  - PIN próprio do aparelho novo e pull inicial;
  - por enquanto, exige aparelho vazio.

  *Aceite:* e2e com dois contextos (o QR é passado como texto). QR expirado ou já usado mostra mensagem clara. QR de outro host é recusado. O gerador de QR não entra no bundle inicial (conferido no build).
- [ ] **ID-037 App: juntar dados de um aparelho em uso ao parear** (M). Recifra os registros locais para o M do condomínio, envia, sinaliza etiquetas repetidas e oferece "Cancelar a repetida".

  *Aceite:* dois aparelhos com dados independentes terminam com a união dos dois. Pendentes com o mesmo código aparecem no aviso. Telefones do mesmo apto se resolvem por LWW.
- [ ] **ID-038 App: código de recuperação, aparelhos e revogação** (M). Inclui:
  - gerar, mostrar e imprimir o código, e entrar com ele;
  - lista de aparelhos e remoção;
  - tratamento do `403 revoked`: desliga a sincronização e mantém os dados.

  *Aceite:* um código novo invalida o anterior. O aparelho revogado para de sincronizar e mantém os dados. Um código com dígito errado é recusado localmente.
- [ ] **ID-039 Operação e documentação** (M). Inclui:
  - Caddy no compose e serviço de `pg_dump` com rotação;
  - guia de exposição (domínio + Let's Encrypt; Cloudflare Tunnel como alternativa);
  - teste de restauração do Postgres;
  - README (segurança e LGPD);
  - **proposta de nova redação do `CLAUDE.md`**, que só entra com o aval do usuário: "servidor próprio com cifragem de ponta a ponta permitido; sem terceiros", mais a regra do M transitório.

  *Aceite:* o guia leva do zero a `https://api.<dominio>/healthz` respondendo. O dump restaura numa instância limpa. O README descreve o que o servidor vê.
- [ ] **ID-040 Rotação da chave mestra após revogação** (G) — depois da v1.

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
