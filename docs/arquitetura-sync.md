# Arquitetura da sincronização entre aparelhos (ID-012)

Status: desenho revisado após a revisão de segurança (rev. 2). Nenhum código do app foi implementado. O esqueleto do servidor é o ID-027, em andamento por outro dev.
Base: branch `feature/id-012-sync-desenho`. No início, `npm run typecheck` e `npm test` estavam verdes (26 arquivos, 400 testes).
A seção 10 relaciona cada achado da revisão ao ponto do documento que o resolve.

## 0. Decisões já tomadas (não reabrir)

- Backend próprio em Node/TypeScript + Postgres, no **servidor caseiro** do usuário, acessível pela internet.
- **Cifragem ponta a ponta.** O servidor guarda só blobs opacos e metadados mínimos não pessoais. Ele nunca recebe PIN, chave, nem nada derivado do PIN.
- **Offline-first.** O IndexedDB continua sendo a fonte local. Sem servidor configurado, o app funciona como hoje.
- **CLAUDE.md.** A regra "sem servidor" será reescrita no ID-041; o usuário já autorizou ao aprovar o servidor. Continuam valendo: sem terceiros, sem analytics, sem CDN.

## 1. Resumo da solução

1. **Chave mestra.** Cada condomínio tem um **segredo mestre M** aleatório de 256 bits. Dele derivam, via HKDF, a chave de dados (AES-GCM) e a chave de ids (HMAC). Em cada aparelho, M fica embrulhado pela chave do PIN (PBKDF2). No desbloqueio, M é desembrulhado direto para uma chave HKDF não extraível.
2. **O que o servidor guarda.** Apenas envelopes cifrados. Os ids são HMAC e os tamanhos vão em faixas fixas.
3. **Entrada de aparelho novo.** Por **pareamento em duas etapas**: QR + código de confirmação mostrado no aparelho que autoriza. Ou pelo **código de recuperação** do síndico, com 128 bits aleatórios. Nenhum segredo é derivado de PIN, então vazar o banco não abre ataque de dicionário.
4. **Autenticação.** Cada aparelho tem um **token aleatório** de 256 bits gerado no próprio aparelho; o servidor guarda só o hash. Há revogação e, após revogar, **rotação de M na v1**.
5. **Sincronização.** Revisão monotônica por condomínio, com `FOR UPDATE` e **`epoch`**, que detecta restauração do banco. O push leva a revisão base e o pull é incremental.
6. **Merge sempre.** O pull aplica `merge(local, remoto)` sempre que existe versão local. O merge é comutativo, associativo, idempotente e monotônico, então servidor nenhum faz o aparelho regredir.
7. **Nenhuma resposta do servidor apaga dado local** (401, 403, 410, ausência de registro, epoch novo). Só um tombstone cifrado apaga, e mesmo assim só registros baixados há 30 dias ou mais.

---

## 2. Modelo de ameaça e LGPD

### 2.1 Atores e confiança

| Ator | Confiança | Observação |
|---|---|---|
| Porteiro com o aparelho e o PIN | total | É quem opera o app. |
| Servidor caseiro (API + Postgres) | **honesto, mas curioso**; pode ser comprometido | Não pode ler nem forjar dados. Pode negar serviço, apagar, atrasar ou voltar a uma versão antiga. |
| Rede, provedor, proxy | não confiável | HTTPS obrigatório e conteúdo cifrado ponta a ponta. |
| Hospedagem do PWA | confiável para o código | Quem serve o JS pode trocá-lo (ver 2.5). |
| Quem obtém o aparelho | não sabe o PIN | Ver 2.4: agora tem M sob o PIN. |
| Quem tem M (aparelho autorizado, inclusive um já revogado) | parcial | Consegue forjar registros e eventos válidos: a auditoria **não é autenticada por aparelho** (2.6). |

### 2.2 O que o servidor vê, com precisão

| Dado | Visível? | Detalhe e minimização |
|---|---|---|
| Conteúdo (apto, nome, código, assinatura, telefone, ajustes, rótulo do aparelho, eventos de auditoria) | **Não** | AES-GCM com chave que o servidor nunca recebe. |
| Tipo do registro | **Não** | O tipo vai dentro do envelope. |
| `rid` | Sim | 128 bits = HMAC(chave de ids, `tipo:id`). Estável por registro: o servidor vê **quantas vezes cada registro mudou**, não o quê. |
| Tamanho | Por faixa | Faixas de 512 B, 1, 2, 4, 8 e 16 KiB. Assinaturas em múltiplos de 16 KiB, e por isso distinguíveis. Tombstones têm tamanho fixo de 512 B. |
| Ordem e momento das mudanças | Sim | A `rev` dá a ordem. O horário da requisição só existe na memória do processo. Nenhuma coluna guarda horário, só datas por dia: `created_on`, `last_seen_on`, `revoked_on`, `deleted_on` e eventos de segurança. |
| Qual aparelho fez cada requisição | Sim, enquanto a requisição dura | O token identifica o aparelho. Não fica gravado por registro: `records` não tem `device_id`. |
| Número de aparelhos, datas de cadastro e de revogação, pareamentos e uso do código de recuperação | Sim, por dia | Tabelas `devices` e `security_events`. |
| Volume, contagem, `epoch`, `key_id` | Sim | Inevitável. Há cota por condomínio. |
| IP | Durante a requisição | Fica só no rate limit, em memória. Nada de IP em log da API, do Caddy ou do Postgres (2.7). |
| Tokens, códigos de cadastro e de recuperação | Só SHA-256 | Têm 100 a 256 bits aleatórios, então o hash não é reversível. |

### 2.3 Se só o banco vazar (ou um `pg_dump`)

O atacante obtém blobs cifrados, hashes, contagens, faixas de tamanho, ordem das mudanças e datas por dia.

**Não há nada que permita força bruta do PIN**, porque o embrulho de M pelo PIN nunca sai do aparelho. Os demais segredos também resistem:

- recuperação: 128 bits aleatórios;
- pareamento: 256 bits, com validade de 5 minutos;
- tokens: 256 bits.

### 2.4 Se um aparelho for roubado (o cenário mudou em relação a hoje)

Hoje, quem extrai o IndexedDB e quebra o PIN por força bruta obtém **só os dados daquele aparelho**. Com sincronização, obtém **M**, ou seja, a chave de todos os dados do condomínio, inclusive os gravados depois por outros aparelhos, se também conseguir os blobs. Com M ele decifra o token, porque o token fica cifrado com a chave de dados, e consegue sincronizar **até ser revogado**.

Mitigações na v1:

- **PIN de no mínimo 8 dígitos** para ativar a sincronização ou parear (3.4). Fora da sincronização, o mínimo continua 6.
- **Revogar e rotacionar M** (3.9): revogar o aparelho perdido e trocar M, recifrando tudo. Depois disso, o M roubado não abre nada novo.
- O bloqueio de tela do celular continua sendo a primeira barreira.

**Texto planejado para o README** (ID-041), tabela de Segurança:

> "Celular perdido com a sincronização ligada: quem conseguir extrair os dados e descobrir o PIN por força bruta terá a chave do condomínio. Por isso a sincronização exige PIN de 8+ dígitos. Perdeu um aparelho: em Ajustes → Sincronização, remova o aparelho e use **Trocar a chave do condomínio**."

### 2.5 Se o servidor caseiro for invadido (código da API controlado pelo atacante)

Somam-se ao 2.3 os tokens em trânsito. Mesmo assim o atacante **não consegue** forjar registros nem exclusões, porque:

- o AES-GCM usa AAD = condomínio + rid;
- o tombstone também é cifrado;
- o app descarta o que não decifra.

Também não consegue fazer um aparelho regredir: o merge é monotônico (C1). E não apaga dados locais por meio de respostas, porque nenhuma resposta apaga dado local (C2).

Ele **pode**:

- negar serviço;
- apagar o banco;
- entregar estado antigo a um aparelho **novo**;
- mentir sobre a lista de aparelhos.

A **separação de origens** é o que impede o atacante de trocar o JavaScript do app:

- o PWA continua onde está hoje, por exemplo Cloudflare Pages, ou em estáticos num subdomínio próprio;
- a API fica em `https://api.<dominio>`, com CORS restrito à origem do PWA e `connect-src` restrito à origem da API;
- servir o PWA pelo mesmo Caddy (`app.` e `api.`) é aceitável, mas aí invadir o servidor compromete também o código.

### 2.6 Limites honestos de integridade

- **Auditoria não autenticada por aparelho.** O campo `by` dos eventos e o autor dos eventos de segurança são autodeclarados. Qualquer detentor de M pode forjá-los, inclusive um aparelho já revogado que tenha acesso ao servidor (exige servidor comprometido). Assinatura por aparelho (Ed25519 ou ECDSA por aparelho) fica fora da v1.
- **Backup vazado.** É igual a hoje (A1). O backup v3 **não contém M**: quebrar o PIN de um arquivo de backup revela só o conteúdo daquele backup.
- **Código de recuperação vazado.** Dá acesso total. O uso gera um evento visível a todos e obriga a gerar um novo código (3.6).

### 2.7 LGPD

- **Papéis.**
  - Controlador: **o condomínio**, representado pelo síndico.
  - Operador: quem hospeda e opera o servidor (o usuário). Se for a mesma pessoa, ela atua em nome do condomínio.
  - Não há suboperador terceiro: a Let's Encrypt só emite o certificado.
  - Com Cloudflare Tunnel (6.7), a Cloudflare passa a transportar os dados (cifrados) e tem de constar no aviso.
- **Dado novo.** Nenhum dado pessoal novo. Entram metadados técnicos (2.2) e o rótulo do aparelho, que é cifrado.
- **Retenção.**
  - A regra continua a mesma: 180 dias por padrão, com **piso de 30 dias** (4.7).
  - O aparelho decide a expiração e envia um tombstone; o blob sai do servidor na hora.
  - Tombstones expiram em 90 dias.
  - Limite honesto: sem nenhum aparelho em uso, o servidor não expurga sozinho.
- **Telefones.** Sincronizam. Remover em qualquer aparelho propaga a remoção para todos.
- **Cópias residuais no servidor.** Avisar os moradores disto:
  - Apagar ou substituir um blob no Postgres deixa a versão antiga em **tuplas mortas** até o VACUUM (automático, em minutos ou horas) e nos **arquivos de WAL** até a reciclagem. WAL arquivado fica desligado.
  - Os **dumps diários** ficam até 30 dias (7 diários + 4 semanais).
  - Tudo isso está cifrado ponta a ponta, mas um telefone removido pode continuar, cifrado, em dumps por até 30 dias.
- **Logs.**
  - O Postgres roda com `log_statement=none`, `log_connections=off`, `log_disconnections=off` e `log_min_duration_statement=-1`.
  - A conexão vem só da rede interna do compose, portanto não há IP de cliente final.
  - API e Caddy não registram IP.
- **Exportação.** A planilha não muda: sem telefones, gerada no aparelho.
- **Transparência** (texto do README e do aviso aos moradores):
  > "Os dados ficam cifrados nos aparelhos da portaria e numa cópia cifrada no servidor do condomínio, que não consegue lê-los. Cópias de segurança cifradas do servidor são mantidas por até 30 dias."

---

## 3. Chaves

### 3.1 Hierarquia

```
PIN (por aparelho; 6-12 dígitos, 8+ com sincronização)
  └─ PBKDF2-SHA256 600k + salt ──> KEK (AES-GCM 256, não extraível)
                                     └─ embrulha ──> M (256 bits aleatórios, por condomínio)
desbloqueio: unwrapKey('raw', wrapped, KEK, AES-GCM, 'HKDF', extractable=false) ──> Mk (chave HKDF não extraível)
Mk ──HKDF-SHA256──┬─ "pe:data:v1"  ─> chave de dados (AES-GCM 256, não extraível)
                  ├─ "pe:rid:v1"   ─> chave de ids   (HMAC-SHA256, não extraível)
                  └─ "pe:keyid:v1" ─> key_id (16 bytes via deriveBits; público)
```

- **Chave da sessão.** A chave de dados passa a ser a chave da `Session`. Os contextos AAD locais (`pkg:`, `sig:`, `contact:`, `settings`) não mudam.
- **Desbloqueio (M1).** M é desembrulhado direto para uma chave HKDF **não extraível**. No uso diário, M nunca aparece em bytes no JavaScript.
- **Quando M aparece em bytes.** Só em fluxos que exigem o PIN digitado ou um segredo forte:
  - geração, na criação do cofre e na migração;
  - troca de PIN (decifrar com a KEK antiga, cifrar com a nova);
  - pareamento, do lado que autoriza;
  - criação do código de recuperação;
  - rotação.

  Nesses fluxos, o buffer é zerado (`fill(0)`) logo depois do uso.
- **Redação proposta para o CLAUDE.md** (ID-041):
  > "As chaves de uso (dados, ids, KEK) são não extraíveis. O segredo mestre M só existe em bytes, de forma transitória, na geração, troca de PIN, pareamento, criação do código de recuperação e rotação; nunca é gravado nem enviado sem embrulho; no desbloqueio é desembrulhado direto para chave não extraível."

**Registro de decisão: embrulho com KEK em AES-GCM, e não AES-KW.** O GCM já é a primitiva do projeto e permite AAD (`vault-master:v2`), que amarra o embrulho ao seu papel. O AES-KW não aceita AAD e não traz ganho aqui, porque M é aleatório e o IV de 96 bits é aleatório. O `unwrapKey` do Web Crypto aceita AES-GCM como algoritmo de embrulho.

### 3.2 Cabeçalho do cofre v2 (local)

```ts
interface VaultHeaderV2 {
  version: 2;
  salt: Bytes;             // 16 bytes
  iterations: number;      // 600_000
  wrapped: EncryptedBlob;  // AES-GCM(KEK, M), AAD "vault-master:v2"
  keyId: Bytes;            // 16 bytes
  verifier: EncryptedBlob; // AES-GCM(chave de dados, texto fixo), AAD "vault-verifier"
}
```

- **Abrir o cofre.** Se o `unwrapKey` falhar, o PIN está errado; o atraso progressivo continua como hoje. Em seguida, o app confere o `verifier`.
- **Conferência entre abas (M2).** O `assertVaultCurrent` e a guarda do `atomicWrite` passam a comparar o cabeçalho gravado com o cabeçalho da sessão, **byte a byte** (`sameVaultHeader` cobre todos os campos). Hoje basta conferir que a chave decifra o verifier. Com a v2, uma troca de PIN em outra aba **não muda a chave de dados**, então só a comparação de bytes detecta a troca.

### 3.3 Migração v1 → v2 (M3)

A migração vale para todos os aparelhos, com ou sem sincronização. Assim há um único caminho de código, e a troca de PIN deixa de recifrar os registros.

- **Junto com `DB_VERSION = 3`.** O upgrade cria o store `sync`, ainda vazio, e marca `meta.needsVaultMigration`.
  - Abas com o código antigo recebem `versionchange` e fecham a conexão (`watchClose`, que já existe).
  - O código antigo não consegue reabrir o banco v3: dá `VersionError`. Portanto, uma aba antiga **não grava** em formato v1 e **não conta tentativa errada**. Hoje ela leria o cabeçalho v2 como v1 e somaria uma falha a cada PIN.
- **Service worker.** A migração só roda com o SW novo já ativo. O `skipWaiting` + `clients.claim` do ID-016 garantem isso. O app confere a versão do build no SW antes de migrar.
- **Passos, no desbloqueio, se `version === 1`:**
  1. Abre o cofre com a chave v1, que é igual à KEK.
  2. Gera M.
  3. Recifra tudo com a máquina do `rekey` (conferência por `fingerprint` e uma nova tentativa).
  4. Grava o cabeçalho v2 na mesma transação.
  5. Anuncia `pin-changed`.
- **Contatos ilegíveis.** São descartados e o app avisa quantos: "N telefones ilegíveis foram descartados". É a mesma regra da troca de PIN atual.
- **Encomenda ou assinatura corrompida.** A migração **não roda a cada desbloqueio**. O app grava `meta.migrationBlocked = {reason: 'corrupt', count}` (sem dado pessoal) e mostra em Ajustes: "Há N registros corrompidos. Baixe o backup e toque em Reparar". O Reparar descarta os ilegíveis e migra. Enquanto isso, o app funciona em v1 e a sincronização fica indisponível.
- **Falha transitória** (ex.: transação abortada). Não grava a marca; tenta de novo no próximo desbloqueio.

### 3.4 Criação do condomínio (primeiro aparelho)

1. **Código de cadastro.** No servidor, `docker compose exec api node src/cli.ts enroll` gera um código de uso único com cerca de 100 bits, válido por 24 h. O servidor guarda só o hash.
2. **Requisitos no aparelho.** Cofre v2, desbloqueado e **PIN com 8+ dígitos**. Se o PIN for menor, o app pede a troca antes. Aviso na tela de ativação: "Com a sincronização, o PIN protege os dados de todos os aparelhos. Todos os porteiros precisam de PIN com 8 ou mais dígitos."
3. **Ativação.** O usuário toca em **Ativar**, digita o código e confirma com o PIN. O app chama `POST /v1/condos {enrollCode, keyId}` e recebe `{condoId, deviceId, epoch}`.
4. **Token.** O aparelho gera o token localmente e manda só o hash, no mesmo POST (`tokenHash`).
5. **Rótulo.** Logo depois, o app envia o rótulo com `PUT /v1/devices/me`, cifrado com AAD `device-label:v1:<condoId>:<deviceId>` (M4).
6. **Push inicial.** O app grava a `sync-config` cifrada, marca tudo como `dirty` e envia.
7. **Código de recuperação.** O fluxo leva a criar o código; "depois" precisa ser escolhido explicitamente.

### 3.5 Pareamento em duas etapas (A4)

A é um aparelho autorizado e desbloqueado. B é o aparelho novo.

1. **A gera o pareamento.** A confirma o PIN e gera:
   - `pairingId` (UUID) e `S` (32 bytes);
   - `Kp = HKDF(S, "pe:pair-wrap:v1")` e `auth = HKDF(S, "pe:pair-auth:v1")`;
   - `blob = AES-GCM(Kp, {M, condoId, apiOrigin}, AAD "pair:v1:<pairingId>")`.

   Em seguida envia `POST /v1/pairings {pairingId, authHash, blob}`. O pareamento vale 5 minutos e no máximo 3 ficam ativos ao mesmo tempo.
2. **A mostra o QR** com `pe-pair:1:<host-da-api>:<pairingId>:<S em base64url>`.
3. **B lê o QR** e confere o host contra o host da API do build. Gera o próprio token e envia `POST /v1/pairings/<id>/claim {auth, tokenHash}`. O rótulo vai nulo nessa etapa.
4. **Claim atômico (M8).** O servidor executa:

   ```sql
   UPDATE pairings SET claimed_device = $novo, failures = failures
   WHERE id = $1 AND claimed_device IS NULL AND expires_at > now() AND failures < 5 AND auth_hash = $h
   RETURNING condo_id
   ```

   Se não atualizar nenhuma linha, incrementa `failures` (quando o id existe) e responde `404`. Quando atualiza, cria o aparelho **pendente** (`pending = true`; o token ainda não vale para dados) e devolve `{deviceId}`.
5. **Código de confirmação.** Os dois lados calculam `codigo = HKDF(auth, "pe:pair-confirm:v1" || deviceId)`, reduzido a **6 dígitos**.
   - B mostra: "Código: 482 913. Confira no outro aparelho."
   - A, que consulta `GET /v1/pairings/<id>`, vê `claimed` + `deviceId` e mostra: "Confirmar aparelho? Código 482 913", com os botões **Confirmar** e **Não fui eu**.
6. **Confirmar.** A chama `POST /v1/pairings/<id>/confirm`. O servidor ativa o aparelho e o `blob` passa a ser entregue.
7. **Não fui eu.** A chama `POST /v1/pairings/<id>/reject`. O servidor revoga o aparelho pendente e apaga o pareamento. Isso protege contra quem fotografou o QR e fez o claim primeiro: o código não bate com o que aparece em B, ou B recebe 404.
8. **B recebe o blob.** B consulta `GET /v1/pairings/<id>/result` com o próprio token e recebe `{blob, condoId, epoch, keyId}` só depois da confirmação, uma única vez. O pareamento é então apagado.
9. **B conclui.** B decifra o blob e confere `condoId` e `apiOrigin`, que estão dentro do texto cifrado, além de HKDF(M) = `keyId`. Pede o **PIN de 8+ dígitos deste aparelho**, cria o cabeçalho v2, grava o rótulo cifrado e faz o pull completo.

Um aparelho que **já tem dados** é tratado no ID-038 (os dados locais são recifrados para o M do condomínio e enviados). Até lá, o pareamento exige aparelho vazio.

### 3.6 Código de recuperação (A2, M6)

- **Formato.** `R` são 16 bytes aleatórios, mostrados em base32 Crockford: 26 caracteres + 2 de verificação, em grupos de 4. A regra fica em `domain/recovery-code.ts`.
- **Derivações.** `Kr = HKDF(R,"pe:recovery-wrap:v1")` e `auth = HKDF(R,"pe:recovery-auth:v1")`.
- **Blob.** `AES-GCM(Kr, {M, condoId, apiOrigin}, AAD "recovery:v1:<condoId>")`.
- **Criar o primeiro código.** `PUT /v1/condo/recovery {authHash, blob}` com o token. Só é aceito se o condomínio ainda não tem código.
- **Trocar o código.** O mesmo PUT, com o código **atual** no campo `currentAuth`. Um token sozinho **não troca nem remove** o código.
- **Usar o código.** Na tela inicial: **Tenho o código de recuperação**. O app chama `POST /v1/recovery/claim {auth, tokenHash}`. Funciona assim:
  - o servidor encontra o condomínio pelo hash, cria o aparelho já ativo e devolve `{deviceId, condoId, epoch, keyId, blob}`;
  - o código é **consumido**: o hash é apagado e o servidor grava `recovery_reset_device = deviceId`;
  - esse aparelho é **obrigado** a gerar um código novo antes de usar o app, e só ele pode fazer o PUT sem `currentAuth`;
  - fica registrado o evento `recovery-used`.
- **Revogar com o código.** `POST /v1/recovery/revoke {auth, deviceId}` revoga **qualquer** aparelho e não está sujeito ao limite diário.
- **Exibição.** O código aparece uma vez, com **Copiar** e **Imprimir** (`window.print`). Aviso na tela: "Guarde lacrado com o síndico. Quem tem este código acessa todos os dados."

### 3.7 Troca de PIN

É só local. O app decifra M com a KEK antiga, cifra com a nova e grava um cabeçalho v2 novo. Nenhum registro é recifrado e os outros aparelhos não são afetados.

- A assinatura passa a ser `changePin(currentPin, newPin)`.
- Com a sincronização ligada, o novo PIN precisa ter 8+ dígitos.
- `droppedContacts` deixa de existir, junto com o aviso correspondente.
- As outras abas detectam a troca pela comparação de bytes (M2).

### 3.8 Revogação de aparelho (A2)

- **Pelo app.** Em Sincronização → **Aparelhos** → **Remover**, com confirmação de PIN. O app chama `DELETE /v1/devices/<id>`.
- **Limite.** Sem o código de recuperação, o condomínio pode revogar no máximo **2 aparelhos por dia** (`429 revoke_limit`). Com o código, não há limite.
- **Revogar a si mesmo.** Um aparelho não se revoga por esse caminho; para isso existe **Sair da sincronização**.
- **Eventos.** Toda revogação gera um evento de segurança (4.8).
- **Aparelho que recebe `401` ou `403 revoked`.**
  - Apaga a `sync-config` e limpa o store `sync`.
  - **Mantém os dados locais.**
  - Mostra "Este aparelho foi removido da sincronização".
  - Nenhuma resposta do servidor apaga dados (C2): um servidor comprometido conseguiria destruir os dados de todos os aparelhos se uma resposta bastasse.

### 3.9 Rotação de M (v1, A1)

É usada depois de revogar um aparelho perdido. Fica em Sincronização → **Trocar a chave do condomínio**, com confirmação de PIN.

1. O aparelho R (o que inicia a rotação) gera M′ e recifra tudo localmente com a mesma máquina do `rekey`, na mesma transação do cabeçalho novo.
2. R chama `POST /v1/rotation {newKeyId}`. O servidor faz, numa transação:
   - apaga os `records` do condomínio;
   - grava `key_id = newKeyId` e gera um **`epoch` novo**;
   - revoga **todos os outros aparelhos**;
   - apaga o código de recuperação e grava `recovery_reset_device = R`;
   - registra o evento `key-rotated`.
3. R envia tudo de novo (novos rids, porque a chave de ids mudou) e é obrigado a gerar um código de recuperação novo.
4. **Outros aparelhos.** Recebem `403 revoked`. Mantêm os dados e mostram "A chave do condomínio foi trocada. Pareie de novo com um aparelho autorizado". Ao parear de novo, as mudanças locais não enviadas entram pelo fluxo do ID-038 (juntar dados).
5. **Por que reparear em vez de distribuir M′ cifrado por M:** o aparelho revogado conhece M.
6. **Se R falhar no meio do reenvio:** R ainda tem tudo localmente, então o envio continua de onde parou.

---

## 4. Protocolo de sincronização

### 4.1 Esquema (migration `0001_init.sql`, ID-027)

```sql
CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_on date NOT NULL DEFAULT current_date);

CREATE TABLE enroll_codes (
  code_hash  bytea PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false
);

CREATE TABLE condos (
  id                    uuid PRIMARY KEY,
  epoch                 uuid NOT NULL,              -- trocado na restauração do dump e na rotação (C3)
  key_id                bytea NOT NULL CHECK (length(key_id) = 16),
  rev                   bigint NOT NULL DEFAULT 0,
  gc_rev                bigint NOT NULL DEFAULT 0,
  bytes_used            bigint NOT NULL DEFAULT 0,
  recovery_auth_hash    bytea UNIQUE,
  recovery_blob         bytea,
  recovery_reset_device uuid,                       -- aparelho autorizado a criar código sem currentAuth
  created_on            date NOT NULL DEFAULT current_date
);

CREATE TABLE devices (
  id           uuid PRIMARY KEY,
  condo_id     uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  label_blob   bytea CHECK (length(label_blob) <= 512),  -- nulo até o aparelho ter M (M4)
  pending      boolean NOT NULL DEFAULT false,           -- pareamento aguardando confirmação
  created_on   date NOT NULL DEFAULT current_date,
  last_seen_on date NOT NULL DEFAULT current_date,
  revoked_on   date
);

CREATE TABLE records (
  condo_id   uuid    NOT NULL REFERENCES condos ON DELETE CASCADE,
  rid        bytea   NOT NULL CHECK (length(rid) = 16),
  rev        bigint  NOT NULL,
  blob       bytea   NOT NULL,
  deleted    boolean NOT NULL DEFAULT false,
  deleted_on date,
  PRIMARY KEY (condo_id, rid)
);
CREATE UNIQUE INDEX records_by_rev ON records (condo_id, rev);

CREATE TABLE pairings (
  id             uuid PRIMARY KEY,
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  created_by     uuid NOT NULL REFERENCES devices,
  auth_hash      bytea NOT NULL,
  blob           bytea NOT NULL CHECK (length(blob) <= 256),
  expires_at     timestamptz NOT NULL,
  failures       int NOT NULL DEFAULT 0,
  claimed_device uuid,
  confirmed      boolean NOT NULL DEFAULT false
);

CREATE TABLE security_events (
  id            bigserial PRIMARY KEY,
  condo_id      uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('device-added','device-revoked','pairing-rejected',
                  'recovery-created','recovery-changed','recovery-used','key-rotated')),
  actor_device  uuid,
  target_device uuid,
  occurred_on   date NOT NULL DEFAULT current_date
);
```

- **Contador de revisão por condomínio.** Fica na linha do condomínio, sob `FOR UPDATE`, e não num `bigserial` global. Com `bigserial`, transações concorrentes podem confirmar fora da ordem da sequência, e um pull feito no meio perderia a revisão menor para sempre.
- **Eventos de segurança.** A tabela `security_events` apaga os registros com mais de 365 dias.

### 4.2 Envelope

```
texto claro = [u32 BE: tamanho][JSON UTF-8][zeros até a faixa]
JSON = { "v":1, "kind":"pkg"|"sig"|"contact"|"condo-settings"|"audit", "id":string, "deleted"?:true, "body"?:..., "deviceId":uuid }
```

- **Cifragem.** AES-GCM com a chave de dados, IV aleatório e AAD `sync:v1:<condoId>:<rid hex>`.
- **Validação (`parseEnvelope`, estrita):**
  - **ids são UUID v4 minúsculos (B6)** para `pkg`, `sig`, `contact`, `audit` e `deviceId`;
  - `condo-settings` tem id fixo, `"condo-settings"`;
  - confere `HMAC(kind:id) === rid`;
  - o corpo é validado pelos parsers do domínio.
- **Tombstone.** Envelope `{kind, id, deleted:true, deviceId}` com padding de 512 B. O texto cifrado tem **tamanho fixo, 540 bytes**: IV (12) + 512 + tag (16).
- **Exclusões (M5).**
  - O cliente decide se um registro foi excluído **só pelo `deleted` de dentro do envelope**. A coluna `deleted` do servidor serve apenas para GC e cota. Se a coluna e o envelope divergirem, o registro é suspeito e é ignorado.
  - O servidor só aceita `deleted:true` com blob de exatamente 540 bytes, e só aceita tamanho de 540 bytes com `deleted:true`. Fora isso, responde `400`.
- **Falha de validação.** O registro é ignorado e o dado local fica como está. O caso entra no contador **"registros suspeitos do servidor"**, visível na tela de Sincronização.

### 4.3 Estado local (IndexedDB v3)

- **Store `sync`.** Chave `rid` (hex), valor `{rev, dirty}`. Não guarda id local nem tipo.
- **`meta['sync-config']`.** Cifrada com a chave de dados (AAD `sync-config`). Contém `{condoId, deviceId, token, epoch, cursor, apiOrigin, suspicious, retentionReductionSeenAt?}`.
- **Limpeza (A3).** O store `sync` e a `sync-config` são **apagados** na mesma transação das ações abaixo:
  - restauração de backup;
  - "Apagar todos os dados";
  - "Sair da sincronização";
  - resposta 401 ou 403 (os dados locais ficam).
- **Sincronização desligada.** A `Session` não toca no store `sync`.

### 4.4 Push

1. **Marcação.** Toda gravação da `Session` marca `dirty` nos rids afetados, na mesma transação (o store `sync` entra no `atomicWrite`, e o HMAC é calculado antes).
2. **Lotes.** Até 100 itens ou 2 MiB. Assinaturas vão antes das encomendas. Cada item leva `baseRev` = rev conhecida (0 se é novo).
3. **No servidor.** Numa transação com `FOR UPDATE` no condomínio:
   - se `baseRev` == rev atual do rid, grava com `rev = ++condos.rev`;
   - se for diferente, inclusive **`baseRev` maior que a rev atual** ou rid inexistente com `baseRev` > 0, devolve **`conflict`** com a versão atual, ou `current: null` se o rid não existe. **Nunca 400.**
4. **Resposta `ok`.** Grava `{rev, dirty:false}` só se o registro local não mudou durante o envio (a conferência é por IV).
5. **Resposta `conflict`.** Aplica `merge(local, remoto)` (ou o local, se `current: null`), grava com `rev` remota (ou 0) e marca `dirty` se o resultado for diferente do remoto. Converge em até duas voltas.

### 4.5 Pull (C1)

- **Requisição.** `GET /v1/sync/pull?since=<cursor>&limit=500`. Toda resposta traz `epoch` e `head`.
- **Antes de aplicar:** se `epoch` for diferente do guardado, **ou** `head < cursor`, o cliente vai para o **resync completo** (4.6).
- **Para cada mudança:**
  - **Existe registro local:** aplica **sempre** `merge(local, remoto)`, esteja o local `dirty` ou não. Se o resultado for diferente do remoto, marca `dirty`. Assim, se o servidor reenviar um blob velho, o aparelho não regride e ainda corrige o servidor no próximo push.
  - **Não existe registro local:** aplica o remoto, desde que seja válido.
  - **Tombstone:** segue as regras de 4.7.
- **Cursor.** Só avança depois de a página estar gravada. A paginação por rev é consistente com escrita concorrente.

### 4.6 Resync completo e reconciliação (C2, C3)

Disparado por qualquer um destes casos:

- `410 resync_required` (`since < gc_rev`);
- `epoch` diferente do guardado;
- `head < cursor`;
- `conflict` com `current: null` num rid que o aparelho achava sincronizado.

Passos:

1. Zera as revs do store `sync` (mantém os `dirty`) e baixa `since=0&full=1` (só registros vivos), aplicando merge como em 4.5.
2. **Reconciliação.** Para cada registro local que não veio do servidor:
   - se já está **expirado pelas regras locais** (`isExpired` com a retenção efetiva local), é apagado localmente;
   - caso contrário, vira `dirty` com `baseRev = 0` e é reenviado.

   **Ausência no servidor nunca apaga** um registro que ainda está no prazo.
3. Grava o `epoch` e o `head` novos e mostra "O servidor foi restaurado; reenviando N registros".

**Procedimento de restauração do `pg_dump`** (guia do ID-041): depois do `pg_restore`, executar obrigatoriamente `UPDATE condos SET epoch = gen_random_uuid();`. O script `restore.sh` faz isso sozinho. Assim, os aparelhos reenviam o que o dump perdeu.

### 4.7 Exclusões, tombstones e retenção (A5)

- **Origem das exclusões.** A única forma de excluir encomenda é o expurgo por retenção. O "Desfazer" é um cancelamento.
  - O expurgo envia tombstone da encomenda e da assinatura (se não houver outra referência à assinatura) e de assinaturas em `extraSignatureIds`.
  - "Apagar tudo" e "Sair" são ações só locais.
- **Quando um tombstone recebido é aplicado.** Só se o registro local:
  - não existe, ou
  - está baixado e com `deliveredAt <= agora - 30 dias`.

  Fora disso, o tombstone é **ignorado e contado como suspeito**. O registro local fica, e o rid é marcado com a rev do tombstone para não ser reprocessado. Assinaturas seguem a encomenda que as referencia: a assinatura só é apagada se nenhuma encomenda local a referencia ou se todas as que a referenciam podem ser apagadas.
- **Piso e carência da retenção.**
  - `retentionDays` sincroniza, com **piso de 30 dias**: `parseCondoSettings` recusa valores menores, e a tela não permite menos de 30 com a sincronização ligada.
  - Uma **redução** vinda de outro aparelho só vale **7 dias depois de este aparelho vê-la** (`retentionReductionSeenAt`, local). Enquanto isso, o app mostra o aviso "Outro aparelho reduziu a retenção para X dias. Vale a partir de dd/mm."
  - Aumentos valem na hora.
  - A carência é contada pelo relógio local de quem recebe, e não pelo `updatedAt` do registro, para que não possa ser burlada com data retroativa.
- **Datas no futuro.** Versão remota com `updatedAt` (contato, ajustes, auditoria) ou algum `events[].at` (encomenda) **mais de 24 h à frente do relógio local** é recusada e contada como suspeita. Sem isso, uma data futura venceria o LWW "para sempre".
- **Coleta de tombstones.** Um job diário apaga os de `deleted_on < hoje - 90 dias` e atualiza `gc_rev`.
- **Backup local × sincronização.** Restaurar um backup num aparelho sincronizado **desliga a sincronização** (com aviso e limpeza do A3) e exige parear de novo. A restauração cria um cofre v2 com **M novo**, então o aparelho restaurado só volta por pareamento (ID-038, juntar dados) ou criando um **condomínio novo**, que usa esse M novo (M9).

### 4.8 Eventos de segurança (A2, M6)

Os eventos existem em duas camadas, mostradas a todos em Sincronização → **Segurança**:

1. **Servidor (`security_events`).** Registros só com tipo, ids de aparelho e data por dia. O servidor os grava em toda ação sensível: aparelho adicionado, revogado ou recusado; código de recuperação criado, trocado ou usado; rotação. Um cliente mal-intencionado não consegue deixar de gerá-los. Só um servidor comprometido consegue.
2. **Cifrada (`kind: "audit"`, imutável).** O aparelho que fez a ação grava `{type, at, by: operador, deviceLabel, targetLabel?}`. Esse registro traz o contexto legível (quem estava no turno, nome do aparelho) que o servidor não pode ver. Os registros de auditoria são expurgados com 365 dias.

O app cruza as duas camadas. Um evento do servidor sem par cifrado aparece como "Ação sem registro do aparelho". Vale o limite do 2.6: os eventos cifrados não são autenticados por aparelho.

### 4.9 O que sincroniza

| Dado | Sincroniza? | Regra |
|---|---|---|
| Encomendas | Sim | Merge da seção 5. Tombstone só nas condições de 4.7. |
| Assinaturas | Sim | **Imutáveis (B7)**: a primeira versão vence. Conteúdo remoto diferente para o mesmo rid é tratado como suspeito, e o local é mantido. |
| Telefones | Sim | LWW por `(updatedAt, deviceId)`, um por apto (`rid = HMAC("contact:" + BLOCO|APTO)`). Remover = envelope sem telefones (`entries: []`, `deleted: true` no corpo, **não** é tombstone). |
| Ajustes do condomínio (`retentionDays` ≥ 30, `autoLockMinutes`, `unitList`) | Sim | LWW por `(updatedAt, deviceId)`. Redução de retenção com carência. |
| Ajustes do aparelho (`lastBlock`, `lastOperator`, `lastBackupAt`) | Não | Locais. O tipo `Settings` não muda. |
| Eventos de auditoria | Sim | Imutáveis. Expiram com 365 dias. |
| Bloqueio por tentativas, cabeçalho do cofre | Não | Locais. |

---

## 5. Resolução de conflitos (domínio puro)

O merge fica em `src/domain/merge.ts`, sem DOM, sem IndexedDB e sem relógio. A conferência de datas futuras (4.7) é uma função separada que recebe `now`.

**Propriedades obrigatórias**, cobertas por testes de propriedade:

- comutativa;
- associativa;
- idempotente;
- **monotônica**: status e eventos nunca regridem, e `merge(novo, antigo) = novo` sempre que `antigo` é um estado anterior de `novo`.

### 5.1 `mergePackage(a, b)`

1. **Eventos.** União deduplicada por `(at, by, action, detail)`, em ordem.
2. **Status.**
   - Baixado vence aguardando.
   - Entre dois baixados diferentes: `entregue` vence `devolvido` e `cancelado`.
   - Entre dois `entregue`, vence o menor `deliveredAt`; empate, a menor `signatureId`.
   - Entre os demais baixados, vence o menor `deliveredAt`; empate, `status` e depois `closedReason`, em ordem lexicográfica.
   - Os campos de fechamento vêm todos do vencedor.
   - A assinatura do perdedor vai para `extraSignatureIds` (ordenado, sem repetição). O histórico mostra o aviso "duas baixas em aparelhos diferentes".
3. **Bloco e apto.** Vêm do último `apto_alterado` por `(at, by, detail)` ou, se não houver, da criação.
4. **Campos imutáveis.** Fica a versão de menor `receivedAt`; empate, o menor JSON canônico.
5. **Relógios desencontrados** só mudam quem vence em empates raros. Não impedem a convergência.

### 5.2 Contatos, ajustes, assinaturas, auditoria

- Contatos e ajustes do condomínio: LWW por `(updatedAt, deviceId)`.
- Assinaturas e auditoria: primeira versão vence (imutáveis).

### 5.3 Tombstone

A regra está em 4.7: `applyTombstone(local, now)` só apaga encomenda baixada há 30 dias ou mais. É uma função pura no domínio.

### 5.4 Mesma etiqueta recebida em dois aparelhos offline

São registros com ids diferentes e não há fusão automática.

- `findPendingDuplicates` agrupa as pendentes por código.
- O aviso "Etiqueta registrada 2 vezes" oferece **Cancelar a repetida**. A sugestão é a de maior `receivedAt`.
- O `receive()` local continua barrando duplicatas.

---

## 6. Mudanças por camada

### 6.1 `src/domain/`

- `merge.ts`: `mergePackage`, `mergeContact`, `mergeCondoSettings` e `mergeImmutable`, este para assinatura e auditoria.
- `sync-rules.ts`:
  - `applyTombstone` (piso de 30 dias);
  - `rejectsFuture(record, now)` (24 h);
  - `effectiveRetention(local, remoto, seenAt, now)` (piso e carência);
  - `reconcile(localIds, serverIds, isExpired)` (C2).
- `sync-envelope.ts`: `parseEnvelope` (UUID, id fixo de ajustes, tamanhos).
- `recovery-code.ts`: formato e verificação do código de recuperação.
- `pairing-qr.ts`: formato e leitura do QR.
- `pairing-confirm.ts`: transforma os bytes do código de confirmação nos 6 dígitos.
- `duplicates.ts`: detecta etiquetas pendentes repetidas.
- `sync-status.ts`: textos de estado da sincronização.
- `types.ts` e `package-parse.ts`: novo campo `extraSignatureIds`.
- Novos tipos: `CondoSettings` (com `retentionDays` ≥ 30 e `updatedAt`) e `AuditEvent`.

### 6.2 `src/crypto/` (não importa `db` nem `ui`)

- `vault.ts`:
  - `VaultHeaderV2`, `createVaultV2`, `openVaultV2` (via `unwrapKey` para HKDF não extraível) e `rewrapMaster(currentPin, newPin)`;
  - `masterBytesForTransfer(pin, header)`, de uso restrito a pareamento, recuperação e rotação;
  - `migrateFromV1`;
  - `sameVaultHeader` passa a comparar todos os campos.
- `keys.ts`: derivações HKDF, `deriveSecretKeys(S, contexto)`, `hmacRid`, `sha256` e `confirmationBytes`.
- `envelope.ts`: `sealEnvelope`, `openEnvelope` e `sealTombstone` (tamanho fixo).
- `backup-key.ts`: chave de backup aleatória embrulhada pela KEK do PIN (A1).

### 6.3 `src/db/`

- `database.ts`:
  - `DB_VERSION = 3`, com o store `sync` e a marca de migração (3.3);
  - o upgrade não toca nos registros.
- `session.ts`:
  - `Session.open(db, keys)`;
  - marcação de `dirty`;
  - `applyRemote` (merge sempre, C1);
  - `refresh`;
  - `changePin(currentPin, newPin)`;
  - `assertVaultCurrent` passa a comparar bytes (M2);
  - `purgeExpired` envia tombstones;
  - `wipe` limpa `sync` (A3).
- `sync-engine.ts`:
  - transporte injetado;
  - trava `portaria-sync` (Web Locks com `ifAvailable`);
  - recuo de 5 s a 5 min;
  - resync por epoch, `head` ou 410;
  - contador de suspeitos;
  - **um `AbortController` por sessão (B9)**: ao bloquear ou descartar a sessão, aborta as requisições em andamento e descarta respostas que chegarem depois. Nenhuma chave fica referenciada por closures pendentes.
- `sync-transport.ts`:
  - `fetch` só para a origem do build, com timeout de 15 s, `credentials:'omit'`, `cache:'no-store'`, `redirect:'error'`, `Authorization` e `X-Key-Id`;
  - validação estrita das respostas antes de decifrar.
- `sync-setup.ts`: ativar, parear (os dois lados, em duas etapas), recuperar, revogar, sair e rotacionar.
- `backup.ts` (A1):
  - O **backup v3** gera uma chave de backup aleatória BK, recifra os registros com ela e grava BK embrulhada pela KEK de um salt novo, derivado do PIN atual.
  - **Não leva M**, nem `sync`, nem `sync-config`.
  - Restaurar v1, v2 ou v3 cria um cofre v2 com **M novo** e recifra tudo com ele.
  - A restauração continua validando PIN e integridade antes de apagar.
  - Com a sincronização ligada, avisa: "A sincronização será desligada neste aparelho. Para voltar, pareie de novo."
- `coordination.ts`: nova mensagem `data-changed`, sem dado.

### 6.4 `src/ui/`

- **Ajustes → Sincronização.** Só aparece se o build tem origem de API. Estados:
  - desligado: **Ativar**;
  - ligado: status, **Sincronizar agora**, **Adicionar aparelho**, **Aparelhos**, **Segurança** (eventos), **Código de recuperação**, **Trocar a chave do condomínio**, **Sair**;
  - removido.
- **Avisos:** contador de registros suspeitos; redução de retenção em carência; PIN curto (precisa de 8+ dígitos); código de recuperação obrigatório depois de usar o código ou de rotacionar.
- **Auth, primeira vez:** **Entrar com QR de outro aparelho** e **Usar código de recuperação**.
- **Pareamento:**
  - tela de confirmação com o código de 6 dígitos e os botões **Confirmar** e **Não fui eu**, no aparelho que autoriza;
  - o código aparece também no aparelho novo.
- **Gerador de QR:** `qrcode-generator` (cerca de 20 KB, MIT, sem dependências), carregado por import dinâmico. O desenho é feito em `<canvas>` ou SVG com elementos Preact, sem `innerHTML`.
- **Histórico:** baixa dupla e assinatura extra. **Na portaria:** etiqueta repetida.

### 6.5 CSP, CORS, service worker, offline

- **Origem da API no build: `VITE_SYNC_ORIGIN`, validada no `vite.config.ts` (B5).** O build falha se a origem não atender a todas estas regras:
  - `URL` válida com protocolo `https:`;
  - sem usuário ou senha, caminho diferente de `/`, query ou fragmento;
  - sem curinga (`*`);
  - sem espaço, `;`, `,`, aspas ou caracteres fora de ASCII imprimível (host em punycode);
  - porta, se houver, entre 1 e 65535;
  - `localhost` e IPs privados só com `VITE_SYNC_ALLOW_LOCAL=1` (dev e e2e);
  - normalizada para `URL.origin`, em minúsculas.
- **Uso da origem:**
  - vai para `connect-src 'self' <origem>` e para o `dist/_headers` gerado;
  - sem a variável, a CSP e os headers ficam idênticos aos de hoje;
  - não é configurável no app.
- **CORS da API:** só `ALLOWED_ORIGIN`; sem credentials; métodos `GET, POST, PUT, DELETE`; cabeçalhos `Authorization, Content-Type, X-Key-Id`; `Max-Age 600`.
- **Cabeçalhos de toda resposta da API (B4):**
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`;
  - `Referrer-Policy: no-referrer`;
  - `Content-Type: application/json; charset=utf-8`;
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains`, aplicado no Caddy.
- **Service worker:** sem mudança, porque a API fica em outra origem e o SW já ignora outras origens e métodos diferentes de GET. Não há sincronização em segundo plano.
- **Offline:** o app grava localmente e sincroniza quando o evento `online` dispara, no desbloqueio, 2 s depois de cada gravação e a cada 60 s com a aba visível.

### 6.6 Servidor (`server/`)

- **Runtime.** Node 24 LTS, executando TypeScript direto (`erasableSyntaxOnly`). Dependência de runtime: **só `pg`**. HTTP em `node:http` com roteador próprio, limite de corpo aplicado no stream e validação manual.
- **Testes.**
  - **PGlite** como padrão: roda no Windows e no CI sem Docker.
  - Job de CI com **Postgres 17 em Docker** para concorrência (`FOR UPDATE`, claim atômico).
  - O pg-mem foi descartado: não tem `FOR UPDATE` nem transação real.
- **Migrations.** SQL numerado, aplicado sob `pg_advisory_lock`.
- **Rate limit (M7).** Em memória, **sem limite global**: assim, um atacante não consegue bloquear o serviço para todos.
  - Chave do IP:
    - endereço IPv4 completo;
    - **prefixo /64 no IPv6**;
    - `CF-Connecting-IP`, só no modo Cloudflare Tunnel (`TRUST_PROXY=cloudflare`);
    - `X-Forwarded-For`, só vindo do Caddy na rede interna (`TRUST_PROXY=caddy`);
    - fora desses casos, o IP do socket.
  - Limites:
    - 120 req/min por IP;
    - 60 req/min por aparelho;
    - `POST /v1/condos`: 5/h por IP;
    - claim de pareamento: 10/h por IP;
    - claim e revogação por código de recuperação: 5/h por IP;
    - revogação sem código: 2/dia por condomínio (A2).
  - Ao exceder: `429` com `Retry-After`.
- **Logs.** Método, rota-modelo, status e duração. Nunca IP, token, corpo ou ids.
- **Container.** Usuário não-root, sistema de arquivos read-only, sem porta publicada.

### 6.7 Entrega no servidor caseiro

`server/deploy/docker-compose.yml`. **Todas as imagens são fixadas por digest (B10).**

- **`db`:** `postgres:17-alpine@sha256:…`.
  - Volume nomeado, sem porta publicada, senha em `secrets/`.
  - Parâmetros `-c log_statement=none -c log_connections=off -c log_disconnections=off -c log_min_duration_statement=-1 -c archive_mode=off`.
- **`api`:** `node:24-alpine@sha256:…`, com `read_only`, `user: node` e healthcheck.
- **`caddy`:** `caddy:2-alpine@sha256:…`, portas 80 e 443, `log` desligado, HSTS e corpo máximo de 4 MiB.
- **`backup`:** `pg_dump -Fc` diário com rotação de 7 diários e 4 semanais.
  - **Diretório `0700` e arquivos `0600`**, de um usuário dedicado (`umask 077`).
  - Script `restore.sh`, que **troca o `epoch`** (4.6).
  - Teste de restauração documentado.
- **Atualização das imagens:** um `renovate.json` (ou checklist mensal) troca os digests.

**Exposição recomendada:** domínio próprio (ou DuckDNS) + Caddy com Let's Encrypt, abrindo as portas 443 e 80 no roteador. Assim nenhum terceiro fica no caminho dos dados.

- **Com CGNAT:** a alternativa é o Cloudflare Tunnel (`TRUST_PROXY=cloudflare`). A Cloudflare passa a ver tokens, horários e IPs e precisa constar no aviso LGPD.
- **Tailscale:** descartado como padrão, porque exige o app em cada celular.

---

## 7. API HTTP (v1)

- **Formato:** JSON UTF-8, binários em base64 e `rid` em hex (32 caracteres).
- **Tamanho do corpo:** até 2 MiB (4 MiB no Caddy).
- **Toda resposta autenticada** inclui `epoch` e `head`.
- **Erros:** `{"error":"<codigo>"}`.

| Método e rota | Auth | Corpo | Resposta |
|---|---|---|---|
| `GET /healthz` | — | — | `200 {"ok":true}` |
| `POST /v1/condos` | código de cadastro | `{enrollCode, keyId, tokenHash}` | `201 {condoId, deviceId, epoch}` |
| `GET /v1/devices` | token | — | `200 {devices:[{id, label, pending, createdOn, lastSeenOn, revokedOn?, self}]}` |
| `PUT /v1/devices/me` | token | `{label(b64, ≤512)}` | `204` |
| `DELETE /v1/devices/:id` | token | — | `204`; `409 cannot_revoke_self`; `429 revoke_limit` |
| `DELETE /v1/devices/me` | token | — | `204` |
| `POST /v1/pairings` | token | `{pairingId, authHash, blob(≤256)}` | `201 {expiresAt}` |
| `GET /v1/pairings/:id` | token (criador) | — | `200 {status:"waiting"\|"claimed"\|"confirmed"\|"expired", deviceId?}` |
| `POST /v1/pairings/:id/claim` | `auth` no corpo | `{auth, tokenHash}` | `200 {deviceId}` (aparelho pendente); `404 not_found` (sempre igual) |
| `POST /v1/pairings/:id/confirm` | token (criador) | — | `204` |
| `POST /v1/pairings/:id/reject` | token (criador) | — | `204` (revoga o pendente) |
| `GET /v1/pairings/:id/result` | token do pendente | — | `200 {blob, condoId, epoch, keyId}` uma vez, só depois de confirmado; `202` enquanto aguarda; `404` se recusado ou expirado |
| `PUT /v1/condo/recovery` | token | `{authHash, blob, currentAuth?}` | `204`; `403 recovery_auth_required` |
| `POST /v1/recovery/claim` | `auth` no corpo | `{auth, tokenHash}` | `200 {deviceId, condoId, epoch, keyId, blob}`; `404` |
| `POST /v1/recovery/revoke` | `auth` no corpo | `{auth, deviceId}` | `204`; `404` |
| `GET /v1/security-events?since=N` | token | — | `200 {events:[{id, type, actorDevice, targetDevice, on}]}` |
| `POST /v1/rotation` | token | `{newKeyId}` | `200 {epoch}` |
| `POST /v1/sync/push` | token + `X-Key-Id` | `{changes:[{rid, baseRev, blob, deleted?}]}`, de 1 a 100 itens | `200 {results:[{rid,status:"ok",rev} \| {rid,status:"conflict",current:{rev,blob,deleted}\|null}], epoch, head}` |
| `GET /v1/sync/pull?since=N&limit=L[&full=1]` | token + `X-Key-Id` | — | `200 {changes:[...], next, hasMore, epoch, head}` |

**Limites:**

- blob entre 28 e 262 172 bytes;
- tombstone com exatamente 540 bytes e `deleted:true`, e vice-versa (M5);
- `limit` de no máximo 1000 itens, com páginas de até 4 MiB;
- cota de 2 GiB e 300 mil registros por condomínio (`507 quota_exceeded`);
- `rid` repetido no mesmo push: `400`;
- **`baseRev` acima da rev atual: `conflict`, nunca `400` (C3).**

**Códigos de erro:**

| Status | Códigos |
|---|---|
| 400 | `bad_request` |
| 401 | `unauthorized` |
| 403 | `revoked`, `pending`, `recovery_auth_required` |
| 404 | `not_found` |
| 409 | `key_mismatch`, `cannot_revoke_self` |
| 410 | `resync_required` |
| 413 | `too_large` |
| 429 | `rate_limited`, `revoke_limit` (com `Retry-After`) |
| 503 | `unavailable` |

**Comportamento do cliente:**

- **5xx e falha de rede:** tentar de novo mais tarde.
- **401 e 403:** desligar a sincronização sem apagar dados (C2).
- **`key_mismatch`:** a chave do condomínio foi trocada, então é preciso parear de novo. Os dados também não são apagados.

---

## 8. Backlog (ID-027 a ID-041)

Ordem de entrega: cada item é entregável e testável sozinho. O usuário só vê a sincronização a partir do ID-036. Os itens 028 a 031 não dependem do servidor.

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

---

## 9. Riscos e fora do escopo

### Riscos

- **Aparelho roubado com sincronização ligada expõe M** se o PIN for quebrado (2.4). Mitigação: PIN 8+, revogação e rotação.
- **A migração obrigatória é uma transação grande.** Mitigação: `fingerprint`, nova tentativa, marca contra repetição e teste com mais de 5 mil encomendas.
- **Relógios desencontrados.** Decidem empates no LWW, e um relógio mais de 24 h adiantado faz as versões daquele aparelho serem recusadas pelos outros. O app mostra "Relógio do aparelho parece errado" quando o horário do servidor (cabeçalho `Date`) difere em mais de 1 h.
- **A auditoria não é autenticada por aparelho** (2.6).
- **O expurgo depende de algum aparelho ser aberto.**
- **O tamanho das assinaturas é distinguível.**
- **Um servidor comprometido** pode negar serviço e entregar estado antigo a um aparelho **novo**.
- **A origem da API é fixa no build.**
- **Perder o código de recuperação e todos os aparelhos ao mesmo tempo** significa perder os dados.
- **Depois da rotação**, todos os outros aparelhos precisam ser pareados de novo. É trabalhoso, mas é raro e seguro.
- **CGNAT** pode impedir a exposição recomendada.

### Precisam de decisão do usuário

1. **Domínio e CGNAT:** qual domínio usar, se o provedor usa CGNAT e, nesse caso, se aceita o Cloudflare Tunnel (terceiro no transporte, 2.7).
2. **Onde hospedar o PWA:** a recomendação é separado do servidor caseiro, como hoje (2.5).

### Fora do escopo da v1

- assinatura dos eventos por aparelho;
- sincronização em segundo plano;
- notificações push;
- papéis diferentes por aparelho;
- painel web;
- vários condomínios por aparelho;
- pareamento sem câmera;
- exportação a partir do servidor;
- expurgo feito pelo servidor;
- distribuição automática de M′ na rotação;
- assinatura ICP-Brasil.

---

## 10. Rastreabilidade da revisão de segurança

| Achado | Onde |
|---|---|
| C1 merge sempre, monotônico | 1, 4.5, 5, ID-028, ID-036 |
| C2 resposta nunca apaga; reconciliação só apaga o que expirou | 1, 3.8, 4.6, 7, ID-036 |
| C3 epoch, `head` < cursor, `baseRev` > atual = conflict | 4.1, 4.4, 4.6, 7, ID-027, ID-033, ID-036 |
| A1 backup v3 sem M, PIN 8+, rotação na v1, 2.4 corrigido, texto do README | 2.4, 2.6, 3.4, 3.9, 6.3, ID-031, ID-040, ID-041 |
| A2 código de recuperação protegido, revogação por código, limite diário, eventos | 3.6, 3.8, 4.8, ID-032, ID-034, ID-039 |
| A3 limpeza do store `sync` | 4.3, ID-031, ID-036, ID-039 |
| A4 pareamento em duas etapas, claim atômico, `condoId` e origem cifrados | 3.5, 3.6, ID-034, ID-037 |
| A5 piso do tombstone, piso e carência da retenção, data futura | 4.7, 5.3, ID-028, ID-036 |
| M1 `unwrapKey` para HKDF | 3.1, 6.2, ID-029 |
| M2 cabeçalho comparado byte a byte | 3.2, ID-030 |
| M3 migração com `DB_VERSION`, SW, aba antiga, ilegíveis, corrompidos | 3.3, ID-030 |
| M4 rótulo nulo no claim, AAD `device-label` | 3.4, 3.5, 4.1 |
| M5 exclusão decidida pelo envelope, tamanho do tombstone | 4.2, 7, ID-033 |
| M6 uso do código gera evento e exige código novo | 3.6, 4.8, ID-039 |
| M7 rate limit sem limite global, /64, `CF-Connecting-IP` | 6.6, ID-032 |
| M8 claim atômico | 3.5, ID-034 |
| M9 condomínio criado de backup usa M novo | 4.7, 6.3 |
| B1 metadados precisos | 2.2 |
| B2 Postgres sem logs com IP | 2.7, 6.7 |
| B3 MVCC, WAL, dumps | 2.7 |
| B4 cabeçalhos da API | 6.5 |
| B5 validação de `VITE_SYNC_ORIGIN` | 6.5, ID-035 |
| B6 ids UUID | 4.2 |
| B7 assinatura imutável | 4.9, 5.2 |
| B8 auditoria não autenticada | 2.6 |
| B9 `AbortController` | 6.3, ID-035 |
| B10 401 não apaga, permissões dos backups, digest, controlador = condomínio, decisão da KEK | 3.8, 6.7, 2.7, 3.1 |
