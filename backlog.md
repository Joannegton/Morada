# Backlog

Mantido pelo agente `produto`. Você pode editar à vontade: reordenar, apagar ou marcar itens com `[precisa de decisão]` para o pipeline pular.

## A fazer
- [x] **ID-012 Sincronizar entre aparelhos** — decidido (2026-12-18): Postgres + backend próprio no servidor caseiro do usuário, cifrado ponta a ponta; desenho em docs/arquitetura-sync.md (rev. 2, após revisão de segurança); quebrado em ID-027 a ID-041 abaixo.
<!-- Itens da sincronização (ordem do desenho, seção 8 de docs/arquitetura-sync.md) -->
- [ ] **ID-027 Esqueleto do servidor** (P). Inclui: `server/`, `node:http`, `/healthz`, adaptadores para pg e PGlite, runner de migrations e `0001_init.sql` (esquema de 4.1, **com `condos.epoch`**, `devices.pending`, `security_events`), compose com `db`+`api` e CI.
  *Aceite:*
  - testes com PGlite passam no Windows sem Docker;
  - `docker compose up` responde 200 em `/healthz`;
  - migrations idempotentes;
  - o app não muda.
- [ ] **ID-028 Regras puras de sincronização no domínio** (M). Inclui: `merge.ts`, `sync-rules.ts`, `sync-envelope.ts`, `recovery-code.ts`, `pairing-qr.ts`, `pairing-confirm.ts`, `duplicates.ts` e o campo `extraSignatureIds`.
  *Aceite:*
  - propriedades comutativa, associativa, idempotente e monotônica;
  - **"servidor reenvia versão antiga de pkg, contato ou ajustes → o merge mantém a nova"**;
  - assinatura imutável (primeira vence, divergente é suspeita);
  - `applyTombstone` respeita o piso de 30 dias;
  - recusa de data mais de 24 h no futuro;
  - piso e carência de retenção;
  - `reconcile` só apaga o que já expirou;
  - envelope rejeita id que não é UUID v4.
- [ ] **ID-029 Primitivas de cripto** (M). Inclui: `keys.ts`, `envelope.ts` (tombstone com tamanho fixo de 540 B), `unwrapKey` para HKDF e `backup-key.ts`.
  *Aceite:*
  - vetores fixos;
  - AAD trocada (condomínio, rid, papel) falha;
  - faixas de tamanho;
  - chaves derivadas não extraíveis;
  - `unwrapKey` com PIN errado falha.
- [ ] **ID-030 Cofre v2 + IndexedDB v3 + migração** (G). Inclui: cabeçalho v2, `DB_VERSION=3` com o store `sync`, migração no desbloqueio, `changePin(currentPin,newPin)` que só reembrulha, `assertVaultCurrent` comparando bytes.
  *Aceite:*
  - banco v1 completo migra sem perda;
  - falha simulada deixa o v1 intacto;
  - **aba com código antigo não grava nem conta tentativa errada depois da migração**;
  - telefones ilegíveis são descartados com aviso;
  - **registro corrompido não faz a migração rodar a cada desbloqueio** (fica a marca e aparece "Reparar");
  - troca de PIN não muda os IVs;
  - outra aba detecta a troca de PIN pela comparação de bytes;
  - os e2e existentes passam.
- [ ] **ID-031 Backup v3 com chave de backup** (M). BK aleatória embrulhada pelo PIN, sem M. Restaurar v1, v2 ou v3 gera M novo.
  *Aceite:*
  - round-trip;
  - **o arquivo não contém M**: com o PIN do backup só se abre o próprio backup, e nenhum campo deriva do `keyId` do cofre;
  - fixtures v1 e v2 restauram;
  - adulteração não apaga nada;
  - **a restauração limpa `sync` e `sync-config`**.
- [ ] **ID-032 Servidor: cadastro, autenticação, aparelhos, limites** (M). Inclui: CLI `enroll`, `POST /v1/condos` com `tokenHash`, autenticação por hash, rotas de `devices`, limite de 2 revogações por dia, `security_events`, rate limit por IP (/64 no IPv6, `TRUST_PROXY`) sem limite global, CORS, cabeçalhos de segurança, logs sem IP.
  *Aceite:*
  - código de cadastro de uso único e com expiração;
  - 401 e 403 corretos;
  - terceira revogação do dia dá `429 revoke_limit`;
  - CORS recusa outra origem;
  - cabeçalhos `no-store`, `nosniff` e CSP presentes;
  - teste de que o log não contém IP nem token;
  - duas faixas /64 diferentes têm baldes independentes.
- [ ] **ID-033 Servidor: push, pull e epoch** (M). Inclui: rev por condomínio com `FOR UPDATE`, `conflict` também quando `baseRev` está acima da rev atual, tombstone só com 540 bytes, GC e `gc_rev`, 410, cotas, `X-Key-Id`, `epoch` e `head` em toda resposta, `restore.sh` trocando o epoch.
  *Aceite:*
  - PGlite: push, pull, conflito, paginação e 410;
  - `baseRev` acima da atual não dá 400;
  - deleted com tamanho errado dá 400;
  - Docker: pushes concorrentes sem buraco na sequência;
  - restaurar um dump muda o epoch.
- [ ] **ID-034 Servidor: pareamento em duas etapas, recuperação e rotação** (M). Inclui: pairings (criar, claim atômico, status, confirm, reject, result), recuperação (criar, trocar exigindo o código atual, claim que consome o código, revogação por código), `recovery_reset_device`, `POST /v1/rotation` e eventos.
  *Aceite:*
  - **dois claims simultâneos: só um vence** (Docker);
  - `result` só depois do `confirm`, e uma única vez;
  - `reject` revoga o pendente;
  - token sozinho não troca o código;
  - código usado deixa de valer;
  - revogação por código ignora o limite diário;
  - rotação troca epoch e `key_id`, revoga os outros aparelhos e apaga o código;
  - todo fluxo gera `security_events`.
- [ ] **ID-035 App: origem da API, CSP e transporte** (M). Inclui: validação de `VITE_SYNC_ORIGIN`, `connect-src` e `_headers` gerados, `sync-transport.ts` com `redirect:'error'` e `AbortController`, `sync-config` cifrada.
  *Aceite:*
  - sem a variável, CSP e `_headers` ficam idênticos aos de hoje;
  - origens inválidas (http, caminho, curinga, `;`, aspas, usuário e senha) quebram o build;
  - resposta malformada é rejeitada antes de decifrar;
  - **bloquear o app aborta as requisições pendentes e respostas tardias não são aplicadas**.
- [ ] **ID-036 App: motor de sincronização + ativação** (G). Inclui: `dirty`, push, pull com **merge sempre**, resync por epoch, `head` ou 410 com reconciliação C2, tombstone com piso, recusa de data futura, carência de retenção, suspeitos, trava entre abas, `data-changed`, **Ativar** (PIN 8+ e aviso), tombstones do expurgo, limpeza de `sync`, indicador de status.
  *Aceite:*
  - servidor falso: dois aparelhos convergem;
  - **servidor reenvia blob antigo → o aparelho não regride e corrige o servidor**;
  - **resposta 401, 403 ou 410, ou ausência no servidor, não apaga dado no prazo**;
  - **epoch novo ou `head` abaixo do cursor dispara resync e reenvio**;
  - tombstone de encomenda pendente ou baixada há menos de 30 dias é ignorado;
  - **Apagar tudo e Sair limpam `sync`**;
  - e2e com dois contextos contra a API sobre PGlite;
  - offline grava e envia depois;
  - sem configuração, nenhuma requisição.
- [ ] **ID-037 App: pareamento em duas etapas** (G). Inclui: QR com gerador carregado sob demanda, claim, código de 6 dígitos nos dois aparelhos, **Confirmar** e **Não fui eu**, conferência de `condoId` e `apiOrigin` dentro do blob, PIN 8+, rótulo com AAD `device-label`, aparelho vazio.
  *Aceite:*
  - e2e com dois contextos;
  - QR expirado, usado ou de outro host é recusado;
  - "Não fui eu" revoga;
  - blob com `apiOrigin` diferente é recusado;
  - gerador fora do bundle inicial.
- [ ] **ID-038 App: juntar dados ao parear** (M). Recifra os dados locais para o M do condomínio, envia, avisa de etiquetas repetidas. Serve também para reparear depois de restaurar um backup ou de uma rotação.
  *Aceite:*
  - dois aparelhos com dados independentes terminam com a união;
  - duplicatas aparecem no aviso;
  - contatos se resolvem por LWW.
- [ ] **ID-039 App: código de recuperação, aparelhos, revogação, segurança** (M). Inclui: gerar, trocar (pede o código atual) e imprimir o código; entrar com o código (que o consome e obriga a gerar outro); lista de aparelhos; remover (limite diário, sem limite com o código); tela **Segurança** com os eventos do servidor e os cifrados; 401 e 403 desligam a sincronização mantendo os dados.
  *Aceite:*
  - troca sem o código atual é recusada;
  - depois de usar o código, o app exige um novo;
  - aparelho revogado mantém os dados e limpa `sync`;
  - evento do servidor sem par cifrado aparece destacado.
- [ ] **ID-040 App: rotação da chave do condomínio** (G). Inclui: **Trocar a chave do condomínio** (M′, recifrar, `POST /v1/rotation`, reenviar tudo, novo código obrigatório) e, nos outros aparelhos, a tela "pareie de novo", que mantém os dados.
  *Aceite:*
  - depois da rotação, um aparelho revogado com o M antigo não decifra nenhum blob novo;
  - os outros aparelhos repareiam e não perdem mudanças locais;
  - falha no meio do reenvio é retomada.
- [ ] **ID-041 Operação e documentação** (M). Inclui: Caddy, backup com `0700`/`0600` e rotação, `restore.sh` com troca de epoch, Postgres sem logs com IP, imagens fixadas por digest, guia de exposição (Let's Encrypt; Cloudflare Tunnel com `TRUST_PROXY=cloudflare`), README (2.4 e 2.7: aviso aos moradores com MVCC, WAL e dumps; controlador = condomínio), nova redação do CLAUDE.md (3.1).
  *Aceite:*
  - o guia leva do zero até `/healthz` verde;
  - restaurar o dump numa instância limpa troca o epoch e os aparelhos reenviam;
  - permissões conferidas;
  - README e CLAUDE.md atualizados.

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
