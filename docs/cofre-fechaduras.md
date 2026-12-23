# Cofre com fechaduras (ID-056) — requisitos para o ID-057/058

`src/crypto/locks.ts` implementa o cofre v4: várias fechaduras (uma por pessoa, números 0–99), cada uma abre o mesmo
segredo mestre M com o PIN da pessoa. O cabeçalho é assinado por uma chave de administração (âncora selada em toda
fechadura) e tem `epoch` monotônica. Detalhes do formato e limitações estão no comentário do topo de `locks.ts`.

Este item nasceu como só a camada crypto; o ID-057d (abaixo) liga o cofre v4 no app. A migração, a tela e as permissões ficam para o
ID-057 (migração + desbloqueio por número e PIN) e ID-058 (PIN por pessoa na interface), que **devem** cumprir os
requisitos abaixo, consolidados nas 4 rodadas de revisão de segurança do ID-056.

| # | Requisito |
|---|---|
| R1 | Morador **nunca** recebe fechadura deste cofre (toda fechadura abre M, ou seja, todos os dados). A área do morador usa chave própria por apto (`docs/area-morador.md`). |
| R2 | Remover alguém não corta quem sabia o PIN e guardou cabeçalho ou backup antigo. A tela de remoção oferece "Trocar a chave" (`rewrapAllLocks` com M novo + recifrar os dados), com texto explicando isso. |
| R3 | Restauração não reduz o controle de acesso: só administrador restaura, autenticado pela fechadura **atual**; mantém a lista de fechaduras atual e reimporta os dados com o M atual. Nunca recriar cofre v2 de PIN único depois da migração; recusar cabeçalho v1/v2 no IndexedDB depois de migrar. |
| R4 | PIN comum: recusar PINs óbvios (datas DDMMAA/DDMMAAAA, 112233, 121212…). Sem aviso "PIN já usado por outra pessoa". Bloqueio progressivo **global** (um contador por cofre). |
| R5 | O cabeçalho v4 e as fechaduras nunca vão para o servidor de sync nem vêm dele. |
| R6 | Toda leitura do cabeçalho passa por `isVaultHeaderV4`; gravar com conferência (`sameVaultHeaderV4`) na mesma transação. |
| R7 | Autorizar `addLock`, `removeLock`, `changeLockPin`, `grantAdmin` e `revokeAdmin` conforme o papel na interface; zerar em `finally` todo M em bytes. |
| R8 | **Obrigatório:** depois de abrir, se existem registros e nenhum decifra com o M aberto, recusar gravar e mostrar "A chave do cofre não confere. Chame o síndico." Cobre rollback, PIN antigo por hábito e M imposto. |
| R9 | Troca de chave numa **única operação atômica**: tirar quem sai (fora de `keep`), trocar o par de toda fechadura cujo PIN possa ter vazado, conferir a lista contra o registro de papéis, `rewrapAllLocks`, recifrar os dados e gravar o cabeçalho com conferência. |
| R10 | Aposentar a fechadura 0 (PIN compartilhado da migração) assim que todos tiverem fechadura própria, e sempre antes da primeira troca de M. |
| R11 | Nunca aceitar cabeçalho v4 vindo de backup ou do servidor. |
| R12 | Erro de formato e `VaultTamperedError` não contam como tentativa de PIN; `VaultTamperedError` mostra aviso de cofre alterado, não "PIN incorreto". |
| R13 | `AdminAccess` só dentro de `try/finally` com `closeAdmin`; nunca guardado na sessão. |
| R14 | Saída de administrador = `rotateAdminKey` com **PIN novo** para todos que ficam, cada pessoa digitando o próprio PIN no aparelho (o síndico nunca recebe PIN dos outros; nada é guardado; PIN errado conta no bloqueio), seguido de `rewrapAllLocks` sem quem saiu. Avisar: "Esqueça o PIN antigo. Se ele abrir o app, chame o síndico." Recusar a volta a um PIN usado antes, quando viável. |
| R15 | O aparelho guarda a maior `epoch` vista (e, com sync, o servidor também); recusar cabeçalho com epoch menor. Sem sync, vale o R8. |
| R16 | Subsíndico tem em cripto os mesmos poderes do síndico (decisão técnica do ID-056). Na interface: não troca a chave do condomínio, não guarda o código de recuperação, não remove nem rebaixa o síndico. A restrição é só de interface. |
| R17 | PIN de administração (síndico e subsíndico) com 10 dígitos ou mais, já imposto na camada crypto; a interface explica o motivo. |

## Fechadura 0: administração provisória (ID-057)

A migração (v2 para v4) cria a fechadura nº 0 com o PIN compartilhado atual. Ela nasce de **administração**, porque hoje quem sabe o PIN já manda no cofre.

- **Exceção ao R17, só para o nº 0:** vale a regra do PIN comum (6 dígitos ou mais; a camada db ainda exige 8+ com sync). Para qualquer outro número, 10 dígitos ou mais.
- **Nº 0 reservado:** `grantAdmin` e `addLock` recusam o nº 0. Depois que ele sai, não volta.
- **Invariante (em `signHeader` e `isVaultHeaderV4`):** enquanto a fechadura 0 for de administração, ela é a única fechadura do cofre. O PIN curto nunca coexiste com fechaduras de pessoas.
- **Saída (ID-058):** `promoteFromShared` é uma operação só: fechadura do síndico (10+ dígitos, nº 1 a 99) com par de assinatura NOVO (a âncora antiga deixa de valer); a fechadura 0 sai (preferível) ou fica sem administração, com PIN compartilhado novo e sem `wrappedSigning`. Mesmo M, epoch + 1. Confere o PIN atual da 0 contra a âncora. Não é `grantAdmin` + `revokeAdmin(0)`, que manteria a âncora antiga. Depois, `addAdminLock` cria os outros administradores. `changeAdminPin` não troca a âncora (só `rotateAdminKey` troca).
- **Canário e marcador (R15):** `meta['vault-epoch']` (AAD `vault-epoch:v1:<keyId>`) é obrigatório no v4 e precisa ter a mesma epoch do cabeçalho; `localStorage['pe:cofre-v4']` guarda a maior epoch vista. Divergência: `VaultKeyMismatchError`. v1/v2 com marcador ou canário: `VaultTamperedError` (R3).
- **R8 estrito (só v4):** qualquer registro que não autentica com a chave é divergência de chave. v1/v2 seguem como antes.

## Operações com M no v4 (ID-057b, ainda dormente)

Nenhum cofre v4 nasce em produção até o ID-057d; estas operações só rodam em testes.

- **`withAdmin(db, número, pin, fn)`** (`src/db/vault-admin.ts`): abre a administração por `attemptWith` (PIN errado conta no bloqueio global) e zera o M no `finally` (R13). O `AdminAccess` nunca vai para a sessão. Antes de entregar o acesso confere, como a abertura da sessão, que a epoch não está atrás do marcador local e que o canário `vault-epoch` bate com o cabeçalho (chave de dados derivada do M aberto): um cabeçalho antigo reposto, que o PIN antigo ainda abre, é recusado com `VaultKeyMismatchError` (sem contar tentativa) e nenhuma operação destrutiva roda. As chaves devolvidas por `fn` são amarradas à fechadura autenticada por um `bind` entregue só ali (não existe função solta para amarrar chaves a um número).
- **Troca de PIN da fechadura 0:** sempre `rotateAdminKey` (âncora e par novos, recusa PIN igual). Só vale quando a fechadura da sessão é a única do cofre; com outras fechaduras a troca é do síndico (ID-058).
  - **Sem sincronização:** depois `rewrapAllLocks` com M novo e recifragem. Quem protege contra um PIN antigo vazado é a troca de M: o PIN, o backup e o cabeçalho antigos passam a abrir só um M que já não cifra nada do aparelho (R8 e canário recusam). A troca de âncora, sozinha, não basta.
  - **Com sincronização:** só a fechadura muda (M igual, para os outros aparelhos) e o PIN tem 8+ dígitos. Um PIN vazado, aqui, NÃO é cortado pela troca de PIN: como o M é o do condomínio, só a troca da chave do condomínio (ID-040) o corta.
- **Renovação local e Reparar:** `rewrapAllLocks` com M novo (mantendo todas as fechaduras) mais `rekey`. Ambos recusam com troca de chave pendente, com sincronização (`sync-config`), com ativação em andamento (`pending-activation`) e com o store `sync` não vazio (o `info` dele está cifrado com o M atual e não é recifrado). A conferência roda antes do PBKDF2 e de novo dentro da fila, onde outra aba já não muda nada.
  - **Decisão consciente (Reparar com sync):** o Reparar do v4 nunca é "no lugar". Trocar M tiraria o aparelho do condomínio e reparar "no lugar" deixaria um registro corrompido sob o M antigo; por isso, com sync ligada, ele recusa ("Para reparar, este aparelho precisa sair da sincronização. Chame o síndico.").
- **R10:** toda troca de M (`withRewrap`, a troca de PIN sem sync e `restoreIntoLocked`) recusa se a fechadura 0 convive com outra fechadura (`assertCanChangeMaster`).
- **Pareamento:** `unwrapLockMasterBytes` com a fechadura da sessão. **Entrar num condomínio com dados:** `rewrapAllLocks` com o M do condomínio.
- **Corrida entre abas:** todas as gravações de troca de M conferem, dentro da fila, que o cabeçalho da sessão ainda é o que o PIN autenticou (`exclusiveFrom`); senão, "Os dados mudaram durante a operação. Tente de novo.".
- **Restauração (R3):** `restoreIntoLocked` confere o backup com o PIN dele ANTES da administração (`WrongBackupPinError`, que não conta como tentativa do aparelho), só aceita fechadura de administração (PIN errado conta) e usa SEMPRE M novo (mesmas fechaduras), na mesma transação; `lockout` é preservado (restaurar não zera as tentativas) e `vault` e `vault-epoch` são regravados. Com fechadura de pessoa (nº 1 a 99), recusa um backup que não tenha essa pessoa na equipe, para não deixar quem restaura sem poder entrar. Se havia sincronização, o aparelho sai do condomínio já com M próprio. Em aparelho vazio, `restoreBackup(..., { v4: true })` cria o v4 com a fechadura 0 e o PIN do backup (`existingPin`): é a porta de entrada da exceção do nº 0.
- **Toda gravação de cabeçalho v4** regrava o canário na mesma transação e chama `markVaultV4` depois do commit. O `rekey` do v4 recifra em bytes `audit:*`, `quarantine:*`, `prev:*`, `sync-config` e `pending-activation` (o R8 estrito os confere); um que não autentica aborta com `VaultKeyMismatchError` e nada é gravado. Só aceita cabeçalho v4 sobre v4.
- **Pendência do ID-058:** o síndico com várias fechaduras no cofre ainda não consegue trocar o PIN pela tela (a troca recusa quando a fechadura da sessão não é a única); a "troca do meu PIN" de quem tem várias fechaduras precisa de primitiva própria.

## Troca de chave do condomínio no v4 (ID-057c, ainda dormente)

- **`pending-rotation` v2** (`src/crypto/rotation.ts`): `{ v: 2, rotationId, next, sealed, postedAt? }`, com `next` = cabeçalho v4 **já assinado**. Na preparação: `withAdmin` (PIN errado conta no bloqueio; R10 conferido) e `rewrapAllLocks(h, admin, M′, keep: todas)`, que mantém as fechaduras, os números e os PINs e sobe a epoch (+1). `sealed` é cifrado com a chave de dados de M′ (AAD `pending-rotation:v2:<rotationId>`). O M′ em bytes é zerado em seguida; nada dele fica gravado sem embrulho.
- **Retomada:** `openVaultLock(next, número, pin)` com o MESMO PIN (a assinatura de `next` é conferida; adulteração é `VaultTamperedError`). Os pares das fechaduras não mudam, então não há PIN novo.
- **Adoção** (só depois de o servidor confirmar): `rekey(next)` grava `next`, recifra os dados, regrava o canário `vault-epoch` na mesma transação e chama `markVaultV4`. Recusa se o cabeçalho gravado mudou desde a preparação (conferência na própria transação), se `next.epoch` não é a epoch atual + 1 e, de novo, o R10 (`assertCanChangeMaster`).
- **Ajuste 7 (geração do registro):** o registro só vale sobre o cofre da mesma geração. `v:1` (cabeçalho v2) com cabeçalho gravado v4 é **ilegível**: vai para o fluxo de descarte (só o PIN apaga; se já foi enviado, o servidor é consultado antes: 404 descarta, 200 recusa com `RotationAppliedError`) e nunca é adotado, pois gravaria um v2 por cima do v4. O mesmo vale para `v:2` sobre cofre v1/v2. Registro malformado (formato de `next` inválido, versão desconhecida) também é ilegível. Quem decide é `readPendingRotation`.
- **Sem operação de fechadura com troca pendente:** troca de PIN e as demais operações com M recusam (`hasPendingRotation` conta mesmo o registro ilegível).
- O v2 continua exatamente como era (`v:1`, `next` v2, AAD `pending-rotation:v1:`).
- **`next` adulterado** (assinatura, `wrappedM`, verificador): na retomada vira `RotationUnreadableError` e não conta como PIN errado; o fluxo de descarte (`checkBeforeDiscard`) segue o mesmo caminho do registro quebrado, então o pendente nunca fica preso.
- **Âncora do `next`:** `readPendingRotation` e a adoção exigem que `next.locks` tenha, byte a byte, o mesmo `number`, `salt`, `iterations`, `publicKey`, `wrappedAnchor`, `wrappedPrivate` e `wrappedSigning` do cabeçalho atual. Só `wrappedM`, `keyId`, `verifier`, `epoch` e `signature` mudam. Isso amarra o `next` à âncora atual: um `next` assinado com outro par (fechadura recriada com o mesmo PIN) é ilegível e recusado.
- **Limites conhecidos:** (1) `postedAt` fica em claro no registro (herdado do v1; não é dado pessoal, só o instante do primeiro envio). (2) Não há vínculo criptográfico `next`→`base` além de epoch + 1 e das fechaduras iguais (item acima): a assinatura de `next` é conferida na abertura (`openVaultLock`), mas quem consegue gravar no IndexedDB e conhece uma chave de assinatura antiga ainda forja um `next` com as mesmas fechaduras; isso segue o limite geral da epoch descrito em `locks.ts`.

## Ativação e migração v2 → v4 (ID-057d)

O cofre v4 passou a valer em produção.

- **Cofres novos nascem v4**, na fechadura nº 0 (administração provisória): `initializeVault` (Setup), `sync-join.create` (aparelho novo num condomínio, PIN de 8+ dígitos) e `restoreBackup(..., { v4: true })` (aparelho vazio).
- **Cofres v2 migram no desbloqueio** (`migrateToLocks`, `src/db/migration.ts`): mesmo PIN, mesmo M, sem recifrar nada. Cabeçalho v4 e canário `vault-epoch` na mesma transação, conferida contra o v2 lido; o marcador `pe:cofre-v4` só depois do commit. Queda no meio: tudo v2, ou tudo v4 com canário. A migração chama `bindSharedLock` nas chaves devolvidas (a fechadura nº 0). Sem PIN digitado, ou com troca de chave pendente, fica para o próximo desbloqueio.
- **Marcador local `pe:cofre-v4`** (`localStorage`): guarda só a maior epoch v4 vista neste aparelho. Sem dado pessoal. Cabeçalho v1/v2 com o marcador (ou com `vault-epoch` gravado) é `VaultTamperedError`, sem contar tentativa; epoch do cabeçalho menor que o marcador é `VaultKeyMismatchError`. **O marcador é monotônico e o app nunca o apaga** (nem em "Apagar tudo", nem com o banco vazio): apagá-lo deixaria esvaziar o banco, abrir o app e repor um cofre antigo. Um cofre novo (Setup, entrada num condomínio, restauração em aparelho vazio) nasce na epoch `(marcador ?? 0) + 1` (`createSharedLockVault({ baseEpoch })`), nunca atrás dele, e limpa todos os stores na mesma transação (sem herdar dados de um cofre antigo). Restaurar um backup pelo caminho v2 é recusado com marcador ou `vault-epoch` gravado. A tela de PIN (`reset`) já recusa o rebaixamento, sem pedir o PIN.
- **Tela de cabeçalho alterado ou de versão desconhecida** (fase `tampered` do `App`): não pede PIN e não cai na tela fatal. Cabeçalho alterado (`tampered`): manda chamar o síndico antes de apagar, e o apagar fica atrás de "Apagar tudo e recomeçar…". Versão desconhecida (`newer`): oferece Recarregar, com o apagar em "Mais opções". Erro de cofre alterado vindo de qualquer tela (restauração, Ajustes) leva à mesma fase.
- **PIN antigo fora do formato** (menos de 6 dígitos ou não só dígitos): a migração não roda (`needs-pin-change`, sem PBKDF2) e o app avisa "Troque o PIN em Ajustes para atualizar a segurança.".
- **Restauração em aparelho vazio é a porta de entrada da exceção do nº 0.** Quem restaura um backup no aparelho vazio (Setup) ganha um cofre v4 com a fechadura 0 de administração, com o PIN do backup (6+ dígitos, sem as regras de PIN novo). Isso é intencional (o PIN já abriu o aparelho de origem), mas significa que o PIN curto da fechadura 0 volta a existir sempre que alguém apagar tudo e restaurar. O ID-058 fecha essa porta com `createLockedVault(número, PIN do síndico, { baseEpoch })` no lugar do `existingPin`; `promoteFromShared` cobre os cofres que já nasceram com a 0.
- **Restauração na tela bloqueada** com cofre v4 pede o PIN atual do aparelho (administração, R3). Sem ele, o caminho é "Apagar tudo e recomeçar" e restaurar no aparelho vazio.
- **Nunca voltar a uma versão do app abaixo do 057a–c depois do 057d.** Um app mais antigo não conhece o cabeçalho v4: leria `version: 4` como desconhecido ("Recarregue") e, pior, o código antigo poderia gravar v2 por cima. O marcador `pe:cofre-v4` e o canário recusam v2 num aparelho que já foi v4 (R3), `DB_VERSION = 5` derruba abas antigas abertas, e o service worker novo assume a página. Reverter um deploy depois do 057d deixa os aparelhos migrados inutilizáveis até a versão voltar: faça correção para a frente, nunca reversão.
