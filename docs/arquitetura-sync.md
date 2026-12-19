# Arquitetura da sincronização entre aparelhos (ID-012)

Status: desenho aprovado para quebra em itens (ID-027 em diante). Nenhum código implementado.
Ponto de partida: branch `feature/id-012-sync-desenho`, com `npm run typecheck` e `npm test` verdes (26 arquivos, 400 testes).

## 0. Decisões já tomadas (não reabrir)

- Backend próprio em Node/TypeScript + Postgres, no **servidor caseiro** do usuário, acessível pela internet.
- **Cifragem ponta a ponta**: o servidor guarda só blobs opacos e metadados mínimos não pessoais. Nunca recebe PIN, chave nem nada derivado do PIN.
- **Offline-first**: o IndexedDB continua sendo a fonte local. Sem servidor configurado, o app funciona 100% como hoje.
- A regra "sem servidor" do `CLAUDE.md` será revista (ID-039). As regras "sem terceiros, sem analytics, sem CDN" continuam valendo.

## 1. Resumo da solução

1. Cada condomínio tem um **segredo mestre M** aleatório de 256 bits. Dele saem, via HKDF, a chave de dados (AES-GCM) e a chave de ids (HMAC). Em cada aparelho, M fica guardado só embrulhado pela chave do PIN (PBKDF2, igual a hoje).
2. O servidor recebe apenas **envelopes cifrados com a chave de dados**. Os ids no servidor são HMAC, então ele não sabe se um registro é encomenda, assinatura, telefone ou ajuste. Os tamanhos são arredondados em faixas.
3. Um aparelho novo entra por **pareamento com QR** mostrado num aparelho já autorizado, ou pelo **código de recuperação** do síndico (128 bits aleatórios, impresso). Os dois são segredos aleatórios fortes, sem relação com o PIN. Por isso, um vazamento do banco não vira ataque de dicionário.
4. Cada aparelho se autentica no servidor com um **token aleatório** de 256 bits. O servidor guarda só o SHA-256 do token, e o aparelho pode ser revogado.
5. A sincronização usa uma **revisão monotônica por condomínio**: um contador na linha do condomínio, atualizado com `FOR UPDATE`. O push é condicionado à revisão base e o pull é incremental.
6. Conflitos são resolvidos por **funções puras de merge** em `src/domain/`, comutativas, associativas e idempotentes. Como efeito, o merge também resiste a "rollback", isto é, a um servidor que reenvia uma versão velha.

---

## 2. Modelo de ameaça e LGPD

### 2.1 Atores e confiança

| Ator | Confiança | Observação |
|---|---|---|
| Porteiro com o aparelho e o PIN | total | Quem opera o app |
| Servidor caseiro (API + Postgres) | **honesto, mas curioso**; pode ser comprometido | Não deve conseguir ler nem forjar dados. Pode negar serviço, apagar ou atrasar |
| Rede, provedor, proxy | não confiável | HTTPS obrigatório; o conteúdo já trafega cifrado de ponta a ponta |
| Hospedagem do PWA (ex.: Cloudflare Pages, como hoje) | confiável para o código | Quem serve o JS pode trocá-lo (ver 2.4) |
| Ladrão de aparelho | não tem o PIN | Igual a hoje (PBKDF2 + bloqueio). A revogação corta o acesso ao servidor |

### 2.2 O que o servidor vê e como foi minimizado

| Dado | Visível? | Minimização |
|---|---|---|
| Conteúdo (apto, nome, código, assinatura, telefone, ajustes) | **Não** | AES-GCM com uma chave que o servidor nunca tem |
| Tipo do registro | **Não** | O tipo vai dentro do envelope cifrado |
| Id do registro | Só um `rid` de 128 bits = HMAC(chave de ids, `tipo:id`) | Não se liga ao id local e não revela o tipo |
| Tamanho | Por faixa | Padding para 512 B, 1, 2, 4, 8 ou 16 KiB. Assinaturas vão em múltiplos de 16 KiB e continuam distinguíveis (risco aceito, ver seção 9) |
| Quando algo mudou | Ordem (`rev`) e horário da requisição | Não há coluna de horário por registro. Datas só com granularidade de **dia** (`created_on`, `last_seen_on`, `deleted_on`). O log da API não guarda IP nem corpo |
| Quantidade de registros e volume | Sim | Inevitável; há cota por condomínio |
| IP dos aparelhos | No momento da requisição | Usado só no rate limit, em memória. Não vai para log da API nem do Caddy |
| Nome do aparelho ("Celular portaria 1") | **Não** | Cifrado com a chave de dados (`label_blob`) |
| Tokens | Só o SHA-256 | Token de 256 bits: o hash não é reversível |

### 2.3 O que vaza em cada cenário

- **Vazamento só do banco (ou de um dump do `pg_dump`):** blobs cifrados, hashes de token, contagens, faixas de tamanho e a ordem das mudanças. **Nada permite força bruta do PIN**, porque o embrulho de M pelo PIN nunca sai do aparelho. O blob de recuperação está protegido por 128 bits aleatórios. Os blobs de pareamento estão protegidos por 256 bits e expiram em 5 minutos.
- **Servidor caseiro invadido (o atacante controla o código da API):** além do item anterior, o atacante passa a ver os tokens em trânsito, mas com eles só baixa mais blobs cifrados.
  - Ele **não** consegue forjar registros: o AES-GCM usa AAD = condomínio + rid, e o app descarta o que não decifra.
  - Também não forja exclusões: o tombstone também é um envelope cifrado.
  - Ele **pode** apagar dados, segurá-los ou reenviar versões antigas (ataque à disponibilidade). O merge monotônico (seção 5) impede que um aparelho regrida a um estado mais velho do que o que já viu.
  - Ele **pode** emitir respostas "aparelho revogado". Por isso, essa resposta nunca apaga dados locais (3.7).
- **Aparelho roubado:** igual a hoje. Revogar o token corta o acesso ao servidor. O aparelho continua com M embrulhado pelo PIN. A rotação de M fica fora da v1 (3.8).
- **Código de recuperação vazado:** dá acesso total, como um aparelho autorizado. Deve ficar lacrado com o síndico. Gerar um código novo invalida o anterior.

### 2.4 Separação de origens (recomendada)

O PWA continua sendo servido de onde é hoje (ex.: Cloudflare Pages, ou arquivos estáticos num subdomínio próprio). A API fica em **outra origem** (`https://api.<dominio>`). Assim, quem invadir o servidor caseiro **não** consegue trocar o JavaScript do app, que seria a única forma de capturar PIN e chave. O custo é configurar CORS (só a origem do PWA) e `connect-src` (só a origem da API).

Alternativa aceitável, mais simples e menos segura: servir o PWA pelo mesmo Caddy, ainda em origens separadas (`app.` e `api.`). A CSP continua restrita, mas invadir o servidor passa a comprometer também o código.

### 2.5 LGPD

- **Controlador e operador:** o próprio usuário (síndico ou administradora que hospeda o servidor). Não há suboperador terceiro de dados. A Let's Encrypt só emite o certificado e não vê dados. Se o usuário optar pelo Cloudflare Tunnel (6.7), a Cloudflare passa a transportar os dados, mesmo cifrados de ponta a ponta, e precisa constar no aviso aos moradores.
- **Dado novo coletado:** nenhum dado pessoal. São novos apenas metadados técnicos (ids de aparelho, rid, rev, datas por dia) e o nome do aparelho, que vai cifrado.
- **Retenção:** a regra atual continua (padrão de 180 dias após a baixa). Quem decide a expiração é o aparelho, que consegue ler a data. Na expiração, o aparelho envia um **tombstone**: o blob some do servidor na hora e resta um envelope mínimo sem dado pessoal. Os tombstones são apagados de vez após 90 dias (4.6). **Limite honesto:** se nenhum aparelho abrir o app, o servidor não expurga sozinho, porque não conhece as datas. Com uso diário, isso não acontece.
- **Telefones:** sincronizam (decisão em 4.7). A remoção feita em qualquer aparelho chega a todos, o que **melhora** o atendimento a pedidos de remoção em relação a hoje.
- **Backups do Postgres:** guardam blobs cifrados por até 30 dias (7 diários + 4 semanais). Um telefone removido pode continuar num dump, cifrado, por até 30 dias. Isso deve constar no aviso aos moradores.
- **Exportação (planilha):** não muda. Continua sem telefones e gerada só no aparelho.
- **Transparência:** o README e o aviso sugerido aos moradores passam a dizer: "os dados ficam cifrados nos aparelhos da portaria e numa cópia cifrada no servidor do condomínio, que não consegue lê-los".

---

## 3. Chaves

### 3.1 Hierarquia

```
PIN (6-12 dígitos, por aparelho)
  └─ PBKDF2-SHA256 600k + salt ──> KEK (AES-GCM, não extraível, só em memória)
                                     └─ embrulha ──> M (256 bits aleatórios, um por condomínio)
M ──HKDF-SHA256──┬─ info "pe:data:v1"   ─> chave de dados (AES-GCM 256, não extraível)
                 ├─ info "pe:rid:v1"    ─> chave de ids   (HMAC-SHA256, não extraível)
                 └─ info "pe:keyid:v1"  ─> key_id (16 bytes, público; identifica qual M está em uso)
```

- A **chave de dados** passa a ser a chave da `Session`, no lugar da chave derivada do PIN, e todo registro local é cifrado com ela. Os contextos AAD (`pkg:`, `sig:`, `contact:`, `settings`) não mudam.
- A sessão guarda só as chaves derivadas, todas não extraíveis. M existe em bytes na memória apenas por instantes, depois de o PIN ser digitado, em quatro fluxos: migração, pareamento, criação do código de recuperação e troca de PIN. Logo depois, o buffer é zerado (`fill(0)`).
- Com isso, a regra "a chave é não extraível" fica mais precisa: **as chaves de uso são não extraíveis; M só existe em claro de forma transitória nesses fluxos e nunca é gravado nem enviado sem embrulho**. Essa redação precisa entrar no `CLAUDE.md` (ID-039).

### 3.2 Cabeçalho do cofre v2 (local)

```ts
interface VaultHeaderV2 {
  version: 2;
  salt: Bytes;             // 16 bytes (PBKDF2)
  iterations: number;      // 600_000
  wrapped: EncryptedBlob;  // AES-GCM(KEK, M), AAD "vault-master:v2"
  keyId: Bytes;            // 16 bytes, HKDF de M; não é segredo
  verifier: EncryptedBlob; // AES-GCM(chave de dados, texto fixo), AAD "vault-verifier"
}
```

- **Abrir:** deriva a KEK e decifra `wrapped`. Se o GCM falhar, o PIN está errado, e o atraso progressivo atual continua igual. Depois deriva as chaves e confere o `verifier`.
- **Conferência entre abas:** `keyOpensHeader` e `sameVaultHeader` passam a comparar também `wrapped` e `keyId`. Assim, trocar o PIN numa aba continua invalidando as outras.

### 3.3 Migração do cofre atual (v1 → v2): obrigatória e preguiçosa

A migração vale para todos os aparelhos, com ou sem sincronização. Isso mantém um único caminho de código e, de quebra, a troca de PIN deixa de recifrar os registros.

1. No desbloqueio, se `meta.vault.version === 1`, o cofre abre como hoje. A chave antiga é idêntica à KEK, porque a derivação e o salt são os mesmos.
2. Gera M e deriva a chave de dados e a de ids.
3. Recifra encomendas, assinaturas, telefones e ajustes com a chave de dados. Usa a mesma máquina do `rekey`: leitura, recifragem, gravação única conferida por `fingerprint` e uma nova tentativa.
4. Na **mesma transação**, grava o cabeçalho v2, com o mesmo salt e `wrapped` = M embrulhado pela KEK.
5. Se algo falhar, nada muda: o aparelho continua v1 e tenta de novo no próximo desbloqueio.
6. Avisa as outras abas com `pin-changed`. Elas bloqueiam e pedem o PIN de novo.

### 3.4 Criação do condomínio no servidor (primeiro aparelho)

1. No servidor, o operador roda `docker compose exec api node src/cli.ts enroll`. O comando gera um **código de cadastro** de uso único: 20 caracteres base32 (~100 bits), válido por 24 h. O servidor guarda só o hash.
2. No aparelho (já v2 e desbloqueado), o porteiro vai em Ajustes, Sincronização, **Ativar**, digita o código e confirma com o PIN.
3. O app chama `POST /v1/condos {enrollCode, keyId, deviceLabel}` e recebe `{condoId, deviceId, token}`.
4. O app grava a configuração de sincronização **cifrada** (4.3), marca todos os registros como pendentes e faz o push inicial.
5. Em seguida, o app oferece **criar o código de recuperação** (3.6). É fortemente recomendado: a tela insiste até que o código seja criado ou que o porteiro escolha explicitamente "depois".

### 3.5 Pareamento de um aparelho novo

A é um aparelho já autorizado e desbloqueado; B é o aparelho novo.

1. Em A: Sincronização, **Adicionar aparelho**, confirmar com o PIN. A KEK decifra M em bytes, de forma transitória.
2. A gera um `pairingId` (UUID) e um segredo `S` de 32 bytes. Deriva `Kp = HKDF(S, "pe:pair-wrap:v1")` e `auth = HKDF(S, "pe:pair-auth:v1")`.
3. A envia `POST /v1/pairings {pairingId, authHash: SHA-256(auth), blob: AES-GCM(Kp, M, AAD "pair:v1:<pairingId>")}`. O servidor guarda isso por **5 minutos**, para uso único.
4. A mostra um QR com `pe-pair:1:<host-da-api>:<pairingId>:<S em base64url>` (menos de 120 caracteres).
5. Na tela inicial de B, o porteiro escolhe **Entrar num condomínio já sincronizado** e lê o QR. O parser é estrito: confere prefixo, versão, host igual ao da API do build, UUID e 43 caracteres base64url.
6. B chama `POST /v1/pairings/<id>/claim {auth}`. O servidor confere o hash, a validade e o uso único; após 5 tentativas erradas, o pareamento é invalidado. Se tudo confere, o servidor cria o aparelho, apaga o pareamento e devolve `{condoId, deviceId, token, blob, keyId}`.
7. B decifra M e confere que HKDF(M) = `keyId`. Depois pede o PIN **deste aparelho**, que pode ser diferente do PIN de A. Cria o cabeçalho v2 com esse M, grava a configuração e faz o pull completo.
8. A, que acompanha `GET /v1/pairings/<id>`, mostra "Aparelho conectado". Se o QR expirar, mostra "Gerar outro".

Por que passar pelo servidor em vez de pôr M direto no QR: assim o QR vale uma única vez e por 5 minutos. Uma foto da tela tirada depois não serve para nada.

Aparelho que **já tem dados** e é pareado: tratado no ID-037. Os registros locais são recifrados para o M do condomínio, marcados como pendentes e enviados, e etiquetas duplicadas são sinalizadas (5.4). Até lá, no ID-036, o pareamento exige aparelho vazio, ou oferece baixar o backup e apagar antes.

### 3.6 Código de recuperação

- `R` são 16 bytes aleatórios, mostrados como 26 caracteres base32 Crockford mais 2 de verificação, em grupos de 4 (`K7Q2-9XMA-...`). Formatação e verificação ficam em `src/domain/recovery-code.ts`, como funções puras.
- Derivações: `Kr = HKDF(R, "pe:recovery-wrap:v1")` e `auth = HKDF(R, "pe:recovery-auth:v1")`.
- Para criar, o app chama `PUT /v1/condo/recovery {authHash, blob: AES-GCM(Kr, M, AAD "recovery:v1:<condoId>")}`, com token de aparelho e PIN confirmado. O código novo **substitui** o anterior, que deixa de valer na hora.
- Para usar, na tela inicial: **Tenho o código de recuperação**. O app chama `POST /v1/recovery/claim {auth, deviceLabel}`. O servidor encontra o condomínio pelo `authHash` (índice único) e responde igual ao claim do pareamento. Daí em diante, segue o passo 7 de 3.5.
- O código aparece **uma única vez**, com botões "Copiar" e "Imprimir" (`window.print`, sem script inline). Texto na tela: "Guarde em envelope lacrado com o síndico. Quem tem este código acessa todos os dados."
- Sem o servidor, o código não recupera nada, porque os dados estão lá. Isso mantém o princípio "esqueceu o PIN = perdeu", agora com um caminho de recuperação explícito.

### 3.7 Troca de PIN e revogação

- **Troca de PIN:** é só local. Nova KEK, M embrulhado de novo, cabeçalho v2 novo. **Nenhum registro é recifrado** e os outros aparelhos não são afetados.
  - A assinatura muda para `changePin(currentPin, newPin)`, porque desembrulhar M exige o PIN atual. A UI já pede esse PIN no `ConfirmWithPin`.
  - `droppedContacts` passa a ser sempre 0. A recomendação é remover esse retorno e o aviso correspondente.
- **Revogação de aparelho:** em Sincronização, **Aparelhos**, aparece a lista com nomes (decifrados no app) e o último dia de uso. **Remover** exige o PIN e chama `DELETE /v1/devices/<id>`. O servidor marca `revoked_on` e passa a responder `403 revoked` para aquele token.
  - Qualquer aparelho autorizado pode revogar outro; o código de recuperação também. Para revogar a si mesmo, o caminho é **Sair da sincronização**.
- **Aparelho que recebe `403 revoked`:** apaga a configuração de sincronização, **mantém os dados locais** (continuam protegidos pelo PIN) e mostra "Este aparelho foi removido da sincronização". O motivo: um servidor comprometido pode mandar "revogado" para todos. Se essa resposta apagasse dados, um invasor conseguiria destruir os dados de todos os aparelhos.

### 3.8 Rotação de M: fora da v1

Um aparelho revogado ainda conhece M. Isso só importa se ele também conseguir os blobs, o que exige comprometer o servidor, já que o token dele foi recusado. A rotação (M novo, recifrar e reenviar tudo, depois reparear ou distribuir M' embrulhado por M) fica para o ID-040. O `key_id` já está no esquema e no protocolo (`X-Key-Id`) para que ela não exija mudar o formato.

---

## 4. Protocolo de sincronização

### 4.1 Esquema (migration `0001_init.sql`)

```sql
CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_on date NOT NULL DEFAULT current_date);

CREATE TABLE enroll_codes (
  code_hash  bytea PRIMARY KEY,                 -- sha256
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false
);

CREATE TABLE condos (
  id                 uuid PRIMARY KEY,
  key_id             bytea NOT NULL CHECK (length(key_id) = 16),
  rev                bigint NOT NULL DEFAULT 0, -- contador por condomínio
  gc_rev             bigint NOT NULL DEFAULT 0, -- tombstones com rev <= gc_rev já foram apagados
  bytes_used         bigint NOT NULL DEFAULT 0,
  recovery_auth_hash bytea UNIQUE,
  recovery_blob      bytea,
  created_on         date NOT NULL DEFAULT current_date
);

CREATE TABLE devices (
  id           uuid PRIMARY KEY,
  condo_id     uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  label_blob   bytea NOT NULL CHECK (length(label_blob) <= 512),
  created_on   date NOT NULL DEFAULT current_date,
  last_seen_on date NOT NULL DEFAULT current_date,
  revoked_on   date
);

CREATE TABLE records (
  condo_id   uuid    NOT NULL REFERENCES condos ON DELETE CASCADE,
  rid        bytea   NOT NULL CHECK (length(rid) = 16),
  rev        bigint  NOT NULL,
  blob       bytea   NOT NULL,                  -- iv(12) || ciphertext+tag
  deleted    boolean NOT NULL DEFAULT false,    -- tombstone: blob é um envelope mínimo
  deleted_on date,
  PRIMARY KEY (condo_id, rid)
);
CREATE UNIQUE INDEX records_by_rev ON records (condo_id, rev);

CREATE TABLE pairings (
  id         uuid PRIMARY KEY,
  condo_id   uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  auth_hash  bytea NOT NULL,
  blob       bytea NOT NULL CHECK (length(blob) <= 256),
  expires_at timestamptz NOT NULL,
  failures   int NOT NULL DEFAULT 0,
  claimed_by uuid                               -- aparelho criado (para A ver "conectado")
);
```

**Por que um contador na linha do condomínio, e não um `bigserial` global.** Com `bigserial`, duas transações concorrentes podem confirmar fora da ordem da sequência: a rev 11 confirma antes da 10. Um pull feito nesse intervalo vê a 11, avança o cursor e **perde a 10 para sempre**. Com `SELECT rev FROM condos WHERE id=$1 FOR UPDATE`, os pushes de um mesmo condomínio são serializados, e cada rev nova é atribuída dentro da transação que trava a linha. Resultado: sequência sem buracos e na ordem de confirmação. Com dezenas de gravações por hora, a contenção é irrelevante.

### 4.2 Envelope (o conteúdo de `blob`)

Texto claro antes de cifrar:

```
[u32 big-endian: tamanho do JSON][JSON UTF-8][zeros até completar a faixa]
JSON = { "v": 1, "kind": "pkg"|"sig"|"contact"|"condo-settings", "id": string, "deleted"?: true, "body"?: ... }
```

- **Cifragem:** AES-GCM com a chave de dados, IV aleatório de 12 bytes e AAD = `sync:v1:<condoId>:<rid em hex>`.
- **Recebimento:** decifra, lê o tamanho e faz o parse estrito (`parseEnvelope`, em `src/domain/sync-envelope.ts`). Confere `HMAC(kind:id) === rid`. Em seguida valida o corpo com os parsers existentes (`parsePackage`, `parseContactRecord`) ou o novo `parseCondoSettings`. O tipo `sig` leva o PNG em base64, até 256 KiB.
- **Falha** (não decifra, não valida ou o rid não confere): o registro é **ignorado** e o dado local é mantido. Um contador "registros ilegíveis do servidor" aparece em Sincronização. A falha nunca trava a sincronização.

### 4.3 Estado de sincronização no aparelho (IndexedDB v3)

- **Store novo `sync`:** chave `rid` (hex), valor `{ rev: number, dirty: boolean }`. Não guarda id local nem tipo, portanto nenhum dado pessoal em claro. O app calcula id local → rid com HMAC na hora, e obtém rid → id local a partir do envelope.
- **`meta['sync-config']`:** um `StoredRecord` cifrado com a chave de dados (AAD `sync-config`), com `{condoId, deviceId, token, cursor, settingsRid}`. Como o token fica cifrado, copiar o IndexedDB sem o PIN não dá acesso ao servidor.
- **Sincronização desligada:** a `Session` nem toca no store `sync`. O comportamento é idêntico ao de hoje.

### 4.4 Push

1. Toda gravação da `Session` marca `dirty: true` nos rids afetados, **na mesma transação** (o store `sync` entra no `atomicWrite`). Isso vale para `receive`, `deliver`, `close`, `moveToUnit`, contatos, ajustes do condomínio e `purgeExpired`. O HMAC é calculado antes, porque o `fill` é síncrono.
2. O motor junta até 100 pendentes ou 2 MiB, mandando **as assinaturas antes das encomendas**. Para cada pendente, monta o envelope a partir do registro local já decifrado, com `baseRev` = rev conhecida (0 se o registro é novo).
3. No servidor, tudo numa transação: `FOR UPDATE` no condomínio e, para cada item, comparação com a rev atual. Se for igual, grava com `rev = ++condos.rev`. Se for diferente, devolve `conflict` com a versão atual.
4. **Resposta `ok`:** o aparelho grava `{rev, dirty: false}`, desde que o registro local não tenha mudado durante o envio. A conferência é pelo IV, como no cache do ID-025. Se mudou, o registro continua `dirty`.
5. **Resposta `conflict`:** o aparelho decifra a versão do servidor e aplica `merge(local, remoto)`. Grava o resultado localmente com `rev` = rev remota e `dirty` = (merge ≠ remoto), e envia o merge na próxima volta, já com a base certa. Como o merge é determinístico e monotônico, cada registro converge em no máximo duas voltas.

### 4.5 Pull

- `GET /v1/sync/pull?since=<cursor>&limit=500` devolve as mudanças com `rev > since`, em ordem crescente, em páginas limitadas por quantidade e por 4 MiB.
- Para cada mudança: se o rid local está `dirty`, aplica o merge e mantém `dirty` se o resultado for diferente do remoto. Senão, aplica a versão remota.
- As gravações locais passam pela `Session`, ou seja, pela fila e pela trava entre abas que já existem. O cursor só avança depois de a página inteira estar gravada.
- A paginação por rev continua consistente com escrita concorrente: um registro alterado durante a paginação ganha rev maior e aparece numa página seguinte.
- **Cursor velho demais:** se `since < gc_rev`, a resposta é `410 resync_required`. O aparelho recomeça com `since=0&full=1`, que traz só registros vivos, e **reconcilia** ao final:
  - registro local com `rev > 0`, não `dirty` e ausente do servidor é apagado (outro aparelho o expurgou);
  - registro `dirty` é enviado.

### 4.6 Exclusões, tombstones e retenção (LGPD)

- **Origem das exclusões:** a única forma de excluir uma encomenda é o expurgo por retenção (`purgeExpired`). O "Desfazer" já é um cancelamento (`close(..., 'cancelado')`) e continua assim. "Apagar tudo" e "Sair da sincronização" são ações locais e não enviam nada ao servidor.
- **Como o expurgo propaga:** o expurgo envia `{kind, id, deleted: true}` para a encomenda e também para a assinatura dela, quando nenhuma outra encomenda a referencia. O servidor troca o blob pelo tombstone (~512 bytes, sem dado pessoal) e grava `deleted_on = hoje`. O conteúdo some do servidor na hora.
- **O tombstone sempre vence** no merge de encomendas e assinaturas. Ele só existe para registros baixados e expirados, que não aceitam mais edição. Um aparelho offline com uma versão antiga recebe o tombstone no pull e apaga o registro localmente.
- **Coleta de tombstones:** um job diário na API apaga os tombstones com `deleted_on < hoje - 90 dias` e atualiza `gc_rev` com a maior rev apagada. Um aparelho que ficou mais de 90 dias sem sincronizar cai no fluxo 410 e reconcilia.
- **Retenção compartilhada:** `retentionDays` vira ajuste do condomínio e sincroniza (4.7), para todos expurgarem pela mesma regra. Enquanto o ajuste não converge, um aparelho pode expurgar antes dos outros. O tombstone dele vence, o que é aceitável para uma regra de minimização.
- **Backup local × sincronização:** restaurar um backup num aparelho sincronizado **desliga a sincronização** desse aparelho, com aviso antes. Sem isso, um backup antigo ressuscitaria no servidor registros expurgados e telefones removidos. Para voltar a sincronizar, há dois caminhos:
  - parear de novo, recebendo os dados do servidor;
  - usar o backup como base de um **condomínio novo** (caso em que o servidor foi perdido).

### 4.7 O que sincroniza

| Dado | Sincroniza? | Regra |
|---|---|---|
| Encomendas | Sim | Merge da seção 5 |
| Assinaturas | Sim | Imutáveis (id novo por entrega). O tombstone vence. Sem a assinatura ainda sincronizada, o histórico mostra "Assinatura ainda não sincronizada" |
| Telefones | **Sim** | Servem para avisar de qualquer aparelho; vão cifrados de ponta a ponta e a remoção propaga. `rid = HMAC("contact:" + BLOCO|APTO)`, um por apartamento. A remoção é um envelope `{entries: [], deleted: true, updatedAt}`, ou seja, **exclusão lógica sem telefone**, que entra no LWW. O LWW decide por `updatedAt`, com desempate pelo maior `deviceId` |
| Ajustes do condomínio: `retentionDays`, `autoLockMinutes`, `unitList` | Sim | Um registro `condo-settings` com LWW por `updatedAt`, desempate por `deviceId` |
| Ajustes do aparelho: `lastBlock`, `lastOperator`, `lastBackupAt` | **Não** | São do turno e do aparelho. O tipo `Settings` local não muda: a camada de sincronização lê e grava só o subconjunto do condomínio |
| Bloqueio por tentativas, cabeçalho do cofre | Não | Locais por definição |

---

## 5. Resolução de conflitos (domínio puro)

O merge fica num arquivo novo, `src/domain/merge.ts`, sem DOM, sem IndexedDB e sem relógio (`now` não entra). Propriedades obrigatórias, verificadas por testes de propriedade:

- **comutativa:** `merge(a,b) = merge(b,a)`;
- **associativa**;
- **idempotente:** `merge(a,a) = a`;
- **monotônica:** o status nunca volta de baixado para aguardando, e eventos nunca somem.

### 5.1 `mergePackage(a, b)` (mesmo `id`)

1. **Eventos:** união com deduplicação pela tupla `(at, by, action, detail)`, ordenada por `at` e depois pela tupla. **A trilha de auditoria nunca perde evento.**
2. **Status:**
   - Aguardando × baixado: vence o baixado. Exemplo: o "Desfazer" (cancelado) de um aparelho contra o "aguardando" do outro.
   - Dois baixados **iguais** (mesmo status e mesma `signatureId`, ou mesmo motivo): é a mesma baixa vista duas vezes.
   - Dois baixados **diferentes**:
     - `entregue` vence `devolvido` e `cancelado`, porque a assinatura é prova física da retirada;
     - entre dois `entregue`, vence o de menor `deliveredAt`, com desempate pela menor `signatureId`;
     - entre `devolvido` e `cancelado`, vence o de menor `deliveredAt`, com desempate lexicográfico por `status` e depois por `closedReason`.
   - Os campos de fechamento (`deliveredAt`, `deliveredBy`, `pickedUpBy`, `signatureId`, `closedReason`) vêm **todos** do vencedor. Não se misturam campos das duas versões.
   - A assinatura do perdedor, se houver, vai para o novo campo opcional **`extraSignatureIds?: string[]`** (ordenado, sem repetição). Assim ela não vira órfã e continua visível no histórico: "Houve duas baixas desta encomenda em aparelhos diferentes". `parsePackage` e o backup aceitam o campo, e o expurgo apaga essas assinaturas junto com a encomenda.
3. **Bloco e apto:** vêm do `apto_alterado` de maior `(at, by, detail)`, ou da criação se não houver nenhum. Isso vale mesmo se a encomenda foi baixada em paralelo; os eventos mostram as duas coisas.
4. **Campos imutáveis** (`code`, `carrier`, `recipientName`, `receivedAt`, `receivedBy`): só divergem se houver dado corrompido. Nesse caso, fica a versão de menor `receivedAt`, com desempate pelo menor JSON canônico.
5. **Relógios divergentes** entre aparelhos só mudam **qual** fechamento vence em empates raros. A convergência não é afetada, porque a regra é determinística (risco na seção 9).

### 5.2 `mergeContact` e `mergeCondoSettings`

LWW por `(updatedAt, deviceId)`. O `deviceId` vai no corpo do envelope, não no registro local. A remoção é uma versão como outra qualquer, com `entries` vazio.

### 5.3 Tombstone

`mergeWithTombstone(local, tombstone) = tombstone` para `pkg` e `sig`. Não existe tombstone de telefone nem de ajustes.

### 5.4 Mesma etiqueta recebida em dois aparelhos offline

Cada aparelho gera um id diferente, então não há conflito de merge: os dois registros ficam `aguardando` com o mesmo `code`. **Não há fusão automática**, porque os aptos podem ser diferentes e só o porteiro sabe qual está certo.

- A função pura `findPendingDuplicates(packages)`, no domínio, agrupa as encomendas pendentes por `code`.
- Em "Na portaria" e na busca aparece o aviso "Etiqueta registrada 2 vezes (outro aparelho)", com um toque para **Cancelar a repetida** (`close(id, 'cancelado', 'Repetida (sincronização)')`). A sugestão de qual cancelar é a de maior `receivedAt`, com desempate pelo id.
- O `receive()` continua barrando a duplicata local na hora, como hoje.

---

## 6. Mudanças por camada

### 6.1 `src/domain/` (puro)

- `merge.ts`: `mergePackage`, `mergeContact`, `mergeCondoSettings`, `mergeWithTombstone`.
- `sync-envelope.ts`: tipos, `parseEnvelope` estrito e faixas de padding. Só as regras de tamanho; os bytes ficam no crypto.
- `recovery-code.ts`: formato e dígitos de verificação do código.
- `pairing-qr.ts`: `formatPairingQr` e `parsePairingQr`, estritos e com tamanho limitado. Fica separado do `label.ts`, que continua aceitando só `[A-Za-z0-9-_.]`.
- `duplicates.ts`: `findPendingDuplicates`.
- `types.ts` e `package-parse.ts`: campo opcional `extraSignatureIds`. Novo tipo `CondoSettings`, que é o subconjunto de `Settings` mais `updatedAt`.
- `sync-status.ts`: texto do indicador ("Sincronizado há 2 min", "Sem conexão: 3 alterações a enviar").

### 6.2 `src/crypto/` (não importa `db` nem `ui`)

- `vault.ts`:
  - novos: `VaultHeaderV2`, `createVaultV2(pin, master?)`, `openVaultV2(pin, header)` (devolve as chaves derivadas), `rewrapMaster(currentPin, newPin, header)`, `unwrapMasterBytes` (uso restrito a pareamento e recuperação) e `migrateFromV1`;
  - `openVault` e `createVault` v1 continuam, para a migração e para backups v1 e v2.
- `keys.ts` (novo): HKDF de M, `deriveSecretKeys(S, contexto)` para pareamento e recuperação, `hmacRid`, `sha256`.
- `envelope.ts` (novo): `sealEnvelope` e `openEnvelope`, que cuidam do padding, do AES-GCM e da AAD `sync:v1:...`.

### 6.3 `src/db/`

- **`database.ts`:** `DB_VERSION = 3`, com o store `sync`. O upgrade não toca nos dados, no mesmo padrão das versões anteriores.
- **`session.ts`:**
  - `Session.open(db, keys)` passa a receber a chave de dados e a de ids;
  - as gravações marcam `dirty` quando a sincronização está configurada;
  - novos `applyRemote(changes)` (dentro de `exclusive`, usa o merge do domínio) e `refresh()`;
  - `changePin(currentPin, newPin)` só reembrulha M;
  - `initializeVault` passa a criar cofres v2.
- **`sync-engine.ts` (novo):**
  - ciclo de push e pull com **transporte injetado** (`SyncTransport`; nos testes, um servidor falso em memória);
  - trava entre abas `portaria-sync` (Web Locks com `ifAvailable`, para só uma aba sincronizar);
  - recuo exponencial de 5 s a 5 min.
- **`sync-transport.ts` (novo):**
  - `fetch` para a origem fixa do build, com timeout de 15 s, `credentials: 'omit'`, `cache: 'no-store'`, `Authorization: Bearer` e `X-Key-Id`;
  - validação estrita da resposta (tamanhos, base64, tipos) antes de qualquer decifragem.
- **`sync-setup.ts` (novo):** criar condomínio, parear (dos dois lados), recuperar, sair, revogar.
- **`backup.ts`:**
  - o **backup v3** traz o cabeçalho v2 (`vault` com `version: 2`, `wrapped` e `keyId`) e os mesmos registros de hoje;
  - v1 e v2 continuam restauráveis e migram no desbloqueio seguinte;
  - o backup **não leva** `sync` nem `sync-config`, porque o token é credencial;
  - a restauração continua validando PIN e integridade antes de apagar. Com a sincronização ligada, avisa que vai desligá-la (4.6).
- **`coordination.ts`:**
  - nova mensagem `data-changed`, sem dado, emitida depois de um pull que gravou algo; as outras abas reagem com `session.refresh()`;
  - `parseMessage` passa a aceitar a mensagem nova.

### 6.4 `src/ui/`

- **Ajustes, card "Sincronização":** só aparece se o build tem origem de API. Três estados:
  - desligado: botão **Ativar** (pede o código de cadastro);
  - ligado: status, **Sincronizar agora**, **Adicionar aparelho** (QR), **Aparelhos**, **Código de recuperação**, **Sair da sincronização**;
  - removido: mensagem.
- **Auth, na primeira vez:** além de "Criar PIN", as opções **Entrar com QR de outro aparelho** e **Usar código de recuperação**. A leitura do QR reaproveita o `Scanner` (ZXing, carregado sob demanda).
- **Cabeçalho:** indicador discreto de sincronização.
- **Histórico:** aviso de baixa dupla e assinatura extra.
- **Na portaria:** aviso de etiqueta repetida.
- **Gerador de QR:** carregado sob demanda e montado sem `innerHTML`, em `<canvas>` ou com elementos Preact `<svg>`. Duas opções:
  - `qrcode-generator` (~20 KB minificado, MIT, sem dependências), com import dinâmico (**recomendado**, com justificativa no PR);
  - um gerador próprio de ~300 linhas.

### 6.5 CSP, CORS, service worker, offline

- **Origem da API definida no build:** `VITE_SYNC_ORIGIN=https://api.exemplo.com.br`.
  - O `vite.config.ts` valida a forma `https://host[:porta]`, sem caminho, e falha o build se estiver errada.
  - A origem vai para `connect-src 'self' <origem>` na meta CSP. Um plugin gera `dist/_headers` com a mesma origem (hoje esse arquivo é estático em `public/`).
  - **Sem a variável, a CSP fica idêntica à de hoje** e a sincronização não aparece.
  - A origem **não é configurável no app**. Isso impede apontar o app para um servidor arbitrário e mantém a CSP fechada.
- **CORS na API:**
  - `Access-Control-Allow-Origin` só para `ALLOWED_ORIGIN`, sem credentials;
  - métodos `GET, POST, PUT, DELETE`;
  - cabeçalhos permitidos `Authorization, Content-Type, X-Key-Id`;
  - `Max-Age: 600`.
- **Service worker:** **sem mudança** com a API em outra origem, porque o `sw.js` já ignora outras origens e métodos diferentes de GET.
  - Na opção de mesma origem (não recomendada), seria obrigatório o SW ignorar `/api/`, já que hoje ele guarda em cache os GET da própria origem.
  - Na v1 não há sincronização em segundo plano: ela precisa das chaves, então só roda com o app desbloqueado.
- **Offline:** tudo continua gravando localmente. O motor tenta sincronizar no evento `online`, ao desbloquear, depois de cada gravação (debounce de 2 s) e a cada 60 s com a aba visível.

### 6.6 Servidor (`server/`)

- **Execução:** `server/package.json` próprio, Node 24 LTS rodando TypeScript direto (type stripping nativo, `erasableSyntaxOnly`). Não há passo de build em produção.
- **Dependências:**
  - runtime: **só `pg`**. O HTTP usa `node:http` com um roteador próprio (~10 rotas), limite de corpo aplicado no stream e validação manual no estilo do app. Fastify ou Express trariam dezenas de pacotes transitivos para 10 rotas;
  - desenvolvimento: `typescript`, `vitest`, `@electric-sql/pglite`, `@types/node`, `@types/pg`.
- **Testes:**
  - padrão: **PGlite**, um Postgres real em WASM, rodando em processo. Funciona no Windows do usuário e no CI sem Docker, com o mesmo SQL e as migrations reais;
  - CI: um job extra roda a suíte contra **Postgres 17 em Docker** (service container), mais os testes de concorrência (duas conexões disputando o `FOR UPDATE`), que o PGlite não cobre por ter conexão única;
  - pg-mem foi descartado: não implementa `FOR UPDATE` nem transações reais;
  - o código fala com o banco por uma interface mínima (`query`, `transaction`), com dois adaptadores: `pg.Pool` e PGlite.
- **Migrations:** SQL numerado (`server/migrations/0001_init.sql`...), aplicado no boot sob `pg_advisory_lock` e registrado em `schema_migrations`. Arquivos publicados nunca são editados.
- **Rate limit:** em memória (balde de fichas). O IP vem de `X-Forwarded-For` **só** quando a conexão chega do Caddy pela rede interna do compose.
  - geral: 120 req/min por IP e 60 req/min por aparelho;
  - `POST /v1/condos`: 5/h por IP;
  - claim de pareamento: 10/h por IP;
  - claim de recuperação: 5/h por IP e 20/dia no total;
  - acima do limite: `429` com `Retry-After`.
- **Logs:** uma linha por requisição com método, rota-modelo, status e duração. Nunca IP, token, corpo ou ids.
- **Container:** usuário não-root, sistema de arquivos read-only, sem porta publicada (só o Caddy publica).

### 6.7 Entrega no servidor caseiro

`server/deploy/docker-compose.yml`:

- **`db`:** `postgres:17-alpine` fixado por digest, volume nomeado, **sem porta publicada**, senha em `secrets/`.
- **`api`:** `node:24-alpine` fixado por digest, `read_only: true`, `user: node`. Variáveis `DATABASE_URL`, `ALLOWED_ORIGIN` e `TRUST_PROXY=caddy`. Healthcheck em `/healthz`.
- **`caddy`:** `caddy:2-alpine` nas portas 80 e 443. O `Caddyfile` define `api.<dominio> { reverse_proxy api:8080 }`, HSTS, log desligado (ou sem IP) e corpo máximo de 4 MiB.
- **`backup`:** a mesma imagem do Postgres, com um laço diário de `pg_dump -Fc` em `./backups`. Mantém 7 diários e 4 semanais. Inclui instrução de restauração e um teste de restauração.

**Exposição recomendada: domínio próprio (ou DuckDNS, gratuito) + Caddy com Let's Encrypt**, redirecionando as portas 443 e 80 no roteador. Não põe nenhum terceiro no caminho dos dados, e o certificado se renova sozinho.

- **Se houver CGNAT** (comum em fibra residencial): a alternativa é o **Cloudflare Tunnel**, gratuito e sem porta aberta. Os dados continuam cifrados de ponta a ponta, mas a Cloudflare vê tokens, horários e IPs. Ela passa a ser transportadora de dados e precisa constar no aviso LGPD. A decisão é do usuário (seção 9).
- **Tailscale** foi descartado como padrão, porque exige o app instalado em cada celular da portaria.

---

## 7. API HTTP (v1)

Formato geral:

- JSON em UTF-8, binários em base64 padrão e `rid` em hex (32 caracteres);
- corpo de até 2 MiB (o Caddy aceita até 4 MiB);
- erros no formato `{"error":"<codigo>"}`, sem detalhes internos.

| Método e rota | Auth | Corpo | Resposta |
|---|---|---|---|
| `GET /healthz` | — | — | `200 {"ok":true}` (testa o banco com `SELECT 1`) |
| `POST /v1/condos` | código de cadastro | `{enrollCode, keyId(b64,16), deviceLabel(b64,≤512)}` | `201 {condoId, deviceId, token(b64url,32)}` |
| `GET /v1/devices` | token | — | `200 {devices:[{id, label, createdOn, lastSeenOn, revokedOn?, self}]}` |
| `PUT /v1/devices/me` | token | `{label}` | `204` |
| `DELETE /v1/devices/:id` | token | — | `204`; `409 cannot_revoke_self` |
| `DELETE /v1/devices/me` | token | — | `204` (sair da sincronização) |
| `POST /v1/pairings` | token | `{pairingId(uuid), authHash(b64,32), blob(b64,≤256)}` | `201 {expiresAt}`; no máximo 3 ativos por condomínio |
| `GET /v1/pairings/:id` | token (mesmo condomínio) | — | `200 {status:"waiting"\|"claimed"\|"expired"}` |
| `POST /v1/pairings/:id/claim` | `auth` no corpo | `{auth(b64,32)}` | `200 {condoId, deviceId, token, keyId, blob}`; `404 not_found` sempre igual (inexistente, expirado, usado ou bloqueado) |
| `PUT /v1/condo/recovery` | token | `{authHash, blob(≤256)}` | `204` (substitui o anterior) |
| `POST /v1/recovery/claim` | `auth` no corpo | `{auth(b64,32), deviceLabel}` | igual ao claim de pareamento; `404 not_found` |
| `POST /v1/sync/push` | token + `X-Key-Id` | `{changes:[{rid, baseRev, blob(b64), deleted?:true}]}`, de 1 a 100 itens | `200 {results:[{rid,status:"ok",rev} \| {rid,status:"conflict",current:{rev,blob,deleted}}], head}` |
| `GET /v1/sync/pull?since=N&limit=L[&full=1]` | token + `X-Key-Id` | — | `200 {changes:[{rid, rev, blob, deleted}], next, hasMore, head}` |

**Limites:**

- blob entre 28 e 262 172 bytes: registros comuns ficam até 16 KiB depois do padding; assinaturas até 256 KiB mais overhead;
- `limit` até 1000, e cada página até 4 MiB;
- cota por condomínio de 2 GiB e 300 mil registros (`507 quota_exceeded`);
- `baseRev` deve ser um inteiro entre 0 e a rev atual;
- `rid` repetido no mesmo push retorna `400`.

**Erros:**

| Status | Código | Quando |
|---|---|---|
| 400 | `bad_request` | corpo inválido |
| 401 | `unauthorized` | token ausente ou desconhecido |
| 403 | `revoked` | aparelho revogado |
| 404 | `not_found` | recurso inexistente |
| 409 | `key_mismatch` | `X-Key-Id` diferente do do condomínio |
| 409 | `cannot_revoke_self` | aparelho tentando revogar a si mesmo |
| 410 | `resync_required` | cursor mais velho que `gc_rev` |
| 413 | `too_large` | corpo acima do limite |
| 429 | `rate_limited` | limite excedido (com `Retry-After`) |
| 503 | `unavailable` | banco fora do ar |

O cliente trata 5xx e falhas de rede como "tentar depois", sem perder nada local.

---

## 8. Backlog (ID-027 em diante)

Cada item é entregável e testável sozinho. O usuário **só vê a sincronização a partir do ID-035**. Os itens ID-028 a ID-031 não dependem do servidor e podem andar em paralelo ao ID-027.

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

Depois da v1: **ID-040 Rotação da chave mestra após revogação** (G).

---

## 9. Riscos e fora do escopo

### Riscos

- **Migração obrigatória do cofre (ID-030):** é uma transação grande, do mesmo tamanho da troca de PIN atual. Mitigação: reaproveitar a máquina de `fingerprint` com nova tentativa, mais teste com mais de 5 mil encomendas.
- **Relógios divergentes:** decidem empates no LWW e no "primeiro fechamento". O sistema sempre converge, mas pode escolher o que um humano consideraria errado. Mitigação: a trilha de auditoria preserva tudo e o aviso de baixa dupla aparece.
- **Expurgo depende de algum aparelho abrir o app:** sem uso, os blobs expirados continuam no servidor, cifrados.
- **Tamanho da assinatura é distinguível:** o servidor consegue estimar quantas retiradas houve e quando. Aceito na v1, porque padronizar tudo em 256 KiB multiplicaria o tráfego.
- **Servidor comprometido:** pode apagar ou segurar dados, e entregar estado antigo a um aparelho **novo**. Os aparelhos que já sincronizaram não regridem. O lembrete de backup local continua como está.
- **Origem da API fixa no build:** trocar o domínio exige gerar o PWA de novo. É o preço de manter a CSP fechada.
- **Perder o código de recuperação e todos os aparelhos ao mesmo tempo** significa perder os dados. É intencional.
- **CGNAT:** pode impedir a exposição recomendada.

### Precisam de decisão do usuário

1. Aval para a nova redação do `CLAUDE.md` (ID-039).
2. Domínio e existência de CGNAT. Se houver CGNAT, aceitar ou não o Cloudflare Tunnel.
3. Onde hospedar o PWA. A recomendação é separado do servidor caseiro, como hoje.

### Fora do escopo da v1

- rotação de M (ID-040);
- sincronização em segundo plano no service worker;
- notificações push;
- papéis diferentes por aparelho;
- painel web no servidor;
- vários condomínios por aparelho;
- pareamento sem câmera (código digitável);
- exportação a partir do servidor;
- expurgo feito pelo servidor;
- assinatura ICP-Brasil.
