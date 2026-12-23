# Cofre com fechaduras (ID-056) — requisitos para o ID-057/058

`src/crypto/locks.ts` implementa o cofre v4: várias fechaduras (uma por pessoa, números 0–99), cada uma abre o mesmo
segredo mestre M com o PIN da pessoa. O cabeçalho é assinado por uma chave de administração (âncora selada em toda
fechadura) e tem `epoch` monotônica. Detalhes do formato e limitações estão no comentário do topo de `locks.ts`.

Este item é só a camada crypto: nada do app usa o cofre v4 ainda. A migração, a tela e as permissões ficam para o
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
- **Saída (ID-058):** a promoção do síndico é uma operação só: fechadura do síndico (10+ dígitos) mais `rotateAdminKey`; a fechadura 0 sai (preferível) ou fica sem administração com PIN compartilhado novo. Nunca `revokeAdmin(0)` sozinho.
- **Canário e marcador (R15):** `meta['vault-epoch']` (AAD `vault-epoch:v1:<keyId>`) é obrigatório no v4 e precisa ter a mesma epoch do cabeçalho; `localStorage['pe:cofre-v4']` guarda a maior epoch vista. Divergência: `VaultKeyMismatchError`. v1/v2 com marcador ou canário: `VaultTamperedError` (R3).
- **R8 estrito (só v4):** qualquer registro que não autentica com a chave é divergência de chave. v1/v2 seguem como antes.
