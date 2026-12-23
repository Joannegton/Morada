> **Superado pela decisão de 2026-12-23 (servidor central; `docs/arquitetura-servidor-central.md`): a área do morador passa a ser servida pelo servidor, com escopo pelo apto da sessão; as chaves por apto (K_u) e o cartão cifrado deixam de ser necessários. Vale só para o código legado até a remoção.**

# Área do morador (ID-066)

Status: desenho **rev. 3** (2026-12-22). **Aprovado pela segurança (rev. 2 + N1–N9).** A rev. 2 tratou a primeira revisão (3 altos, 6 médios, 7 baixos); a rev. 3 tratou as condições N1–N9 da segunda. Rastreio na seção 13. Nenhum código implementado.
Base: branch `feature/id-055-equipe` (commit `abb6e4f`), `docs/arquitetura-sync.md` rev. 4 com as seções 10.5 a 10.10.
Referências como "3.5" ou "2.6" apontam para `docs/arquitetura-sync.md`.

## 0. Resumo

- O morador recebe uma **chave do apartamento K_u** (aleatória, 256 bits, com geração `g`). **Nunca recebe M.** K_u é aditiva: a cifra do condomínio não muda.
- Os aparelhos da portaria publicam, para cada apto habilitado, uma **caixa do apto**. É um único blob, cifrado com K_u e **assinado** pela chave de assinatura do condomínio (ECDSA P-256), com tamanho por faixa. Leva a **projeção mínima**: situação, datas, transportadora, final do código e o **nome abreviado** da etiqueta ("Ana S.").
- A publicação acontece em **janelas fixas de 15 min** e sempre leva **caixas de cobertura**.
- O servidor guarda a caixa sob um identificador opaco (`tag`). Ele não lê nada, mas **o operador consegue, com esforço, ligar `tag` a apto e estimar o volume**. A seção 6 trata isso com honestidade.
- O morador entra por um **convite de uso único**. O convite vale 30 min quando é presencial e 24 h quando é a distância. Só é aceito depois que um aparelho com **permissão de moradores** (`units_admin`, conferida pelo servidor) **digita o código de 6 dígitos** do celular do morador.
- **Revogar** um morador troca K_u. Os celulares que ficam recebem a chave nova por envelope ECDH assinado. Uma lista `revoked` que só cresce, sincronizada sob M, impede que um cartão antigo devolva a chave a quem saiu.
- **Trocar a chave do condomínio (M)** apaga os aptos habilitados e revoga todos os moradores. Cada morador pede convite novo. A rotação nunca fica impedida.
- **Sem servidor, nada muda.** A área só existe em build com `VITE_SYNC_ORIGIN`, com sincronização ligada e depois de o síndico habilitar algum apto.

## 1. Restrições e o que já existe

- Hoje todo aparelho pareado tem M e lê tudo. Isso continua igual: a portaria vê tudo e guarda K_u sob M (2.1).
- O texto atual do ID-066 descarta "chave por apartamento (reescrever a cifra do condomínio)". Este desenho **não reescreve** a cifra: K_u é uma segunda cópia, mínima, só da projeção. Registros, merge, backup v3 e cofre da portaria não mudam. Texto proposto para o backlog na seção 8.3.
- O servidor (2.1) é honesto mas curioso e pode ser comprometido. A API não tem rede de saída (10.8). A CSP já libera a origem da API. O service worker não intercepta `/v1/`.
- Os papéis do lote 055–065 são de interface. Por isso, **a permissão de moradores precisa ser conferida pelo servidor** (`units_admin`, seção 3.0), e não só pela tela.
- O parse do envelope de sincronização é estrito (`onlyKeys` e `KINDS`). O registro novo `unit-gen` (2.3) é um `kind` novo, e um aparelho com versão antiga o conta como "suspeito" sem quebrar. Por isso a tela de habilitar avisa: "Atualize o app em todos os aparelhos da portaria antes de habilitar".
- **N5:** a partir do ID-070, um `kind` desconhecido que decifra e tem `rid` válido vai para um contador próprio ("N registros de uma versão mais nova. Atualize o app"), **não** para o de suspeitos. Isso vale para os próximos `kind`s, não para aparelhos já instalados com a versão de hoje. Opcional no ID-069: o aparelho informa a versão do app em `PUT /v1/devices/me {appVersion}`, e o servidor recusa `POST /v1/units` (`409 devices_outdated`) enquanto houver aparelho ativo com versão anterior à do ID-070.

## 2. Chaves, projeção e publicação

### 2.1 Hierarquia

```
Portaria
  M ──HKDF "pe:unit-wrap:v1"──> Kw (AES-GCM, não extraível)                         [novo em deriveUseKeys]
  Kw embrulha:
   • o cartão do apto (no servidor, texto claro com enchimento fixo de 16 KiB):
       card = AES-GCM(Kw, {v, label:"BLOCO|APTO", tag, gen, ku, names:bool,
                           members:[{id, pkh, since, by}], revoked:[{pkh, on}]},
                      AAD "unit-card:v1:<condoId>:<keyId hex>:<tag hex>")
   • a chave privada de assinatura Ks (ECDSA P-256, pkcs8), uma por condomínio:
       sign = AES-GCM(Kw, {pkcs8(Ks), ksPub raw 65 B}, AAD "unit-sign:v1:<condoId>:<keyId hex>")
       a pública também vai em claro (unit_sign_pub), mas só vale a de dentro (N1, 2.4)

Apto
  K_u^g (32 bytes aleatórios, sorteados a cada geração; nunca derivados da anterior)
    ├─HKDF "pe:unit-box:v1" ─> chave da caixa (AES-GCM)
    └─HKDF "pe:unit-pid:v1" ─> chave de ids da projeção (HMAC)

Morador (aparelho)
  PIN ──PBKDF2 600k──> KEK ──embrulha──> segredo local L (cofre próprio, formato v2)
  L ──> chave de dados local: token, memberId, privada ECDH do membro, K_u atual, Ks_pub fixada, cache
```

- **K_u sorteada a cada geração.** Uma K_u vazada não revela a seguinte, e trocar K_u não depende de M.
- **Por que o cartão fica no servidor:** a troca de geração precisa de um árbitro atômico (`FOR UPDATE`, `baseGen`, `card_rev`). O cartão é opaco para o servidor.
- **`members`** é a lista **autenticada** (por M) de quem foi confirmado. `pkh` são os 16 primeiros bytes do SHA-256 da chave pública, e `by` é o aparelho que confirmou. A portaria só entrega K_u a quem está em `members` e **não** está em `revoked` (2.3).
- **`names`:** o síndico pode desligar os nomes de um apto (canal de correção da LGPD, seção 7).
- **Enchimento fixo** (B5): o cartão sempre tem 16 KiB de texto claro (16412 B cifrado), e o envelope (2.4) sempre 512 B. O servidor não aprende o número de membros nem o de revogados pelo tamanho.
- **Ks** é criada quando o primeiro apto é habilitado e vale enquanto M valer. A troca de M a apaga junto com os aptos (3.6).

**Tetos do cartão:** até **16 membros** (6 ativos mais os pendentes). No pior caso exato (400 revogados, 16 membros, rótulo de 21 caracteres e `gen` máxima) o cartão ainda cabe nos 16 KiB, e há teste para isso. Passar de 16 membros dá `UnitFormatError`. `sign` fica com a AAD `unit-sign:v1:<condoId>:<keyId hex>`, como acima.

**Formato do `revoked` no cartão e constantes de tamanho (ID-068, para o ID-069).** No cartão cifrado, `revoked` é um único campo base64url com 20 B por entrada: `pkh` (16 B) + `on` (u32 BE, minutos desde o epoch); teto de 400 entradas (~10,7 KB). `members` segue em JSON. A comparação de `pkh` e o `unit-gen` usam os mesmos 16 B. Tamanhos fixos: cartão 16412 B (16384 + 28); caixa 2076, 4124, 8220 ou 16412 B; envelope 605 B (65 + 512 + 28); assinatura 64 B; ctx 193 B; mensagem da caixa 79 B; mensagem da entrega 225 B; `sign` até 512 B.

### 2.2 Projeção mínima (o que entra na caixa)

```
{ v:1, label:"A|101", gen, asOf, retentionDays, names,
  items: [{ p, st, rcv, cls?, car, end?, nome?, nomePendente? }],
  gone:  [{ p, at }] }
datas (asOf, rcv, cls, at): inteiros, em minutos desde o epoch UTC (sem string ISO)
assinatura = ECDSA-P256-SHA256(Ks, "unit-box:v1" ‖ condoId(16 B) ‖ tag(16 B) ‖ gen(u32 BE) ‖ SHA-256(blob cifrado))
             (codificação fixa, sem separadores: N7, 2.4)
```

| Campo | Conteúdo |
|---|---|
| `p` | 16 bytes de HMAC(chave de ids da projeção, id da encomenda), base64url. Não expõe o UUID do condomínio e muda de um apto para outro. |
| `st` | `aguardando` \| `entregue` \| `devolvido` \| `cancelado` |
| `rcv`, `cls` | chegada e baixa: **inteiros, em minutos desde o epoch UTC** (ex.: `29965687`), sem string ISO. Data inválida na origem não derruba a projeção: chegada inválida pula o item, baixa inválida deixa o item sem `cls` |
| `car` | `mercado_livre` \| `correios` \| `outra` |
| `end` | final do código (`[A-Za-z0-9-_.]`) com `min(4, ⌊n/2⌋)` caracteres, onde `n` é o tamanho do código; **omitido** quando `n ≤ 4`, para um código curto nunca sair inteiro (ex.: `ABCDEFGH` → `EFGH`; `ABCDE` → `DE`; `ABCD` → sem `end`) |
| `nome` | **nome abreviado** da etiqueta (D1 e M4), só com `names: true` e nas regras de 2.2.1 |
| `nomePendente` | `true` quando o item tem nome, mas a janela de 15 min ainda não venceu (N2a) |
| `names` | o mesmo valor do cartão e do `unit-gen`; vai assinado junto com a caixa (N2b) |
| `gone` | itens que saíram deste apto (apto corrigido), só `{p, at}` (`at` em minutos), guardados por até 90 dias. Um mesmo `p` aparece uma vez, com o `at` mais recente |
| `asOf` | momento da projeção, em minutos desde o epoch. Calculado na projeção, e é o que decide qual caixa vence (`applyBoxNames`: `asOf` igual ainda aplica; `asOf` que não é inteiro seguro é ignorado e o cache fica como está) |

**Nunca entram:** quem retirou (`pickedUpBy`), assinatura, `closedReason`, porteiro, trilha de eventos, telefones, outro apto, `extraSignatureIds`, código inteiro e nome completo.

#### 2.2.1 Nome abreviado: regras de minimização

- **Abreviação** (`shortName` no domínio, pura): o texto passa por `cleanText`. Fica o primeiro termo, até 12 caracteres, mais a inicial do último termo com ponto: "Ana Souza Lima" vira "Ana L."; "ana" vira "Ana"; vazio fica sem campo. Teto de 16 caracteres. Termos que não são letras (números, CPF digitado por engano, `@`) são descartados antes.
- **De quem é o nome:** do destinatário escrito pelo remetente. Em geral é o próprio morador ou alguém do apto. Às vezes é um parente, um ex-morador ou um nome errado, ou seja, um **terceiro**.
- **Quem vê:** só os celulares confirmados **daquele apto** (até 6). O nome não vai para outro apto, nem em claro para o servidor, nem para o texto copiável do ID-067.
- **Sem nome:**
  - encomenda **cancelada** (em geral foi registro errado);
  - item em `gone` (apto corrigido): o apto errado recebe só `{p, at}`, sem nome, código ou transportadora, e o celular **apaga o item do cache**, mostrando só "Um registro foi corrigido pela portaria";
  - apto com `names: false`.
- **Janela de correção** (junto com as janelas fixas de 2.5): o nome só entra na caixa na **primeira janela que começa 15 min ou mais depois da chegada**, ou na baixa. Na prática, ele aparece entre 15 e 30 min depois do registro. Até lá, o item vai com o marcador explícito **`nomePendente: true`** e sem `nome` (N2a).
- **O nome não é monotônico (N2a).** No celular do morador, o nome de cada item vem **da caixa de maior `asOf`**. Se essa caixa traz o item sem `nome`, o celular **apaga** o nome do cache. Isso cobre cancelamento, correção e `names: false`. A situação continua monotônica; o nome, não.
- **`names: false` (N2b):** quando a caixa assinada traz `names: false`, o celular apaga **todos** os nomes do cache e para de mostrá-los. Quem muda `names` é só um aparelho com `units_admin` (3.0). O valor fica no cartão e no `unit-gen` sincronizado, com um contador que só sobe (N2c, 2.3), e a troca automática de geração copia de lá.
- **Limite honesto:** essa janela é **fraca**. Ela só pega o erro percebido na hora. Uma correção feita uma hora depois já mostrou o nome abreviado ao apto errado. O `gone` apaga esse nome nos celulares que sincronizarem depois, mas um celular revogado ou parado fica com a cópia. A abreviação reduz o dano.

**Janela e faixas:** todas as pendentes, mais as baixadas nos últimos 60 dias, até 120 itens. Faixas de texto claro de 2, 4, 8 e 16 KiB (cifrado: +28 B).

**Tamanho medido** (JSON da projeção, com `p` de 22 caracteres como o HMAC de 16 B em base64url): cabeçalho vazio ~110 B; **~110 a 120 B por item** com nome ("Ana S.", código de 14 a 20 caracteres); `gone` ~40 B por entrada. Medido com 120 itens de nome longo ("Maximiliano B.") e código longo: ~14 KB, ou seja, **os 120 itens cabem em 16 KiB** (16 384 B) com folga de ~2 KiB, e uma caixa de ~15 itens fica em 2 KiB. Se passar do limite, saem primeiro as baixadas mais antigas; pendentes nunca saem.

**Estouro (`overflow`):** só as pendentes e o `gone` podem passar de 16 KiB (muitas pendentes mais muitas correções). A projeção não corta pendentes nem `gone`: devolve `overflow: true` e quem publica (ID-068) decide, por exemplo dividir, recusar ou avisar. Nunca se publica uma caixa maior que a faixa.

**Integridade:** AES-GCM com AAD `unit-box:v1:<condoId>:<tag hex>:<gen>` **e** assinatura Ks (M2). O morador só aceita uma caixa que:
- tenha assinatura válida com a `Ks_pub` fixada na entrada;
- tenha `gen` igual à dele;
- tenha `label` igual ao do convite;
- tenha `asOf` maior ou igual ao maior já visto (B2).

Um membro atual com K_u não consegue forjar caixa para os outros, porque não tem Ks. A aplicação é **monotônica para a situação**: ela nunca regride (ordem de `mergePackage`, 5.1). O nome segue a regra de 2.2.1: vale o da caixa de maior `asOf`.

### 2.3 Rollback, fork e a lista `revoked` (A1)

O risco é um servidor (ou uma corrida entre aparelhos) devolver um cartão **antigo**, de uma geração em que um ex-morador ainda era membro. Um aparelho que girasse ou publicasse a partir dele entregaria K_u nova a quem saiu.

Defesas:
1. **`revoked: [{pkh, on}]` no cartão, só cresce.** Toda geração nova copia a lista anterior e acrescenta. A portaria **nunca** entrega K_u a um `pkh` dessa lista, mesmo que ele esteja em `members`.
2. **Registro sincronizado `unit-gen`** (novo `kind`, cifrado com M como os demais, id = `tag` em hex): `{gen, revoked:[{pkh, on}], prunedBefore, names:{on:bool, n:u32}}`. `on` e `prunedBefore` são u32, em minutos. O merge:
   - pega o maior `gen`;
   - faz a união de `revoked`;
   - em `names`, fica o de maior `n`; no empate, vence `on:false`, o lado da privacidade (N2c).

   O merge é comutativo, associativo, idempotente e monotônico (seção 5). Só um aparelho com `units_admin` incrementa `names.n`, porque a tela só aparece para ele. O servidor não vê o registro, então essa é uma regra do cliente. A troca automática e a publicação copiam `names` do `unit-gen` para o cartão e para a caixa. **Teto e poda dentro do estado:** `revoked` do `unit-gen` tem no máximo **800** entradas, todas com `on >= prunedBefore`; o cartão, no máximo **400**. `prunedBefore` (u32, minutos) só sobe (merge pelo máximo), e o merge descarta o que está abaixo dele. No mesmo `pkh`, o merge fica com o `on` mais recente. Quando a união passa de 400, o merge sobe `prunedBefore` até `min(401ª mais nova + 1, maior on − 2 anos)`: **nunca esquece revogação com menos de 2 anos** em relação à mais recente, então a união pode ficar entre 401 e 800. Só se passar de 800 (mais de 800 revogações em menos de 2 anos) o corte sobe até caber em 800, de forma determinística, para o merge continuar fechado (o parse aceita até 800). `prunedBefore` pode subir mesmo sem apagar nada (é só o limite). Ao **revogar** (`addRevoked`, troca de geração), o teto é 400 e só se esquecem entradas com mais de 2 anos; com 400 revogações em menos de 2 anos o aparelho lança `UnitRevokedLimitError` ("Limite de celulares removidos deste apto atingido. Chame o síndico.") e não gira. `cardIsCurrent` compara só as entradas com `on >= prunedBefore`. Limite documentado: se revogações concorrentes deixarem o `unit-gen` com mais de 400 recentes, o cartão (400) não cobre o registro e nenhuma geração nova sai até o síndico intervir; acima de 800 recentes o merge esquece as mais antigas.
3. **O aparelho só gira ou publica depois de um ciclo com pull completo** e só se o cartão do servidor tiver `gen` maior ou igual ao `unit-gen` sincronizado **e** `revoked` contiver o `revoked` sincronizado. Se não, o apto fica "Cartão desatualizado no servidor" e nada sai. Ao girar, o aparelho grava `unit-gen` novo na mesma transação local e o envia.
4. A maior `gen` vista também fica em memória local cifrada. O aparelho recusa publicar numa `gen` menor.
5. O servidor recusa caixa com `gen` diferente de `units.gen` (M6).

**Limite documentado (como 2.6):** um aparelho **novo** ou recém-pareado, antes de receber o `unit-gen` de um aparelho honesto, pode ser enganado por um servidor que entregue estado velho tanto dos registros quanto do cartão. A regra 3 só protege depois que algum aparelho honesto já sincronizou o `unit-gen`.

### 2.4 Entrega de K_u ao morador (envelope)

O par ECDH P-256 do membro é gerado no celular (B3). A privada é gerada **extraível só para ser embrulhada**: `exportKey('pkcs8')`, embrulho com a chave do cofre local, reimportação imediata como **não extraível** e `fill(0)` no pkcs8.

```
ctx  = prefixo (11 B ASCII: "unit-en1:v1" na 1ª entrega, "unit-enN:v1" nas trocas) ‖ condoId (16 B) ‖ tag (16 B) ‖ memberId (16 B) ‖ gen (u32 BE)
       ‖ ephPub (65 B raw) ‖ memberPub (65 B raw)                                   (B1, N7: tamanho fixo, 193 B)
k    = HKDF(ECDH(eph, memberPub) ‖ extra, info = ctx)
env  = ephPub ‖ AES-GCM(k, pad512({label, tag, gen, ku, condoId, apiOrigin, ksPub?}), AAD = ctx)
sig  = ECDSA(Ks, ctx ‖ SHA-256(env))                                                (M2; ausente só na 1ª entrega)
```

- **Destinatário (ID-068):** a portaria só sela para um `UnitMember` do cartão autenticado: o `memberId` bate, o `pkh` da chave pública (`memberPub`) é igual ao `pkh` do cartão e o `pkh` não está em `revoked`. Isso fecha a troca da `pubKey` de um membro ativo pela de um ex-membro pelo servidor. `apiOrigin` do envelope só aceita `https:` (e `http://localhost`/`127.0.0.1`, para desenvolvimento).
- **Primeira entrega (no convite):** `extra = HKDF(S, "pe:invite-bind:v1")`. S é o segredo do convite e o servidor não o tem, então o servidor não forja a entrega. Ela leva **`ksPub`**, que o morador **fixa** a partir daí. Assim a chave de assinatura chega por um canal autenticado por S.
- **Trocas de geração:** `extra` vazio, e a entrega vai **assinada por Ks**. O morador recusa entrega sem assinatura válida da `Ks_pub` fixada. Isso fecha a brecha da rev. 1 (ex-membro + servidor comprometido forjando a geração seguinte): o ex-membro não tem Ks.
- **Codificação fixa (N7):** todas as mensagens assinadas e o `ctx` usam só campos de tamanho fixo na ordem acima: UUIDs em 16 B, `tag` em 16 B, `gen` em u32 big-endian, chaves públicas P-256 em formato raw não comprimido de 65 B e hashes de 32 B. Não há separador nem texto variável. O ID-068 traz um vetor de teste fixo para cada mensagem.
- **`ksPub` conferida antes de ir no envelope (N1):** a pública em claro no servidor (`unit_sign_pub`) é só para exibição. Antes de pôr `ksPub` numa primeira entrega, o aparelho decifra `sign` (Kw, AAD) e confere três coisas:
  1. a `ksPub` interna é igual à externa;
  2. a pública bate com a privada (assina e verifica um desafio aleatório);
  3. se algo divergir, **recusa** o convite e alerta: "Chave de assinatura do condomínio adulterada no servidor. Avise o administrador."
- **O que sobra:** quem tem M (qualquer aparelho da portaria, inclusive um revogado que guardou M) pode assinar com Ks. É o mesmo limite de 2.6, e a troca de M resolve (3.6).
- **Ks antiga fixada (N6):** depois de uma troca de M, um morador que ainda não recebeu o `403 revoked` continua com a Ks antiga fixada. Se o servidor estiver comprometido e continuar aceitando o token dele, quem guardou o M antigo consegue lhe mostrar caixas falsas assinadas pela Ks antiga. O servidor honesto revoga o token na rotação, então o risco exige servidor comprometido + M antigo. Limite documentado.

### 2.5 Publicação em janelas fixas, com cobertura (M3)

- **Janelas fixas de 15 min** pelo relógio (:00, :15, :30, :45), com sorteio de 0 a 60 s dentro da janela. Em cada janela, cada aparelho da portaria com sincronização ativa e ciclo bem-sucedido publica **tudo o que estiver pendente** (aptos sujos e nomes que venceram os 15 min, 2.2.1).
- **Cobertura obrigatória na v1:** cada publicação recifra e reassina caixas de aptos habilitados sorteados, sem mudar o conteúdo, até chegar a **pelo menos 8 caixas por janela ou ao número de aptos sujos + 4**, o que for maior. Com menos de 8 aptos habilitados, todos são recifrados em toda janela em que algo mudou. Custo: no máximo ~8 × 2 KiB por janela.
- **Concorrência:** dois aparelhos na mesma janela usam `baseRev`. Quem recebe conflito refaz depois do próximo pull. Como a caixa é função pura do estado do condomínio, os aparelhos convergem.
- **Aptos sujos:** toda gravação da `Session` que mude encomenda de um apto habilitado marca `BLOCO|APTO` em `meta` (cifrado), na mesma transação. Corrigir apto marca os dois aptos.
- A publicação é **isolada** do ciclo de sincronização: uma falha nela não suspende a sincronização, só aparece no estado ("Área do morador: 2 aptos sem atualizar").

### 2.6 Cofre do morador

- Banco IndexedDB **separado**, `portaria-morador`. O modo morador **nunca abre** o banco `portaria-encomendas` (B6). Isso é garantido pela fábrica de banco do modo morador, que recebe só o próprio nome, e por um teste.
- Formato v2 (`createVault`, `openVault`) com um segredo local sorteado. PIN de 6+ dígitos pelas regras atuais, atraso progressivo e bloqueio automático de 5 min. O README explica o PIN do morador e pede `navigator.storage.persist()` (B4).
- Ficam cifrados: token, `memberId`, `condoId`, `apiOrigin`, `tag`, `label`, privada ECDH embrulhada, K_u atual, `Ks_pub` fixada, maior `asOf` e `gen` vistos e o cache.
- **Teto do cache:** `min(retentionDays do condomínio, 90 dias)` para itens baixados. Pendentes ficam enquanto estiverem na caixa.

## 3. Permissão, entrada, revogação, troca de M e inatividade

### 3.0 Permissão de moradores conferida pelo servidor (A2a)

- Coluna nova `devices.units_admin boolean`. **Habilitar apto, convidar, confirmar, remover morador, desligar nomes e conceder ou retirar a permissão** exigem `units_admin = true`. Sem ela, o servidor responde `403 units_admin_required`.
- **Quem recebe:**
  - o aparelho **criador do condomínio** (`POST /v1/condos`), **só se** quem ativa responde **"Sim"** a "Este aparelho é do síndico?" (N4). Se responder "Não" (por exemplo, o celular da portaria), o aparelho fica sem a permissão, e o síndico a obtém depois pelo código de recuperação;
  - um aparelho autorizado por outro que já tem a permissão (`POST /v1/units/admins {deviceId}`);
  - um aparelho que apresente o **código de recuperação** (`POST /v1/units/admins/self {recoveryAuth}`). É o caminho dos condomínios que já existem antes da migration, e quem guarda o código é o síndico (ID-064). **Rate limit igual ao do `recovery/open`** (10/h por IP agregado e 10 sucessos por dia por condomínio). O evento `units-admin-granted` é gravado com `via_recovery = true` e aparece **em destaque** em Segurança (N4).
  - o operador também pode conceder pela CLI, com o código de recuperação conferido via listener administrativo (4.2).
- Retirar a permissão: `DELETE /v1/units/admins/:deviceId`. Revogar o aparelho também a retira.
- O que **não** exige a permissão: publicar caixas, cobertura e a troca automática por `needs_rotation`. Essa troca não acrescenta nem retira membros; ela só reentrega para `members − revoked` do cartão autenticado.
- **Regras do servidor para a troca automática (N3)**, ou seja, `rotate` com `revoke: []` feito por aparelho sem `units_admin`:
  - **nunca promove pendente**: os pendentes da `gen` anterior são revogados como em 3.4, e nenhum vira ativo;
  - envelope para membro que não está ativo (pendente, revogado ou de outra `tag`) faz o pedido inteiro receber **`400`**;
  - a lista de envelopes precisa ser exatamente a dos ativos.
- **Regra do cliente para a mesma troca (N3):** ela **não muda `names`**, que é copiado do `unit-gen`. O servidor não consegue conferir isso, porque o cartão é opaco; o teste fica no cliente.
- Na interface: síndico e subsíndico (ID-059) usam os aparelhos que têm a permissão. A tela de Aparelhos mostra quais são.
- **Limite:** quem tem M e um aparelho com `units_admin` pode convidar quem quiser. O servidor só limita **quais aparelhos** podem fazer isso, não **quais pessoas**.

### 3.1 Habilitar um apto e gerar o convite

Caminho: Ajustes → **Moradores**. Aparece só com sincronização ativa e `units_admin`, e pede o PIN de quem está logado. O apto vem da lista de aptos ou é digitado, validado por `normalizeBlock` e `normalizeUnit`.

1. **Primeiro apto do condomínio:** o aparelho gera Ks e grava `sign` e `ksPub` (`PUT /v1/units/signing`, só se ainda não existir).
2. **Apto novo:** o aparelho sorteia `tag` e K_u^1, monta o cartão e chama `POST /v1/units {tag, card}`. Grava `unit-gen {gen:1, revoked:[]}`.
3. **Convite:** o aparelho sorteia `inviteId` e S (32 bytes), deriva `auth = HKDF(S,"pe:invite-auth:v1")` e `Kc = HKDF(S,"pe:invite-confirm:v1")` e chama `POST /v1/units/<tag>/invites {inviteId, authHash, remote}`. O convite vale **30 min se presencial** e **24 h se a distância** (M1). Limites: 3 convites ativos por apto e 40 por dia por condomínio.
4. O convite é um link, `https://<origem-do-app>/#convite=<inviteId b64url>.<S b64url>`, e o QR mostra o mesmo link.
   - **Presencial (padrão):** o QR aparece na tela do síndico.
   - **A distância:** "Compartilhar convite", com o aviso "O convite só vale depois que você ouvir o código do morador, por voz ou pessoalmente."
5. Do lado da portaria, S e `inviteId` ficam cifrados em `meta` até a confirmação ou o vencimento. **S é apagado logo depois da confirmação** (M1).

### 3.2 Entrada do morador

1. O morador abre o link. O app lê `#convite=` e chama **`history.replaceState` imediatamente** (M1), antes de qualquer outra coisa, para o segredo sair da barra de endereço e do histórico. Depois confere o formato exato e se o host é a origem do build.
2. O celular gera o token e o par ECDH e chama `POST /v1/units/invites/<id>/claim {auth, tokenHash, pubKey}`. O claim tem rate limit próprio (`LongPurpose` `'unit-claim'`, 10/h por IP, B7). O servidor cria o membro **pendente**, amarrado à `gen` vigente (M6), com `FOR UPDATE`. Um segundo claim recebe 404 e o app mostra "Este convite já foi usado. Avise o síndico."
3. O celular mostra o código de 6 dígitos: `HMAC(Kc, inviteId ‖ tokenHash ‖ memberId ‖ SHA-256(pubKey))`, reduzido como em `pairing-confirm.ts`.
4. O síndico abre "Convites aguardando". **Antes do campo do código**, o app pergunta "Como você recebeu o código?" (M1):
   - "Estou com o morador": segue;
   - "Por mensagem": o app pede "Ligue para o morador e peça para ele ler o código. Código recebido só por mensagem não vale." e só libera o campo depois de "Ouvi o código por voz".

   O botão **"Não reconheço"** fica em destaque, na cor de alerta e acima de Confirmar. Três códigos errados cancelam o convite.

   **Limite (N8):** a confirmação por voz só protege quando o síndico **conhece a voz ou a pessoa**. Alguém que ligue se passando pelo morador, com o link vazado, passa por ela. A tela diz: "Só confirme se você reconhece quem está falando. Na dúvida, faça o convite pessoalmente."
5. Com o código conferido, o aparelho acrescenta `{id, pkh, since, by}` ao cartão, monta o envelope (2.4, primeira entrega com `ksPub`) e chama `POST /v1/units/invites/<id>/confirm {memberId, tokenHash, pubKeyHash, gen, envelope, card, cardRev}`. É uma transação só, com `gen` igual a `units.gen` e `cardRev` conferido (M6). Se a `gen` mudou no meio, a resposta é `409` e o aparelho refaz o envelope. "Não reconheço" chama `reject`.
6. O morador busca `GET /v1/member/envelope` (202 enquanto aguarda). Depois abre o envelope, confere `label`, `tag`, `condoId`, `apiOrigin` e `gen`, fixa `ksPub`, cria o PIN e baixa a caixa. O app mostra "Adicione à tela inicial para não perder o acesso".

### 3.3 Vários moradores por apto

Cada celular é um membro, com até **6 ativos por apto**. Todos recebem a mesma K_u^g. Os pendentes não contam no limite e vencem com o convite.

### 3.4 Revogação de um morador e cascata por aparelho (A2b)

- **Remover um celular:** Ajustes → Moradores → apto → "Celular #a1b2, entrou em 12/03, confirmado por Portaria 1, último acesso: hoje" → **Remover**, com PIN. Também existe **"Mudança: remover todos os celulares"**.
- **Troca de chave do apto:** o aparelho sorteia K_u^{g+1}, acrescenta os removidos a `revoked`, assina um envelope para cada membro de `members − revoked` e refaz a caixa. Depois chama `POST /v1/units/<tag>/rotate {baseGen, revoke:[ids], card, cardRev, envelopes:[{memberId, envelope, sig}], box, boxSig}`.
- **Transação no servidor (M6):**
  - confere `baseGen` e `cardRev`;
  - revoga os membros listados;
  - exige um envelope para cada membro ativo que fica (senão `409`);
  - troca o cartão, faz `gen+1` e `card_rev+1`;
  - apaga os envelopes antigos;
  - revoga os pendentes amarrados à `gen` anterior (`invite-expired`), porque a confirmação deles levaria a `gen` errada;
  - grava a caixa;
  - registra os eventos no diário: `member-revoked` e `unit-gen`.
- **Revogar um aparelho da portaria revoga em cascata**, na mesma transação, os membros com `confirmed_by` igual a ele (motivo `device-revoked`), e marca `needs_rotation` nos aptos afetados.
  - Antes de remover, o app lista "3 moradores foram confirmados por este aparelho" e oferece **Manter** para cada um. O `DELETE /v1/devices/:id` aceita `keepMembers:[ids]`, e o servidor passa esses membros para `confirmed_by = aparelho que remove`. Isso só vale se o aparelho que remove tiver `units_admin`.
  - Revogação por código de recuperação, rotação e limpeza não têm "Manter" e revogam todos os confirmados por aquele aparelho.
- **O que o revogado ainda vê:** nada de novo, porque o token responde `403 revoked` e a caixa nova está em `g+1`. O cache dele é **apagado** depois de duas respostas `403 revoked` válidas com 60 s ou mais de intervalo (mesma regra do 3.8). Só um celular que nunca mais abra o app guarda a cópia, e a tela de remover avisa isso.
- **Saída voluntária** (`DELETE /v1/member/me`), membro confirmado que nunca buscou o envelope em 72 h e a cascata marcam `needs_rotation`. Qualquer aparelho da portaria atende no próximo ciclo (3.0).

### 3.5 Recuperação (morador perdeu o celular)

Não existe código de recuperação para morador. O síndico remove o celular perdido, o que troca K_u, e manda um convite novo. O histórico de 60 dias volta da caixa.

### 3.6 Troca da chave do condomínio (A3: a rotação vence)

- O `POST /v1/rotation` (3.9), na mesma transação:
  - **apaga `units`**, e com eles caixas, convites, envelopes e a assinatura Ks;
  - **revoga todos os membros** com motivo `key-rotated`, com `member-revoked` no diário;
  - mantém `units_admin` só do aparelho que girou, porque os outros já são revogados pela rotação.
- **Descarte dos `unit-gen` (N9):** na ativação de M′ (`adoptRotatedMaster`), o aparelho que girou **apaga os registros locais `unit-gen`** das `tag`s apagadas, antes de reenviar tudo. Os outros aparelhos são revogados e reparam pelo ID-038, recebendo só o que o servidor tem.
- **Limite (N9):** como o registro `unit-gen` muda na mesma janela de tempo que o `rotate` ou o confirm da sua `tag`, o servidor pode ligar o `rid` do registro à `tag` pelo horário. O conteúdo continua cifrado, e isso não revela o apto além do que a seção 6 já admite.
- **Ninguém fica impedido de trocar M.** A rotação não depende de aptos, envelopes nem moradores.
- O morador vê "A portaria trocou a chave de segurança. Peça um novo convite ao síndico." e o cache dele é apagado pela regra de 3.4.
- Ao reabilitar, a K_u é **sorteada de novo**, sem encadear na anterior, e a Ks é nova.
- **Por que não reentregar automaticamente às chaves públicas antigas:** a troca de M parte da suspeita de que alguém teve M. Quem teve M pode ter posto um membro falso no cartão. Reentregar a K_u nova à lista antiga levaria junto esse membro. Toda reentrada passa pelo código de 6 dígitos. Por isso o **ID-073** vira "Reabilitar aptos depois da troca de chave" (P): antes da rotação, o aparelho guarda localmente (cifrada) a lista dos aptos habilitados e quantos celulares cada um tinha. Depois, a tela "Moradores precisam de convite novo" percorre os aptos e gera os convites em sequência. Não há reentrega criptográfica, só comodidade.

### 3.7 Inatividade (M5)

- A limpeza diária revoga membros com `last_seen_on` mais antigo que 90 dias (motivo `inactive`) e marca `needs_rotation` no apto.
- A tela Moradores mostra "2 celulares removidos por falta de uso (90 dias)", e a Segurança mostra o evento.
- O morador que voltar vê "Seu acesso venceu por falta de uso. Peça um novo convite."

## 4. O que o morador vê e faz

### 4.1 Telas (modo morador, chunk carregado sob demanda)

- **Na portaria agora:** pendentes, com "Para: Ana S.", transportadora, final do código, "chegou ontem às 14:02" e "há 8 dias". Sem nome nos primeiros 15 a 30 min, com a nota "nome em alguns minutos".
- **Histórico:** retiradas, devoluções e cancelamentos, com data e hora. Cancelados aparecem sem nome. Itens em `gone` são apagados e deixam só "Um registro foi corrigido pela portaria".
- **Rodapé:** "Atualizado há 3 min". Sem rede, o app mostra o cache e a data. A busca roda ao abrir, a cada 60 s com a tela visível e no botão "Atualizar". `GET /v1/member/box` com `If-None-Match` devolve 304 quando nada mudou.
- **Celulares com acesso a este apto:** lista vinda do servidor, com data de entrada. Um celular desconhecido é assunto para o síndico.
- **Sair deste apto:** apaga o banco local e chama `DELETE /v1/member/me`.
- **Parse estrito (B2):** caixa, envelope e respostas passam por `onlyKeys`, enums fechados, tamanhos máximos, datas ISO válidas e não mais de 24 h no futuro, `nome` por `cleanText` e com até 16 caracteres, `nome` e `nomePendente` mutuamente exclusivos, `names` booleano, e `asOf` monotônico. Qualquer falha descarta a resposta inteira e mantém o cache. O nome segue 2.2.1: vale o da caixa de maior `asOf`, e ausência apaga.

### 4.2 Notificação (D2: sem push na v1)

- O Web Push passa pelo serviço do fornecedor do navegador (FCM do Google, Mozilla Push, APNs da Apple). O conteúdo pode ir cifrado (RFC 8291), mas o fornecedor vê endpoint, horário, tamanho e IP. Isso fere o "sem terceiros" e exigiria saída de rede na API, que hoje roda em redes `internal` (10.8).
- O Periodic Background Sync só existe no Chrome para Android com o app instalado, em intervalos de horas. Não serve.
- **Decidido:** sem push. O "chegou" continua no aviso por WhatsApp da portaria (ID-022, ID-045), que pode ganhar "Veja na área do morador".

### 4.3 Ações do morador (D3: só consulta na v1)

Toda ação exige um canal do morador para a portaria. Ficam para o **ID-076 (futuro)**: "Não reconheço esta retirada" (valor alto, sem dado novo) e "Estou viajando". "Autorizar terceiro a retirar" exige decisão própria, porque coleta nome de terceiro. A leitura já tem valor antifraude: o morador vê "Retirada às 14:02" sem ter retirado.

## 5. Ameaças

| Ameaça | Proteção |
|---|---|
| **Morador tentando ver outro apto** | Token ligado à `tag`. As rotas de membro só devolvem a própria caixa. Tabela e autenticação separadas: token de membro recebe 401 nas rotas de aparelho e vice-versa. Não há listagem de `tag`s. Limite de 30 req/min por membro. O convite entrega só a K_u do apto escolhido pelo aparelho do síndico. |
| **Morador forjando caixa para a família** | Não consegue: a caixa é assinada com Ks (2.2). |
| **Servidor curioso** | Ver a seção 6: o conteúdo fica protegido, mas a ligação `tag`→apto e o volume são estimáveis. |
| **Servidor comprometido** | Pode negar serviço e esconder itens novos. Não consegue forjar caixa nem entrega de geração (Ks), não injeta membro (só entra quem está no cartão autenticado e foi confirmado pelo código, que amarra a chave pública) e não faz rollback do cartão (2.3). Fica o limite de 2.3 para aparelho novo. |
| **Porteiro se convidando como morador** | Convidar e confirmar exigem `units_admin` no servidor (3.0). Mesmo que ele tenha conseguido antes, revogar o aparelho dele revoga em cascata os membros que ele confirmou (3.4). A lista de celulares aparece aos moradores do apto, e a Segurança mostra `member-added` com o aparelho. |
| **Porteiro com M (inclusive ex-porteiro que copiou M)** | Pode assinar com Ks e ler cartões, como já lê tudo. A resposta é a troca de M, que apaga os aptos e revoga os moradores (3.6). |
| **Convite vazado** | Uso único, validade de 30 min ou 24 h, `replaceState` e código **ouvido por voz** antes de confirmar. "Não reconheço" em destaque. |
| **Ex-morador** | Remover troca K_u e entra em `revoked`, que só cresce e é sincronizado (2.3). O cache dele é apagado na próxima abertura (3.4). Sem remoção, a inatividade revoga em 90 dias (3.7). |
| **Rollback ou fork do cartão** | `revoked` só cresce, `unit-gen` sincronizado com merge pelo máximo, pull completo antes de girar ou publicar, e o servidor recusa `gen` diferente (2.3, M6). |
| **Nome no apto errado** | Abreviado, só depois da janela de 15 min, `gone` sem nome com apagamento do cache, cancelado sem nome. A janela é fraca (2.2.1). |
| **Celular do morador roubado** | PIN e atraso progressivo. O dano se limita a um apto, à projeção mínima e aos nomes abreviados. Remover troca a chave. |
| **Restauração do servidor** | Diário com `member-revoked` (aplicado já no `intent`), `unit-gen {tag, gen, cardHash}` e `units-admin-revoked` (aplicados com `commit`). O modo sem diário revoga todos os membros (`restore`) e retira todo `units_admin`, exceto o do aparelho recadastrado. O `unit-gen` sincronizado impede publicar numa geração restaurada para trás. |

## 6. O que o servidor aprende (M3)

**O conteúdo** (situação, datas, final do código e nome abreviado) **fica protegido**: AES-GCM com K_u, chave que o servidor nunca tem.

**Os metadados, não totalmente.** O operador do servidor, com algum esforço, consegue **ligar uma `tag` a um apto** e **estimar o volume de encomendas** dele:
- vê quantos aptos estão habilitados, quantos celulares cada `tag` tem e as datas por dia de entrada, saída e último acesso. Um apto que recebe três convites no dia em que uma família se muda é reconhecível por quem conhece o prédio;
- vê **em que janela de 15 min** cada caixa foi regravada. A cobertura mistura as `tag`s reais com as sorteadas em cada janela, mas, ao longo de semanas, as `tag`s que mudam com mais frequência e que crescem de faixa (2 para 4 KiB) se destacam. Quem também observa o prédio (vê alguém chegar com um pacote) acelera essa ligação;
- vê quando cada morador consulta (a cada 60 s com a tela aberta) e, durante a requisição, o IP, que fica só em memória no rate limit.

| Dado | Visível? | Mitigação na v1 |
|---|---|---|
| Qual apto é cada `tag` | Não diretamente; **estimável** | `tag` aleatória; rótulo só dentro do cartão e da caixa |
| Aptos habilitados, celulares por `tag`, datas por dia | Sim | Só datas por dia, sem horário |
| Janela em que a caixa mudou | Sim, por janela de 15 min (só a ordem fica gravada) | Janelas fixas e cobertura de pelo menos 8 caixas |
| Volume por apto | Faixa da caixa (2/4/8/16 KiB) e frequência de mudança | Faixas largas; a cobertura reduz, mas não elimina |
| Tamanho do cartão e dos envelopes | Fixo | Enchimento (B5) |
| Consultas do morador | Horário e IP durante a requisição | Sem log; 304 sem corpo |
| Conteúdo | **Não** | AES-GCM com K_u e assinatura Ks |

Ir além (caixas de tamanho único, cobertura de todos os aptos em toda janela, consulta por PIR) custa muito em tráfego e não compensa num servidor que é do próprio condomínio. O README dirá a frase da seção 7.

## 7. LGPD

- **Dado pessoal na projeção:** só o **nome abreviado** da etiqueta (D1/M4). O resto são dados da encomenda. Quem retirou, a assinatura, os telefones e o nome completo nunca saem da portaria por aqui.
- **De quem é o nome:** em geral do próprio morador ou de quem mora no apto. Às vezes de um **terceiro** (parente, ex-morador, nome errado).
- **Base legal:** **legítimo interesse do condomínio (art. 7º, IX)**, com finalidade compatível com a original (entregar a encomenda a quem mora no apto e permitir que a família confira o que chegou para quem). O **teste de balanceamento** fica registrado no README:
  - **necessidade:** sem o nome, uma casa com várias pessoas não sabe de quem é o pacote;
  - **minimização:** abreviado; atraso de 15 min; sem nome em cancelado e em `gone`; só os celulares do apto; teto de 90 dias no cache;
  - **expectativa do titular:** quem manda para um endereço espera que quem mora ali saiba que chegou;
  - **salvaguardas:** convite controlado pelo síndico, remoção de celular, inatividade em 90 dias e apagamento do cache do revogado.
- **Canal de correção e oposição:** o titular (inclusive um terceiro) pede ao síndico. O síndico pode **desligar os nomes de um apto** (`names: false` no cartão, Ajustes → Moradores → apto) ou remover celulares. Encomenda registrada no apto errado se corrige por "Corrigir apto".
- **Aviso aos moradores (texto para o README e o mural):** "Quem quiser pode acompanhar as encomendas do seu apto no app. O síndico gera um convite por celular. A área mostra situação, datas, transportadora, final do código e o nome da etiqueta abreviado (ex.: "Ana S."), só para os celulares do próprio apto, inclusive quando o pacote é para outra pessoa no seu endereço. Não mostra quem retirou nem a assinatura. Para corrigir, esconder nomes ou remover um celular, fale com o síndico. Quem se muda deve pedir a remoção do celular; celulares sem uso por 90 dias perdem o acesso."
- **Limite honesto do servidor:** "O servidor do condomínio não lê as encomendas, mas quem o opera consegue estimar quais registros são de qual apto e quantas encomendas cada um recebe."
- **Retenção:**
  - caixa: pendentes mais 60 dias de baixadas;
  - cache do morador: `min(retentionDays, 90)`;
  - `gone`: até 90 dias;
  - membros revogados: saem do servidor com 365 dias;
  - cópias do servidor: os 30 dias atuais.
- **Ex-morador:** o cache é apagado quando ele abre o app depois de removido (3.4). Um celular que nunca mais abre o app guarda a cópia, e o README diz isso.
- **Exportação e backup:** a planilha não muda. O backup v3 da portaria **não** leva K_u, cartões nem Ks, que ficam no servidor cifrados com M. O morador não tem backup: um convite novo resolve.
- **Sem terceiros:** nada novo (sem push, D2).

## 8. Impacto

### 8.1 Servidor (`server/`)

**Migration `0008_unit_area.sql`:**

```sql
ALTER TABLE devices ADD COLUMN units_admin boolean NOT NULL DEFAULT false;
ALTER TABLE condos  ADD COLUMN unit_sign_blob bytea CHECK (length(unit_sign_blob) <= 512),
                    ADD COLUMN unit_sign_pub  bytea CHECK (length(unit_sign_pub) = 65);
CREATE TABLE units (
  condo_id uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  tag bytea NOT NULL CHECK (length(tag) = 16),
  gen int NOT NULL CHECK (gen >= 1),
  card bytea NOT NULL CHECK (length(card) = 16412),          -- 16 KiB + 28, enchimento fixo (B5)
  card_rev bigint NOT NULL DEFAULT 1,
  needs_rotation boolean NOT NULL DEFAULT false,
  created_on date NOT NULL DEFAULT current_date,
  PRIMARY KEY (condo_id, tag)
);
CREATE TABLE unit_boxes (
  condo_id uuid NOT NULL, tag bytea NOT NULL, gen int NOT NULL, rev bigint NOT NULL,
  blob bytea NOT NULL CHECK (length(blob) IN (2076, 4124, 8220, 16412)),
  sig bytea NOT NULL CHECK (length(sig) = 64),
  PRIMARY KEY (condo_id, tag), FOREIGN KEY (condo_id, tag) REFERENCES units ON DELETE CASCADE
);
-- membros sobrevivem à remoção do apto (rotação de M): precisam ficar revogados, com motivo
CREATE TABLE unit_members (
  id uuid PRIMARY KEY, condo_id uuid NOT NULL REFERENCES condos ON DELETE CASCADE, tag bytea NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  pub_key bytea NOT NULL CHECK (length(pub_key) = 65),
  pending boolean NOT NULL DEFAULT true,
  pending_gen int,                                            -- gen vigente no claim (M6)
  confirmed_by uuid REFERENCES devices,
  created_on date NOT NULL DEFAULT current_date, last_seen_on date NOT NULL DEFAULT current_date,
  revoked_on date,
  revoked_reason text CHECK (revoked_reason IN ('revoked','left','unit-reset','invite-rejected',
    'invite-expired','restore','key-rotated','device-revoked','inactive')),
  CHECK ((revoked_on IS NULL) = (revoked_reason IS NULL)),
  CHECK (NOT pending OR pending_gen IS NOT NULL)
);
CREATE TABLE unit_invites (
  id uuid PRIMARY KEY, condo_id uuid NOT NULL, tag bytea NOT NULL,
  created_by uuid NOT NULL REFERENCES devices,
  auth_hash bytea NOT NULL CHECK (length(auth_hash) = 32),
  remote boolean NOT NULL, expires_at timestamptz NOT NULL, failures int NOT NULL DEFAULT 0,
  claimed_member uuid REFERENCES unit_members, confirmed boolean NOT NULL DEFAULT false,
  FOREIGN KEY (condo_id, tag) REFERENCES units ON DELETE CASCADE
);
CREATE TABLE unit_envelopes (
  member_id uuid NOT NULL REFERENCES unit_members ON DELETE CASCADE, gen int NOT NULL,
  blob bytea NOT NULL CHECK (length(blob) = 605),             -- ephPub 65 + 512 + 28, fixo (B5)
  sig bytea CHECK (length(sig) = 64),                         -- ausente só na 1ª entrega
  PRIMARY KEY (member_id, gen)
);
-- security_events.type += 'unit-enabled','member-added','member-revoked','member-left','invite-rejected',
--                         'unit-rotated','units-admin-granted','units-admin-revoked'
```

**Rotas (todas com `FOR UPDATE` do condomínio quando escrevem):**

| Rota | Quem | Função |
|---|---|---|
| `POST /v1/units/admins`, `DELETE /v1/units/admins/:id` | `units_admin` | concede ou retira |
| `POST /v1/units/admins/self` | aparelho + `recoveryAuth` | concede a si mesmo com o código de recuperação; rate limit do `recovery/open`; evento com `via_recovery` (N4) |
| `PUT /v1/units/signing` | `units_admin` | grava Ks embrulhada e `ksPub`, só se ainda não existe |
| `GET /v1/units` | aparelho | cartões, `gen`, `card_rev`, `needs_rotation`, membros (id, pubKey, pendente, `confirmed_by`, datas), `ksPub` e `sign` |
| `POST /v1/units` | `units_admin` | habilita o apto; opcionalmente `409 devices_outdated` (N5) |
| `POST /v1/units/:tag/invites` | `units_admin` | cria o convite (`remote` define 30 min ou 24 h) |
| `GET /v1/units/invites/:id`, `POST …/confirm`, `POST …/reject` | `units_admin` | 3.2; o confirm leva `gen` e `cardRev` |
| `POST /v1/units/:tag/rotate` | aparelho; `units_admin` se `revoke` não for vazio | 3.4; sem `units_admin` valem as regras N3 (3.0) |
| `PUT /v1/units/boxes` | aparelho + `X-Key-Id` | lote com `baseRev`, `gen` e `sig` por caixa; `gen ≠ units.gen` vira `rejected: gen` |
| `POST /v1/units/invites/:id/claim` | `auth` no corpo | rate limit `'unit-claim'` (B7) |
| `GET /v1/member/envelope`, `GET /v1/member/box`, `DELETE /v1/member/me` | membro | 3.2, 4.1 |
| `DELETE /v1/devices/:id` | (já existe) | ganha `keepMembers` e a cascata (3.4) |
| `POST /v1/rotation` | (já existe) | apaga `units` e revoga os membros (3.6) |

- `authenticateMember` lê só `unit_members`. O `authenticate` atual (`server/src/auth.ts`) continua lendo só `devices`.
- **Limites:**
  - 6 membros ativos por apto;
  - 3 convites ativos por apto;
  - 40 convites por dia por condomínio (em `security_events`);
  - `'unit-claim'` de 10/h por IP, num mapa próprio;
  - 30 req/min por membro;
  - 5000 aptos;
  - caixas fora da cota de registros (no máximo ≈ 80 MiB).
- **Limpeza diária e de 5 min:** convites vencidos, confirmados sem envelope buscado em 72 h e inativos há 90 dias (3.7).
- **Diário:** `member-revoked {hash, reason}`, `unit-gen {tag, gen, cardHash}`, `units-admin-revoked {deviceId}`. Reaplicação e modo sem diário conforme a seção 5.
- **CORS:** expõe `ETag` e aceita `If-None-Match`.

### 8.2 App da portaria e sincronização

- `src/crypto/`:
  - `unit-keys.ts`: Kw, cartão, caixa, envelope ECDH com contexto completo (B1), Ks (gerar, embrulhar, assinar, verificar) e derivações do convite;
  - `vault.ts`: `deriveUseKeys` ganha Kw.
- `src/domain/`:
  - `unit-projection.ts`: projeção, `shortName`, janela do nome, `gone`, cancelado sem nome e corte por tamanho;
  - `unit-wire.ts`: link, cartão, caixa e respostas, com parse estrito;
  - `unit-merge.ts`: aplicação monotônica no morador e merge de `unit-gen` (maior `gen`, união de `revoked`);
  - `sync-envelope.ts`: novo `kind` `unit-gen`;
  - o código do convite reusa `pairing-confirm.ts`.
- `src/db/`:
  - `unit-publish.ts`: aptos sujos, janelas fixas, cobertura e conferência de `gen` e `revoked` (2.3);
  - `unit-admin.ts`: permissão, habilitar, convidar, confirmar, remover, `keepMembers` e troca automática;
  - `sync-rotation.ts`: guarda a lista de aptos para o ID-073;
  - `session.ts`: marca aptos sujos;
  - `backup.ts`: **não muda**.
- `src/ui/`:
  - Ajustes → Moradores (só com `units_admin` e papel síndico ou subsíndico);
  - Aparelhos mostra quem tem a permissão;
  - remover aparelho com "Manter";
  - modo morador (`screens/Morador*.tsx`, via `import()`);
  - Segurança ganha os eventos novos.
- **Sincronização:** envelope, merge e push/pull dos registros não mudam, exceto pelo `kind` `unit-gen`.

### 8.3 Lote 055–065 e correção do ID-066

| Item | Muda? | O quê |
|---|---|---|
| Linha 7 do backlog | Sim | "Morador fica fora do app por enquanto" vira "Morador tem área própria, separada da equipe (ID-066; ID-067 em diante); não é papel da equipe nem abre o cofre da portaria." |
| ID-055 Equipe | Não | Morador não entra na equipe |
| ID-059 Matriz | Sim | Ações `moradores` (convidar, confirmar, remover, nomes): síndico e subsíndico. **Além da matriz, o servidor exige `units_admin`.** |
| ID-060 | Sim | Ajustes → Moradores escondido para o porteiro |
| ID-062 | Sim | Par cifrado para `member-*`, `unit-rotated` e `units-admin-*` |
| ID-064 | Sim | Remover aparelho mostra os moradores que ele confirmou, com "Manter"; o texto da troca de M avisa que "os moradores vão precisar de convite novo" |
| ID-065 README | Sim | Seção "Área do morador" e LGPD da seção 7 |
| ID-056, 057, 058, 061, 063 | Não | — |

**Texto proposto para o ID-066** (o coordenador aplica no backlog):

> **ID-066 Morador: área do morador** — decidido (2026-12-22): o morador tem a parte dele no app, só consulta na v1, sem push, com o histórico das encomendas do próprio apto (situação, datas, transportadora, final do código e nome da etiqueta abreviado, "Ana S."; nunca quem retirou nem assinatura). Desenho em `docs/area-morador.md` (rev. 2, após revisão de segurança). Chave por apartamento (K_u) **aditiva**: a cifra do condomínio não é reescrita e o morador nunca recebe M. Convidar e remover exigem permissão conferida pelo servidor. Trocar a chave do condomínio revoga os moradores. Quebrado em ID-067 a ID-075; ID-076 (ações do morador) é futuro. Esforço: G (somado). Depende de: nada (o ID-067 abre).

Sai do texto atual: "substitui a ideia de só consulta por link — fora do escopo por enquanto", a página sem login por link e a frase "Conta de morador com chave por apartamento (reescrever a cifra do condomínio) fica descartada".

### 8.4 Bundle, PWA, CSP e migração

- **Sem dependência nova.** ECDH, ECDSA, HKDF e AES-GCM vêm do Web Crypto. O QR usa `domain/qr.ts`, e o leitor ZXing já é sob demanda.
- O modo morador é um chunk separado. A CSP, o service worker e o manifest não mudam.
- **Bancos antigos da portaria:** nada a migrar.
- **Aparelhos com versão antiga:** contam `unit-gen` como suspeito e não publicam caixas. Daí o aviso de 1.
- **Servidor:** a 0008 só acrescenta. Condomínios que já existem não têm ninguém com `units_admin` até o síndico usar o código de recuperação (3.0).

## 9. Decisões

**Do usuário (2026-12-22):**
1. **D1/M4. O que o morador vê:** situação, datas, transportadora, final do código e o **nome da etiqueta abreviado ("Ana S.")**. Quem retirou e a assinatura ficam fora.
2. **D2. Notificação:** sem push na v1.
3. **D3. Ações:** só consulta na v1; o ID-076 é futuro.

**Status: aprovado pela segurança (rev. 2 + N1–N9).** As condições N1–N9 estão incorporadas nesta rev. 3, com rastreio em 13.2.

**Do coordenador, sobre a revisão de segurança:**
- **A3:** a rotação de M vence. Ela apaga os aptos e revoga os moradores, e a K_u nova é sorteada.
- Correções A1, A2, M1–M6 e B1–B7 adotadas como descrito (rastreio na seção 13).

**Do arquiteto:**
- **ID-073 continua, mas como comodidade (P), sem criptografia:** "Reabilitar aptos depois da troca de chave". A reentrega automática às chaves públicas antigas foi descartada (justificativa em 3.6).
- Convite com código ouvido por voz.
- 6 celulares por apto.
- Recuperação por convite novo.
- PIN 6+ no celular do morador.
- Caixa única por apto, em janelas de 15 min, com cobertura de pelo menos 8 caixas por janela.
- `revoked` com teto de 400 entradas.
- Cancelado e `gone` sem nome.
- Cache com teto de 90 dias.
- Abreviação com teto de 16 caracteres.

## 10. Fatiamento (ID-067 em diante)

- **ID-067 Situação do apto e projeção mínima (sem servidor)** — P. Depende de: nada. **Útil sozinho:** a portaria responde "meu pacote chegou? foi retirado?" com um texto pronto, e o item fixa a projeção que a área do morador vai usar.
  Aceite:
  1. `src/domain/unit-projection.ts` puro:
     - `projectUnit(packages, unit, now, retentionDays, {names})` devolve os itens de 2.2: pendentes + baixados em 60 dias, até 120, cortados para caber em 16 KiB, pendentes nunca cortadas;
     - `shortName` com as regras de 2.2.1;
     - nome só a partir da janela de 15 min ou na baixa;
     - **cancelado sem nome**;
     - item ainda na janela de 15 min sai com `nomePendente: true` e sem `nome`; a caixa leva `names` (N2a, N2b);
     - regra pura `applyBoxNames(cache, caixa)`: o nome vem da caixa de maior `asOf`, e ausência apaga (N2a);
     - `gone` só `{p, at}`;
     - `cacheLimitDays = min(retentionDays, 90)`;
  2. botão "Situação do apto" em Na portaria e no Histórico, com Copiar, Compartilhar e WhatsApp (`NoticeActions`). **O texto copiado não leva nome**, como o aviso atual;
  3. testes de propriedade: nunca aparecem `pickedUpBy`, `closedReason`, `by`, código inteiro nem nome completo;
  4. e2e copiando a situação.
- **ID-068 Cripto da área do morador** — M. Depende de: ID-067.
  Aceite:
  1. `crypto/unit-keys.ts`: Kw; cartão com `revoked` e enchimento fixo de 16 KiB (A1, B5); caixa com faixas, AAD e **assinatura Ks** (M2); envelope ECDH de 512 B fixos com contexto completo (B1), primeira entrega amarrada a S e levando `ksPub`, as seguintes assinadas por Ks; K_u **sorteada** a cada geração (A3);
  2. privada ECDH extraível só para o embrulho, reimportada como não extraível, pkcs8 zerado (B3);
  3. merge puro de `unit-gen` (maior `gen`, união de `revoked`, teto de 400) com propriedades comutativa, associativa, idempotente e monotônica (A1);
  4. testes: vetores; trocar `ephPub`, `memberPub`, `condoId`, `tag`, `gen` ou `memberId` faz falhar; entrega sem assinatura ou com outra Ks é recusada; caixa assinada por outra chave é recusada; código de 6 dígitos muda com a `pubKey`;
  5. **N1:** `sign` guarda `{pkcs8, ksPub}`. `checkedKsPub(sign, ksPubExterna)` decifra, compara a interna com a externa, faz assinar e verificar um desafio e lança `SigningKeyMismatchError` se algo divergir. Teste: um servidor trocando `unit_sign_pub` faz o convite falhar com o alerta;
  6. **N7:** codificação fixa do `ctx` e das mensagens assinadas (`condoId` 16 B, `tag` 16 B, `memberId` 16 B, `gen` u32 BE, públicas raw de 65 B, hashes de 32 B), com **vetor de teste fixo** em hex para o `ctx`, a mensagem da caixa e a da entrega;
  7. merge de `unit-gen` com `names {on, n}`: maior `n`; empate dá `on:false` (N2c).
- **ID-069 Servidor: permissão, aptos, convites, membros e caixas** — G. Depende de: ID-068 (formatos).
  Aceite:
  1. migration 0008 e rotas de 8.1;
  2. **`units_admin`** exigido nas rotas de administração, concedido ao criador **só se ele se declarar aparelho do síndico** (`POST /v1/condos` ganha `unitsAdmin: boolean`, N4), por outro com a permissão ou pelo código de recuperação. O `admins/self` tem o rate limit do `recovery/open` e grava `units-admin-granted` com `via_recovery` (A2a, N4);
  3. **cascata** na revogação de aparelho, com `keepMembers` (A2b), também por código de recuperação e rotação (sem "Manter");
  4. **travas (M6):** `PUT boxes` recusa `gen ≠ units.gen`; confirm leva `gen` e `cardRev`; rotate incrementa `card_rev` e revoga os pendentes da `gen` anterior;
  5. **inatividade de 90 dias** (`inactive` e `needs_rotation`, M5);
  6. `'unit-claim'` como `LongPurpose` próprio (B7);
  6a. **troca automática sem `units_admin` (N3):** `rotate` com `revoke: []` nunca promove pendente; envelope para membro não ativo dá `400`; a lista de envelopes precisa ser exatamente a dos ativos;
  6b. opcional (N5): `appVersion` em `PUT /v1/devices/me` e `409 devices_outdated` no `POST /v1/units`;
  7. `POST /v1/rotation` apaga `units` e a assinatura e revoga os membros (A3);
  8. diário e `restore-journal` com `member-revoked`, `unit-gen` e `units-admin-revoked`;
  9. **testes concorrentes** (PGlite e Postgres 17): dois rotates na mesma `gen`; confirm contra rotate; publicação com `gen` velha contra rotate; dois claims; revogação de aparelho contra confirm feito por ele.
- **ID-070 Portaria: Ajustes → Moradores e publicação** — M. Depende de: ID-069, ID-059.
  Aceite:
  1. telas de 3.0 a 3.4: permissão (com "Este aparelho é do síndico?" na ativação, N4, e o evento `via_recovery` em destaque em Segurança), habilitar, convite presencial ou a distância, código ouvido por voz com o aviso de N8, "Não reconheço" em destaque, remover, mudança, desligar nomes, "Manter" ao remover aparelho;
  1a. **`names` no `unit-gen` (N2c):** só a tela de `units_admin` muda (incrementa `n`); a troca automática e a publicação copiam do `unit-gen` e nunca mudam o valor;
  1b. **`kind` desconhecido (N5)** contado à parte com "Atualize o app", fora dos suspeitos;
  1c. **N9:** `adoptRotatedMaster` apaga os `unit-gen` locais antes do reenvio;
  2. **publicação em janelas fixas de 15 min com cobertura de pelo menos 8 caixas** (M3), nome na janela de 2.2.1;
  3. gira ou publica só depois de pull completo e com `gen` e `revoked` conferidos com o `unit-gen` (A1);
  4. **trocar M** avisa "os moradores vão precisar de convite novo" e nunca é bloqueado (A3);
  5. falha de publicação não suspende a sincronização;
  6. sem `VITE_SYNC_ORIGIN` nada aparece.
- **ID-071 App do morador (só consulta)** — M. Depende de: ID-070. **Primeiro valor para o morador.**
  Aceite:
  0. o morador aceita a primeira entrega **uma única vez** e apaga S e `bind` em seguida;
  1. `#convite=` com **`history.replaceState` imediato**, conferência do host, claim, código e espera (M1);
  2. banco `portaria-morador`, sem nunca abrir `portaria-encomendas` (B6), PIN 6+ e pedido de `storage.persist()`;
  3. **parse estrito** de caixa, envelope e respostas, com `asOf` monotônico (B2);
  3a. **nome não monotônico (N2a):** vale o da caixa de maior `asOf`; ausência apaga; `nomePendente` mostra "nome em alguns minutos";
  3b. **`names:false` assinado (N2b)** apaga todos os nomes do cache;
  4. telas de 4.1, cache com teto de 90 dias, `gone` apaga o item;
  5. **apagamento do cache** depois de duas respostas `403 revoked` com 60 s de intervalo;
  6. e2e com dois contextos: o síndico convida e confirma, o porteiro recebe, o morador vê "Para: Ana S."; o morador de outro apto não vê; o removido perde o cache.
- **ID-072 Remover celular, mudança e troca da chave do apto** — M. Depende de: ID-071.
  Aceite: remover e "Mudança" giram K_u numa transação; `needs_rotation` atendido por qualquer aparelho sem acrescentar membros; testes de rollback (cartão antigo devolvido pelo servidor: nada é publicado; `pkh` em `revoked` nunca recebe entrega).
- **ID-073 Reabilitar aptos depois da troca de chave** — P. Depende de: ID-072.
  Aceite: antes da rotação, a lista de aptos habilitados fica guardada localmente (cifrada); depois, a tela "Moradores precisam de convite novo" percorre os aptos e gera os convites; nenhuma entrega às chaves públicas antigas.
- **ID-074 README, LGPD e aviso aos moradores** — P. Depende de: ID-071.
  Aceite:
  1. seção "Área do morador" com o aviso da seção 7, base legal (art. 7º, IX), teste de balanceamento, canal de correção e frase sobre o operador;
  2. PIN do morador e `storage.persist()` (B4);
  2a. limites honestos (N6, N8): Ks antiga fixada num morador que não viu o 403 (exige servidor comprometido + M antigo); confirmação por voz só vale com quem você conhece; ligação `rid`↔`tag` pelo horário (N9);
  3. CLAUDE.md: "K_u é aditiva; o morador nunca recebe M; banco `portaria-morador` separado; `units_admin` conferido pelo servidor".
- **ID-075 Cobertura ampliada (opcional)** — P. Depende de: ID-070. Cobertura proporcional ao número de aptos (por exemplo, 10% por janela), se a medição de tráfego permitir.
- **ID-076 Canal do morador para a portaria** `[futuro; v1 é só consulta (D3)]` — M. Depende de: ID-071.

## 11. Testes que o testador deve escrever

- **ID-067:**
  - `shortName` ("Ana Souza Lima" vira "Ana L."; um termo só; vazio; números, `@` e CPF descartados; controle e formatação Unicode; teto de 16);
  - nome ausente antes da janela e presente depois ou na baixa;
  - cancelado sem nome;
  - apto corrigido: A só com `{p, at}`, B completo;
  - corte por tamanho;
  - teto de 90 dias;
  - propriedade: nenhum campo proibido;
  - `nomePendente` e `nome` nunca juntos; `applyBoxNames` com caixa de `asOf` maior e sem nome apaga, e com `asOf` menor é ignorada.
- **ID-068:**
  - vetores fixos;
  - cada parte do contexto trocada faz falhar;
  - Ks errada é recusada;
  - entrega sem assinatura depois da primeira é recusada;
  - merge de `unit-gen` com as 4 propriedades;
  - privada não extraível depois da reimportação;
  - pkcs8 zerado;
  - N1: `unit_sign_pub` trocado no servidor, privada de outra chave ou `sign` com AAD trocada fazem o convite falhar com o alerta;
  - N7: vetores fixos do `ctx` (193 B), da mensagem da caixa e da mensagem da entrega;
  - N2c: merge de `names` (maior `n`, empate `on:false`) com as 4 propriedades.
- **ID-069:**
  - rotas de administração sem `units_admin` respondem 403;
  - concessão por código de recuperação errado responde 404;
  - cascata com e sem `keepMembers`;
  - travas de `gen` e `card_rev`;
  - pendente da `gen` antiga revogado;
  - inatividade;
  - rotação de M apaga aptos e revoga membros (o morador recebe `403 revoked`, `key-rotated`);
  - token cruzado entre membro e aparelho;
  - limites;
  - casos concorrentes do aceite 9;
  - restauração com e sem diário;
  - N3: aparelho sem `units_admin` com `revoke: []` não promove pendente; envelope para pendente ou revogado dá 400; envelope a mais ou a menos dá 400 ou 409;
  - N4: criador que respondeu "Não" fica sem `units_admin`; `admins/self` além do limite dá 429; evento com `via_recovery`;
  - N5 (se feito): `POST /v1/units` com aparelho desatualizado dá 409.
- **ID-070:**
  - porteiro sem permissão não vê Moradores, e a chamada direta à API recebe 403;
  - "Por mensagem" bloqueia o campo até "Ouvi por voz";
  - janelas fixas: duas gravações na mesma janela viram uma publicação;
  - cobertura de pelo menos 8;
  - recusa publicar com cartão atrás do `unit-gen`;
  - troca de M não bloqueada;
  - N2c: a troca automática mantém `names`; aparelho sem `units_admin` não acha a opção de nomes;
  - N5: registro de `kind` desconhecido cai no contador "Atualize o app", não no de suspeitos;
  - N9: depois da rotação de M, nenhum `unit-gen` antigo é reenviado.
- **ID-071:**
  - `replaceState` chamado antes de qualquer `fetch`;
  - link de outro host ou malformado é recusado;
  - parse estrito (campo extra, enum desconhecido, data futura, `asOf` menor);
  - caixa antiga não regride;
  - `gone` apaga, inclusive na varredura do IndexedDB;
  - o banco `portaria-encomendas` nunca é aberto (espião no `indexedDB.open`);
  - duas respostas 403 apagam o cache, uma só não;
  - offline mostra o cache;
  - **N2: varredura do IndexedDB** (o mesmo método do ID-039: procura o nome abreviado nos bytes brutos do banco e também no cache depois de decifrado) **depois de um cancelado** e **depois de `names:false`**: nenhum nome sobra;
  - nome some quando a caixa mais nova vem sem ele; `nomePendente` mostra o aviso.
- **ID-072:**
  - revogado não abre a caixa nova;
  - servidor devolve cartão antigo: nada é publicado nem girado;
  - `pkh` em `revoked` dentro de `members` não recebe entrega.
- **ID-073:**
  - depois da rotação, a lista de aptos aparece e nenhum envelope é enviado sem convite.

## 12. Riscos e pontos em aberto

- **Ligação `tag`→apto pelo operador** (seção 6). Está aceita e documentada. O conteúdo continua protegido.
- **Janela de 15 min do nome é fraca** (2.2.1). A abreviação e o `gone` reduzem o dano.
- **Quem tem M assina com Ks.** A resposta é a troca de M (3.6), que custa reconvidar todos os moradores.
- **Aparelho novo pode ser enganado** por um servidor com estado velho antes de receber o `unit-gen` (2.3), como em 2.6.
- **Condomínios existentes** precisam que o síndico use o código de recuperação para ganhar `units_admin`. Sem código, só pela CLI.
- **Aparelhos com versão antiga** contam `unit-gen` como suspeito. É preciso atualizar todos antes de habilitar.
- **iOS** pode apagar o banco de um PWA não instalado depois de 7 dias sem uso: o morador perde o token e precisa de convite novo.
- **Celular que nunca mais abre o app** guarda a última cópia do cache.
- **Ks antiga fixada (N6):** um morador que não viu o `403` depois de uma troca de M pode receber caixas falsas assinadas pela Ks antiga se o servidor estiver comprometido e alguém tiver o M antigo (2.4).
- **Confirmação por voz (N8)** só protege com quem o síndico conhece (3.2).
- **Ligação `rid`↔`tag` (N9)** pelo horário em que o `unit-gen` e o `rotate` mudam (3.6).
- **`kind` desconhecido em aparelhos já instalados (N5):** o contador novo só vale do ID-070 em diante. Os aparelhos de hoje continuam marcando `unit-gen` como suspeito até serem atualizados.

## 13. Rastreio das revisões de segurança

### 13.1 Primeira revisão (rev. 1 → rev. 2)

| Achado | Resolução | Onde | Item |
|---|---|---|---|
| A1 rollback ou fork do cartão | `revoked` só cresce; `unit-gen` sincronizado com merge pelo máximo; pull completo antes de girar ou publicar; limite do aparelho novo | 2.1, 2.3 | 068, 070, 072 |
| A2 porteiro se convida | `units_admin` no servidor; cascata com "Manter" | 3.0, 3.4 | 069, 070 |
| A3 troca de M | a rotação vence: apaga aptos e revoga membros; K_u sorteada; ID-073 vira reabilitação sem cripto | 3.6 | 068, 069, 070, 073 |
| M1 convite a distância | 24 h (presencial 30 min); código por voz; `replaceState`; S apagado; "Não reconheço" em destaque | 3.1, 3.2 | 070, 071 |
| M2 assinatura | Ks ECDSA P-256 embrulhada com Kw; `ksPub` na 1ª entrega; caixas e entregas assinadas | 2.1, 2.2, 2.4 | 068 |
| M3 metadados | janelas fixas de 15 min; cobertura obrigatória; seção 6 reescrita | 2.5, 6 | 070 |
| M4 LGPD | nome abreviado; cancelado sem nome; art. 7º, IX com balanceamento; `names: false`; janela fraca assumida; cache de 90 dias; apagamento no revogado | 2.2.1, 3.4, 7 | 067, 071, 074 |
| M5 inatividade | 90 dias → `inactive` + `needs_rotation` | 3.7 | 069 |
| M6 travas | `gen` no `PUT boxes` e no confirm; `card_rev` no rotate; pendentes presos à `gen` | 3.2, 3.4, 8.1 | 069 |
| B1 contexto do envelope | `ephPub`, `memberPub`, `condoId`, `tag` no HKDF e na AAD | 2.4 | 068 |
| B2 parse estrito | `onlyKeys`, enums, tamanhos, datas, `cleanText`, `asOf` | 4.1 | 071 |
| B3 privada ECDH | extraível só para embrulhar; reimportada não extraível; pkcs8 zerado | 2.4 | 068 |
| B4 PIN e persistência | README | 2.6 | 071, 074 |
| B5 enchimento | cartão de 16 KiB, envelope de 512 B | 2.1, 8.1 | 068 |
| B6 isolamento do banco | modo morador nunca abre `portaria-encomendas` | 2.6 | 071 |
| B7 rate limit | `'unit-claim'` próprio | 3.2, 8.1 | 069 |

### 13.2 Condições da aprovação (rev. 2 → rev. 3): aprovado pela segurança (rev. 2 + N1–N9)

| Condição | Resolução | Onde | Item |
|---|---|---|---|
| N1 `ksPub` adulterada no servidor | `ksPub` também dentro de `sign` (Kw + AAD); conferência interna = externa e de par assinar/verificar antes de cada primeira entrega; recusa com alerta | 2.1, 2.4 | 068 |
| N2 nome e `names` | (a) nome vem da caixa de maior `asOf`, ausência apaga, `nomePendente` explícito; (b) `names:false` assinado apaga todos os nomes; (c) `names {on, n}` no `unit-gen`, só `units_admin` muda, troca automática copia | 2.2, 2.2.1, 2.3, 4.1 | 067, 070, 071 |
| N3 troca automática sem permissão | não promove pendente; envelope para não ativo dá 400; não muda `names` | 3.0, 8.1 | 069 |
| N4 criador nem sempre é o síndico | "Este aparelho é do síndico?" na ativação; `admins/self` com o limite do `recovery/open` e evento `via_recovery` em destaque | 3.0, 8.1 | 069, 070 |
| N5 `kind` novo em app antigo | contador "Atualize o app" fora dos suspeitos; opcional `409 devices_outdated` | 1, 8.1 | 069, 070 |
| N6 Ks antiga fixada | limite documentado | 2.4, 12 | 074 |
| N7 codificação ambígua | campos de tamanho fixo e vetor de teste | 2.2, 2.4 | 068 |
| N8 confirmação por voz | limite documentado e texto na tela | 3.2, 12 | 070, 074 |
| N9 `unit-gen` órfão e ligação `rid`↔`tag` | descarte na ativação de M′; limite documentado | 3.6, 12 | 070, 074 |
