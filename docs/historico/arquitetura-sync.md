> **HISTÓRICO. Descreve o desenho antigo (cofre no aparelho e sincronização de ponta a ponta), removido no PR 9 da migração para o servidor central (`docs/arquitetura-servidor-central.md`). Não vale mais; fica só como registro das decisões.**

# Arquitetura da sincronização entre aparelhos (ID-012)

Status: desenho revisado após três passadas de segurança (rev. 4). Nenhum código do app implementado nesta frente; ID-027 (servidor) e ID-028 (domínio) em andamento por outros devs.
Base: branch `feature/id-012-sync-desenho`. No início, `npm run typecheck` e `npm test` estavam verdes (26 arquivos, 400 testes).
A seção 10 relaciona cada achado das revisões (C, A, M, B, N1–N17 e R1–R9) ao trecho que o resolve; a 10.4 lista as mudanças do esquema.

## 0. Decisões já tomadas (não reabrir)

- Backend próprio em Node/TypeScript + Postgres, no **servidor caseiro** do usuário, acessível pela internet.
- **Cifragem ponta a ponta.** O servidor guarda só blobs opacos e metadados mínimos não pessoais. Ele nunca recebe PIN, chave, nem nada derivado do PIN.
- **Offline-first.** O IndexedDB continua sendo a fonte local. Sem servidor configurado, o app funciona como hoje.
- **CLAUDE.md.** A regra "sem servidor" será reescrita no ID-041; o usuário já autorizou ao aprovar o servidor. Continuam valendo: sem terceiros, sem analytics, sem CDN.

## 1. Resumo da solução

1. **Chave mestra.** Cada condomínio tem um **segredo mestre M** aleatório de 256 bits. Dele derivam, via HKDF, a chave de dados (AES-GCM) e a chave de ids (HMAC). Em cada aparelho, M fica embrulhado pela chave do PIN (PBKDF2). No desbloqueio, M é desembrulhado direto para uma chave HKDF não extraível.
2. **O que o servidor guarda.** Apenas envelopes cifrados. Os ids são HMAC e os tamanhos vão em faixas fixas.
3. **Entrada de aparelho novo.** Por **pareamento em duas etapas**: QR mais um código de 6 dígitos: o aparelho novo mostra o código e o porteiro o digita no aparelho que autoriza. Ou pelo **código de recuperação** do síndico, com 128 bits aleatórios. Nenhum segredo é derivado de PIN, então vazar o banco não abre ataque de dicionário.
4. **Autenticação.** Cada aparelho tem um **token aleatório** de 256 bits gerado no próprio aparelho; o servidor guarda só o hash. Há revogação. Depois de revogar, a **rotação de M** (na v1) exige o código de recuperação atual. Os eventos críticos também vão para um **diário só de acréscimo fora do banco**, que a restauração reaplica.
5. **Sincronização.** Revisão monotônica por condomínio, com `FOR UPDATE` e **`epoch`**, que detecta restauração do banco. O push leva a revisão base e o pull é incremental.
6. **Merge sempre.** O pull aplica `merge(local, remoto)` sempre que existe versão local. O merge é comutativo, associativo, idempotente e monotônico, então servidor nenhum faz o aparelho regredir.
7. **Nenhuma resposta do servidor apaga dado local** (401, 403, 410, ausência de registro, epoch novo). Só um tombstone cifrado apaga, e apenas registros que já expiraram pela retenção efetiva local (mesma regra da reconciliação).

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
| Tamanho | Por faixa | Faixas de 512 B, 1, 2, 4, 8 e 16 KiB. Assinaturas em múltiplos de 16 KiB, e por isso distinguíveis. Tombstones têm tamanho fixo de 284 B cifrados, fora das faixas dos registros vivos. |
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
- **Risco residual da troca de chave (ID-040):** enquanto uma troca está pendente, M′ e o código novo R′ ficam gravados no aparelho, selados com a KEK′ derivada do PIN (a mesma proteção do cofre). Quem extrai o banco e quebra o PIN por força bruta obtém também R′, que só passa a valer se a troca for enviada. Por isso a tela mostra o aviso persistente de "Troca aplicada no servidor" quando a sondagem do motor recebe 200, e o aparelho não deve ficar com a troca pendente por muito tempo: conclua ou cancele.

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
- **Repetição e retenção pelo servidor.** O servidor não lê nem forja envelopes, mas pode entregar uma versão antiga e válida de um rid (mesma época, mesmo M) ou omitir registros e tombstones. O merge monotônico impede regressão onde já existe versão local; um aparelho novo, recuperado ou em resync pode receber estado defasado até um aparelho honesto reenviar. Epoch na AAD não resolveria (a repetição na mesma época continua possível, e o `restore.sh` troca o epoch mantendo M). Mitigação futura possível: contador cifrado por registro com o maior valor visto guardado localmente.

### 2.7 LGPD

- **Papéis.**
  - Controlador: **o condomínio**, representado pelo síndico.
  - Operador: quem hospeda e opera o servidor (o usuário). Se for a mesma pessoa, ela atua em nome do condomínio.
  - Não há suboperador terceiro: a Let's Encrypt só emite o certificado.
  - Com Cloudflare Tunnel (6.7), a Cloudflare passa a transportar os dados (cifrados) e tem de constar no aviso.
- **Dado novo.** Nenhum dado pessoal novo. Entram metadados técnicos (2.2) e o rótulo do aparelho, que é cifrado.
- **Retenção.**
  - A regra continua a mesma: 180 dias por padrão, com **piso de 30 dias** (4.8).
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
- **Encomenda ou assinatura corrompida.** A migração **não roda a cada desbloqueio**. O app grava `meta.migrationBlocked = {reason: 'corrupt', count}` (sem dado pessoal) e mostra em Ajustes: "Há N registros corrompidos." **Reparar (N13)** pede o PIN. Antes, oferece **"Baixar cópia dos registros ilegíveis"**: um arquivo com os bytes cifrados como estão no banco, já que não dá para decifrá-los. A tela avisa: "Esses registros não entram no backup e serão apagados deste aparelho." Depois de confirmado, descarta os ilegíveis e migra. Enquanto isso, o app funciona em v1 e a sincronização fica indisponível.
- **Falha transitória** (ex.: transação abortada). Não grava a marca; tenta de novo no próximo desbloqueio.

### 3.3b Migração v2 → v4 (ID-057d)

Depois do ID-057d o cofre é o **v4** (fechaduras, `docs/cofre-fechaduras.md`). O v2 (PIN único) só existe como ponto de partida da migração.

- **Cofre novo** (Setup, entrada num condomínio, restauração em aparelho vazio) já nasce v4, com a fechadura nº 0 (administração provisória).
- **Cofre v2 existente** migra no primeiro desbloqueio **com PIN digitado**, logo depois da migração v1 → v2 e antes de abrir a sessão. Só troca o cabeçalho: o M continua o mesmo e **nenhum registro é recifrado**. O mesmo PIN embrulha o mesmo M na fechadura nº 0.
  - Numa **única transação**: cabeçalho v4 (conferido contra o v2 lido) + canário `vault-epoch`. O marcador local `pe:cofre-v4` só é gravado depois do commit.
  - Fail-closed: se algo falhar ou o app cair no meio, tudo continua v2 (e tenta de novo no próximo desbloqueio); se o commit passou, é v4 completo, com canário.
  - Fica para o próximo desbloqueio sem PIN digitado (entrada por backup) ou com troca de chave pendente (o `next` dela é v2).
  - Não aplica as regras de PIN novo (`existingPin`): o PIN já abriu o cofre.
  - O M só existe em bytes dentro da migração, transitório, e é zerado no `finally`. Custo: 2 PBKDF2 a mais, uma vez.
  - Outras abas são avisadas por `pin-changed`. `DB_VERSION` sobe para 5 (sem mudar o esquema): abas com código antigo recebem `versionchange` e pedem "Recarregue", em vez de gravar um cabeçalho v2 por cima do v4.
- Ativação da sincronização, pareamento e entrada no condomínio funcionam em v4 (`activationBlocker` só recusa o v1). `sync-join.create` cria o v4 sobre o M do condomínio, com PIN de 8+ dígitos.

### 3.4 Criação do condomínio (primeiro aparelho)

1. **Código de cadastro.** No servidor, rodar `docker compose exec api node src/cli.ts enroll`. A CLI também tem `reset-recovery <condoId> <deviceId>` (o aparelho precisa estar ativo), `authorize-rotation <condoId>` (recusado se o condomínio tem código de recuperação) e `reenroll <condoId>` (códigos de uso único; `rotation` vale 24 h e `reenroll` 2 h). `reset-recovery` passa pela API (ver 4.2). O comando gera um código de uso único, com cerca de 100 bits, válido por 24 h. O servidor guarda só o hash (`cli_codes`, `purpose='enroll'`).
2. **Requisitos no aparelho.** Cofre v2, desbloqueado e **PIN com 8 ou mais dígitos**. Se o PIN for mais curto, o app exige a troca antes. Aviso na tela: "Com a sincronização, o PIN protege os dados de todos os aparelhos. Todos os porteiros precisam de PIN com 8 ou mais dígitos."
3. **Ativação.** O porteiro toca em **Ativar**, digita o código e confirma com o PIN. O aparelho gera o próprio token e envia `POST /v1/condos {enrollCode, keyId, tokenHash}`. A resposta é `{condoId, deviceId, epoch}`. Na mesma transação, o servidor grava **`recovery_reset_device = deviceId`** (N6) e o evento `device-added`.
4. **Rótulo.** O app chama `PUT /v1/devices/me` com o rótulo cifrado. AAD: `device-label:v1:<condoId>:<deviceId>`.
5. **Envio inicial.** O app grava a `sync-config` cifrada, marca tudo como `dirty` e envia.
6. **Código de recuperação.** O app conduz à criação do código (3.6). Pular exige tocar explicitamente em "depois".

### 3.5 Pareamento em duas etapas (A4, N7, N15)

A é o aparelho autorizado e desbloqueado. B é o aparelho novo.

1. **A cria o pareamento.** Após confirmar o PIN, A gera `pairingId` (UUID) e `S` (32 bytes). Deriva `Kp = HKDF(S,"pe:pair-wrap:v1")`, `auth = HKDF(S,"pe:pair-auth:v1")` e `Kc = HKDF(S,"pe:pair-confirm:v1")`. Monta `blob = AES-GCM(Kp, {M, condoId, apiOrigin}, AAD "pair:v1:<pairingId>")`, com no máximo **512 B** (N16). Envia `POST /v1/pairings {pairingId, authHash, blob}`. O pareamento vale 5 min; cada condomínio tem no máximo 3 ativos (vigentes, não vencidos); o 4º recebe `429 rate_limited`.
2. **QR.** A mostra `pe-pair:1:<host-da-api>:<pairingId>:<S em base64url>`.
3. **Claim de B.** O criador do pareamento precisa estar ativo (não revogado nem pendente); senão `404`. Revogar o criador apaga os pareamentos dele e revoga, como `pairing-expired`, os pendentes que ele deixou.
   Passos: B lê o QR, confere o host, gera o próprio token e envia `POST /v1/pairings/<id>/claim {auth, tokenHash}`. O servidor faz tudo **numa transação** (M8, N15):
   - `SELECT ... FROM condos WHERE id = (SELECT condo_id FROM pairings WHERE id=$1) FOR UPDATE`;
   - confere o **limite de 5 aparelhos adicionados por dia**, contando os adicionados hoje, os `pairing-rejected` de hoje e os pendentes (consulta exata em 4.1; N12, R6). Sem os recusados, o ciclo claim + "Não fui eu" devolveria o saldo. O limite é conferido de novo no confirm;
   - roda `UPDATE pairings SET claimed_device=$novo WHERE id=$1 AND claimed_device IS NULL AND expires_at>now() AND failures<5 AND auth_hash=$h RETURNING condo_id`;
   - se o UPDATE alterou uma linha, faz `INSERT INTO devices (..., pending=true)`.

   Se não alterou nenhuma linha, o servidor incrementa `failures` (quando o id existe) e responde `404`. Em caso de sucesso, devolve `{deviceId}`. O **token pendente só acessa `GET /v1/pairings/<id>/result`**; qualquer outra rota responde `403 pending`.
4. **Código de confirmação (N7).** A consulta `GET /v1/pairings/<id>` e recebe `{status:"claimed", deviceId, tokenHash}`. Os dois lados calculam:

   ```
   mac    = HMAC-SHA256(Kc, pairingId(16 bytes) || tokenHash_B(32 bytes) || deviceId(16 bytes))
   codigo = (u32 big-endian dos 4 primeiros bytes de mac) mod 1_000_000, com zeros à esquerda (6 dígitos)
   ```

   B mostra "Código: 482 913". Em A, o porteiro **digita** o código que aparece em B e toca em **Confirmar**. Ao lado do campo, A mostra o aviso contra engenharia social (R8): **"Digite só o código que aparece no aparelho novo que está na sua mão. Ninguém da administração pede este código por telefone ou mensagem."** Se o código digitado for diferente do calculado por A, o app não confirma e mostra "Código não confere. Toque em Não fui eu se não reconhece o aparelho." O botão **Não fui eu** fica sempre disponível.
5. **O que protege cada passo** (corrige a rev. 2, que tratava a mera comparação do código como a proteção principal):
   - **QR fotografado e usado antes de B.** O claim é de uso único. O claim de B recebe `404`, e B mostra: "Este QR já foi usado. No outro aparelho, toque em Não fui eu." Isso vale para qualquer 404 depois de um QR válido. "Não fui eu" revoga o intruso pendente.
   - **Servidor trocando o aparelho de B por outro.** O código depende de `Kc`, que só A e B conhecem (vem de S, e o servidor não tem S), e do `tokenHash` de B. Um servidor que trocasse `deviceId` ou `tokenHash` produziria em A um código diferente do que B mostra. Como o porteiro digita o código de B, a troca é detectada.
   - O porteiro digitar, em vez de só comparar, evita o "confirmar sem olhar".
6. **Confirmação (R8).** `POST /v1/pairings/<id>/confirm {code, deviceId, tokenHash}`, enviado **só depois de A conferir localmente o código para esse `deviceId` e esse `tokenHash`**. Se houver timeout ou nova tentativa, A reenvia os mesmos valores já conferidos e nunca confirma "às cegas". O servidor, sob `FOR UPDATE` do condomínio, faz duas coisas: confere de novo o limite de adição (`429 add_limit`) e executa `UPDATE pairings SET confirmed = true WHERE id = $1 AND claimed_device = $deviceId AND confirmed = false AND expires_at > now()`, exigindo `devices.token_hash = $tokenHash` para esse aparelho (pendente e não revogado). O limite é conferido depois do UPDATE: o `429` desfaz o UPDATE (rollback) e o aparelho segue pendente. Se nenhuma linha for alterada, responde `404` e não ativa nada. O servidor não confere o código, porque não tem `Kc`: valida só o formato (6 dígitos) e **não o guarda** (`security_events` não tem coluna para ele, e o código não tem valor depois da confirmação). Em caso de sucesso, ativa o aparelho e grava `device-added`. **Não fui eu**: `POST /v1/pairings/<id>/reject` revoga o pendente com o evento `pairing-rejected`, que não conta no limite de revogações, e apaga o pareamento. Reject sem claim só cancela o pareamento (sem evento); depois do confirm responde `404` (o aparelho já é ativo e sai por `DELETE /v1/devices/<id>`). O claim de B tem rate limit de 10/h por IP (agregado em /48).
7. **Resultado para B.** B consulta `GET /v1/pairings/<id>/result` com o próprio token e recebe `{blob, condoId, epoch, keyId}`, só depois de confirmado e só o aparelho reivindicado (outro token recebe `404`; `HEAD` recebe `405`). A primeira entrega grava `delivered_at`; o **mesmo** aparelho pode buscar de novo por 1 h (o blob só abre com `Kp`, derivada de S, que está no QR e o servidor não tem; repetir a entrega ao mesmo B autenticado é seguro). Passada a carência, o resultado dá `404` e a limpeza apaga o pareamento.
8. **Abertura do blob.** B decifra o blob e confere `condoId`, `apiOrigin` e `HKDF(M) = keyId`. Pede o PIN de 8 ou mais dígitos, cria o cabeçalho v2, grava o rótulo e faz o pull completo.
9. **Limpeza.** Um job (a cada 5 min, e não diário: o pendente conta no limite de adição até sair) revoga os aparelhos de pareamentos vencidos (motivo `pairing-expired`, com `token-revoked` no diário) e apaga esses pareamentos. Pareamento confirmado que B nunca retirou vale mais 1 h; depois some e o aparelho, que nunca recebeu M, é revogado do mesmo modo.

Aparelho que **já tem dados** entra pelo mesmo pareamento, em Ajustes > Entrar num condomínio (ID-038, ver 10.7).

### 3.6 Código de recuperação (A2, M6, N6)

- **Formato.** `R` são 16 bytes aleatórios, em base32 Crockford: 26 caracteres + 2 de verificação, em grupos de 4. Derivações: `Kr = HKDF(R,"pe:recovery-wrap:v1")` e `auth = HKDF(R,"pe:recovery-auth:v1")`. Blob: `AES-GCM(Kr, {M, condoId, apiOrigin}, AAD "recovery:v1:<condoId>")`, até 512 B.
- **Regra única de `PUT /v1/condo/recovery`:**
  - **com `currentAuth`**: aceito se `currentAuth` confere com o código atual (troca);
  - **sem `currentAuth`**: aceito **só se** `recovery_auth_hash IS NULL` **e** o ator é `recovery_reset_device`. Ao gravar, o servidor zera `recovery_reset_device`. Se o ator não é o `recovery_reset_device`, responde `403 recovery_not_reset_device` (distinto de `recovery_auth_required`, que quer dizer "já há código, mande o atual");
  - **idempotente**: se `authHash` e `blob` são iguais aos gravados, responde `204` sem diário e sem evento (a resposta anterior se perdeu e o app repete);
  - **mesmo `authHash` com outro blob**: `400` (o servidor nunca grava hash sem blob).
- **Diário (R1):** todo PUT aceito grava `recovery-set {hash, blob}` e, se for uma troca, também `recovery-retired {hash antigo}`. O `cli.ts reset-recovery` grava `recovery-retired` do código vigente, se houver.
- **Quem pode ser `recovery_reset_device`:** o criador do condomínio (3.4), o aparelho que acabou de usar o código, ou um aparelho indicado pela CLI `node src/cli.ts reset-recovery <condoId> <deviceId>`. Se esse aparelho for revogado, **só a CLI reabre**.
- **Uso do código, em duas etapas.**
  - `POST /v1/recovery/open {auth}` (sem token) devolve `{condoId, epoch, keyId, blob}` **sem consumir nada** e sem criar aparelho. Quem tem o código recebe M (embrulhado), então cada abertura **bem-sucedida** grava o evento de segurança `recovery-opened` (`via_recovery`, sem ator, **sem diário**); tentativa com código errado não grava (não há prova de nada e encheria a lista). Limites: `RECOVERY_OPEN_PER_HOUR = 10` por IP (/48) e `RECOVERY_OPEN_PER_DAY = 10` aberturas bem-sucedidas por condomínio (429 `rate_limited` depois disso; o claim não é limitado por ele). A tela Segurança mostra "Código de recuperação consultado" e o **destaca** quando não vem seguido, no mesmo dia (ou no seguinte, por fuso), de um `recovery-used` do condomínio; ele não espera auditoria cifrada. O app abre M, confere `condoId`, `apiOrigin` e `keyId`, gera R′, sela o blob novo com R′ e **mostra R′**.
  - `POST /v1/recovery/claim {auth, tokenHash, newAuthHash, newBlob}` (depois do "Anotei"). Numa única transação com `FOR UPDATE` (o hash é relido sob o lock, então dois usos têm um só vencedor): consome R, grava R′ **com** o blob (`recovery_reset_device = NULL`), cria o aparelho já ativo e grava os eventos `device-added` (`via_recovery`), `recovery-used` e `recovery-created`. No diário entram `recovery-retired` de R e `recovery-set` de R′, como na rotação. Responde `{deviceId, condoId, epoch, keyId}` (o app já tem o blob do `open`). `newAuthHash` deve ter 32 bytes e ser diferente do hash de R; `newBlob` até 512 B.
  - **Idempotente:** se R já foi consumido por este mesmo pedido (o hash vigente é `newAuthHash`, o blob é `newBlob` e existe, não removido, um aparelho com este `tokenHash`), a resposta é o mesmo sucesso, sem diário e sem evento. Cobre a resposta perdida.
  - Fica **fora do limite diário de adição** (R6): o abuso é contido pelo rate limit. **Contadores por IP separados** por rota (`open` 10/h, `claim` 5/h, `revoke` 5/h): esgotar um não bloqueia os outros.
  - **Não existe o estado "hash sem blob".** O condomínio troca de código num único passo; se o claim falhar, R continua valendo, e se ele passar, R′ já abre.
- **Revogar com o código.** `POST /v1/recovery/revoke {auth, deviceId}` revoga qualquer aparelho, sem limite diário. O evento é gravado com `via_recovery = true`.
- **Exibição.** O código aparece uma vez, com **Imprimir** (não há "Copiar": o código não passa pela área de transferência). Texto: "Guarde lacrado com o síndico. Quem tem este código acessa todos os dados."

### 3.7 Troca de PIN

É só local: decifra M com a KEK antiga, cifra com a nova e grava um cabeçalho v2 novo. Nada é recifrado, e os outros aparelhos não são afetados.

- Nova assinatura: `changePin(currentPin, newPin)`.
- Com sincronização, o PIN novo precisa ter 8 ou mais dígitos.
- O campo `droppedContacts` sai.
- As outras abas detectam a troca comparando os bytes do cabeçalho (M2).

### 3.8 Revogação, saída e respostas 401/403 (A2, N8, N11, N14)

**Revogação pelo app.** Caminho: Sincronização → Aparelhos → **Remover** (com PIN). Chama `DELETE /v1/devices/<id>`.

- O servidor, sob `FOR UPDATE` do condomínio, conta `security_events` do dia com `type='device-revoked' AND via_recovery=false`. A partir de 2, responde `429 revoke_limit`.
- **Não contam no limite (R6):** revogar um aparelho **pendente** (gravado como `pairing-rejected`, não como `device-revoked`), "Não fui eu" (`pairing-rejected`), a expiração (`pairing-expired`), as revogações da rotação (`device-revoked` com `via_recovery=true`) e as feitas com o código de recuperação (idem). As consultas estão em 4.1.
- **Limite esgotado:** a tela mostra "Limite de remoções de hoje atingido. Use o código de recuperação para remover mais." e abre o campo do código, que chama `POST /v1/recovery/revoke`.

**Sair da sincronização.** Chama `DELETE /v1/devices/me` (motivo `left`, evento `device-left`).

**Quando o app age sobre 401/403 (N8):**

1. Só age se a resposta tiver status 401 ou 403, `Content-Type: application/json`, JSON válido e `error` conhecido: `unauthorized`, `revoked` ou `pending`. Qualquer outra resposta (HTML de proxy, JSON inválido, código desconhecido) é **falha transitória** e segue o recuo normal.
2. **Primeira resposta válida:** só **suspende** a sincronização. Mostra "Sincronização suspensa: este aparelho pode ter sido removido. Tentando confirmar…" e não apaga nada.
3. **Confirmação:** uma nova tentativa, pelo menos 60 s depois, recebe a mesma resposta válida. Ou o porteiro toca em **Sair**.
4. Só então o app limpa `sync` e `sync-config`. Os dados locais **ficam**.
5. A resposta `403 revoked` traz `reason` (`revoked`, `key-rotated`, `left`, `pairing-rejected`, `pairing-expired` ou `restore`) e `on` (data). O app mostra o motivo e a data, por exemplo "Removido em 12/03 (troca de chave)", seguidos de **"Confirme com o síndico antes de parear de novo."** (N2).
6. **Exceção: `reason=restore` (R4).** O app **só suspende**: não limpa a `sync-config`, não gera M local novo e não pede pareamento. Mostra **"Servidor restaurado. Peça o código de recadastro ao administrador."**, com o campo do código (recadastro em 4.2).

**Depois de sair ou ser revogado (N14), exceto com `reason=restore`:** o app gera um **M local novo** e recifra tudo com ele, usando a mesma máquina da migração (3.3). Assim, quem quebrar o PIN de um aparelho desligado não obtém o M do condomínio. Falha transitória: tenta de novo no próximo desbloqueio, sem uma marca que trave o app.

**Nenhuma resposta do servidor apaga dados locais (C2).**

### 3.9 Rotação de M em duas fases (A1, N2, N9)

Usada depois de revogar um aparelho perdido. Caminho: Sincronização → **Trocar a chave do condomínio**, com PIN e **código de recuperação atual**.

**Fase 1, só local (preparar):**
- O aparelho R gera `rotationId` (UUID), M′ e um novo código de recuperação R′.
- Grava `meta['pending-rotation']`, cifrado com a KEK (AAD `pending-rotation:v1`): `{rotationId, wrappedNewM, newKeyId, wrappedNewRecovery}`.
- **M′ fica pendente.** O cabeçalho e os dados continuam com M.
- **R′ é exibido já nesta fase (R5)**, com o botão **"Anotei"**. O POST só sai depois do "Anotei". Enquanto existir `pending-rotation`, R′ volta a ser exibido a cada desbloqueio. Assim, uma queda entre o 200 e a conclusão local não deixa o condomínio com um código que ninguém viu.

**Fase 2 (confirmar no servidor):** `POST /v1/rotation`:

```json
{ "rotationId", "newKeyId", "recoveryAuth", "newRecoveryAuthHash", "newRecoveryBlob" }
```

O servidor executa numa transação:
1. `FOR UPDATE` no condomínio. Se o `rotationId` for **novo**, exige `X-Key-Id == condos.key_id`; senão responde `409 key_mismatch` (R7). Isso impede que um aparelho desatualizado rotacione por cima de uma rotação mais recente.
2. **Exige `recoveryAuth` igual ao código atual.** Sem isso, responde `403 recovery_auth_required`. Se o condomínio não tem código cadastrado, aceita no lugar um código de uso único gerado por `node src/cli.ts authorize-rotation <condoId>` (`cli_codes`, `purpose='rotation'`).
3. Apaga os `records` e os **`pairings` ativos** (R7).
4. Troca `key_id`, `epoch` e `last_rotation_id = rotationId`.
5. **Troca o código de recuperação na mesma transação**, gravando o novo hash e o novo blob.
6. Revoga os demais aparelhos com motivo `key-rotated`. Cada revogação vira um `device-revoked` com `via_recovery=true`, que não conta no limite (R6).
7. Grava o evento `key-rotated`.
8. Diário (R1, R2, R9), tudo no mesmo `tx`: `key-id {keyId, rotationId}`, `recovery-retired` do código antigo, `recovery-set` do novo e `token-revoked` de cada aparelho revogado. O `intent` vai antes do COMMIT e o `commit` depois.

**Detalhes da implementação.** `recoveryAuth` é texto: os 32 bytes do código em base64 ou, sem código cadastrado, o código `rotation` da CLI (consumido na mesma transação; com código cadastrado, o da CLI não vale). A rotação zera também `bytes_used`, `records_count` e `gc_rev` junto com os `records` (`rev` nunca volta). `newKeyId` igual ao atual responde `409 rotation_conflict`; `newRecoveryAuthHash` igual ao atual, `400`. A ordem de locks é a do push: condomínio, depois o aparelho que age. O evento `recovery-changed` (ou `recovery-created`, se não havia código) acompanha o `key-rotated`. Gravar um código de recuperação (PUT ou rotação) invalida os códigos `rotation` pendentes do condomínio. Repetir o mesmo `rotationId` exige o mesmo `newKeyId` já adotado; outro valor responde `409 rotation_conflict`.

**Idempotência:** se `last_rotation_id` já é igual a esse `rotationId`, o servidor responde `200` com o mesmo `epoch` sem refazer nada. Nesse caso não confere `X-Key-Id`, porque o aparelho ainda usa a chave antiga. `rotationId` novo com `X-Key-Id` desatualizado: `409 key_mismatch`.

**`GET /v1/rotation/<rotationId>` (R7)** responde `200` só se esse id for o `last_rotation_id` vigente, e `404` para o que nunca foi aplicado e para uma rotação **anterior à última** (aplicada e depois superada). Não confere `X-Key-Id`. **Correção (ID-040):** o aparelho que tinha uma rotação pendente e foi superado por outra **não chega a ver o 404**: o token dele foi revogado pela rotação posterior, então a consulta dá `403 revoked` com motivo `key-rotated` e segue o 3.8 (suspende; a mesma resposta 60 s depois confirma a remoção, que descarta o pendente e mantém os dados). O 404 só aparece depois de restaurar o servidor e recadastrar. **Um 404 nunca descarta M′ sozinho:** quem descarta é o "Cancelar" da tela, depois de consultar.

**Depois do 200:** R recifra tudo com M′ e troca o cabeçalho numa única transação (máquina do `rekey`). Apaga `pending-rotation` (R′ já foi anotado na fase 1) e reenvia tudo, com rids novos.

**Retomada após queda:**
- **Entre o envio e o 200:** no próximo desbloqueio, o app encontra `pending-rotation` e repete o POST (idempotente).
- **Cancelar:** sem `postedAt` (o POST nunca saiu) descarta direto, sem consultar. Com `postedAt`, consulta `GET /v1/rotation/<rotationId>`: `200` conclui a troca em vez de descartar; só o `404` descarta; sem rede, não descarta. Assim M′ nunca se perde depois de o servidor tê-lo adotado.
- **Motor pausado:** com `pending-rotation` o ciclo só faz a consulta `GET` (nem pull nem push) e o status mostra "Troca de chave pendente. Sincronização pausada.". O 401/403 da consulta segue o 3.8.
- **Envio interrompido:** R ainda tem tudo localmente e continua de onde parou.

**Outros aparelhos:** recebem `403 revoked` com motivo `key-rotated` e seguem o 3.8. Para voltar, pareiam de novo; as mudanças locais entram pelo ID-038. Distribuir M′ cifrado por M não serve, porque o aparelho revogado conhece M.


---

## 4. Protocolo de sincronização

### 4.1 Esquema (migration `0001_init.sql`, ID-027)

```sql
CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_on date NOT NULL DEFAULT current_date);

-- códigos de uso único gerados pela CLI (antes: enroll_codes)
CREATE TABLE cli_codes (
  code_hash  bytea PRIMARY KEY,
  purpose    text NOT NULL CHECK (purpose IN ('enroll','reenroll','rotation')),
  condo_id   uuid,                                -- nulo só em 'enroll'
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false,
  CHECK ((purpose = 'enroll') = (condo_id IS NULL))
);

CREATE TABLE condos (
  id                    uuid PRIMARY KEY,
  epoch                 uuid NOT NULL,              -- trocado na restauração e na rotação
  key_id                bytea NOT NULL CHECK (length(key_id) = 16),
  rev                   bigint NOT NULL DEFAULT 0,
  gc_rev                bigint NOT NULL DEFAULT 0,
  bytes_used            bigint NOT NULL DEFAULT 0,
  recovery_auth_hash    bytea UNIQUE,
  recovery_blob         bytea CHECK (length(recovery_blob) <= 512),
  recovery_reset_device uuid,                       -- criador ao criar (N6)
  last_rotation_id      uuid,                       -- idempotência da rotação (N9)
  created_on            date NOT NULL DEFAULT current_date
);

CREATE TABLE devices (
  id             uuid PRIMARY KEY,
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  token_hash     bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  label_blob     bytea CHECK (length(label_blob) <= 512),
  pending        boolean NOT NULL DEFAULT false,
  created_on     date NOT NULL DEFAULT current_date,
  last_seen_on   date NOT NULL DEFAULT current_date,
  revoked_on     date,
  revoked_reason text CHECK (revoked_reason IN
                   ('revoked','key-rotated','left','pairing-rejected','pairing-expired','restore')),
  CHECK ((revoked_on IS NULL) = (revoked_reason IS NULL))
);

CREATE TABLE records (
  condo_id   uuid    NOT NULL REFERENCES condos ON DELETE CASCADE,
  rid        bytea   NOT NULL CHECK (length(rid) = 16),
  rev        bigint  NOT NULL,
  blob       bytea   NOT NULL,
  deleted    boolean NOT NULL DEFAULT false,
  deleted_on date,
  -- tombstone: exatamente 284 B; vivo: a partir de 540 B (N1)
  CHECK ((deleted AND length(blob) = 284) OR (NOT deleted AND length(blob) BETWEEN 540 AND 262172)),
  PRIMARY KEY (condo_id, rid)
);
CREATE UNIQUE INDEX records_by_rev ON records (condo_id, rev);

CREATE TABLE pairings (
  id             uuid PRIMARY KEY,
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  created_by     uuid NOT NULL REFERENCES devices,
  auth_hash      bytea NOT NULL CHECK (length(auth_hash) = 32),
  blob           bytea NOT NULL CHECK (length(blob) <= 512),
  expires_at     timestamptz NOT NULL,
  failures       int NOT NULL DEFAULT 0,
  claimed_device uuid REFERENCES devices,
  confirmed      boolean NOT NULL DEFAULT false
);

CREATE TABLE security_events (
  id            bigserial PRIMARY KEY,
  condo_id      uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN (
                  'device-added','device-revoked','device-left','pairing-rejected','pairing-expired',
                  'recovery-created','recovery-changed','recovery-used','recovery-reset','recovery-opened',
                  'key-rotated','condo-reenrolled','restore-applied')),
  via_recovery  boolean NOT NULL DEFAULT false,
  actor_device  uuid,
  target_device uuid,
  occurred_on   date NOT NULL DEFAULT current_date
);
CREATE INDEX security_events_by_day ON security_events (condo_id, occurred_on, type);
```

- **Contador de revisão.** Fica na linha do condomínio, sob `FOR UPDATE`. Um `bigserial` não serve: confirmações fora de ordem fariam o cliente perder revisões.
- **Limites diários (N11, N12, R6).** Contados dentro da transação que faz `SELECT 1 FROM condos WHERE id = $c FOR UPDATE`:
  - revogações sem código, em `DELETE /v1/devices/:id` de um aparelho **não pendente**:
    `SELECT count(*) FROM security_events WHERE condo_id=$c AND type='device-revoked' AND NOT via_recovery AND occurred_on=current_date`. Com 2 ou mais, responde `429 revoke_limit`;
  - adições no **claim** de pareamento:
    `(SELECT count(*) FROM security_events WHERE condo_id=$c AND type IN ('device-added','pairing-rejected') AND NOT via_recovery AND occurred_on=current_date) + (SELECT count(*) FROM devices WHERE condo_id=$c AND pending AND revoked_on IS NULL)`. Com 5 ou mais, responde `429 add_limit`;
  - adições no **confirm**: só a primeira parcela (adicionados + recusados de hoje), que precisa ficar abaixo de 5;
  - eventos gravados com `via_recovery=true`, e que por isso não entram nas contagens: claim por código de recuperação (`device-added`), revogação por código e revogações da rotação (`device-revoked`);
  - revogar pendente grava `pairing-rejected`; o recadastro grava `condo-reenrolled`. Nenhum dos dois conta.
- **Expurgo.** Os `security_events` saem com 365 dias.

### 4.2 Diário de segurança fora do banco (N5, R1, R2, R3, R4, R9)

O diário é um arquivo **só de acréscimo**, num volume próprio (`/journal/security.log`, diretório `0700`, arquivo `0600`). Fica fora do volume do Postgres e fora dos dumps.

**Formato** (uma linha JSON canônica por evento):

```
{"seq":41,"phase":"intent","tx":"<uuid>","t":"token-revoked","condo":"<uuid>","hash":"<hex>","reason":"key-rotated","on":"2027-03-12","h":"<hex>"}
{"seq":42,"phase":"commit","tx":"<uuid>","h":"<hex>"}
```

- **Encadeamento (R3).** `h = SHA-256(h_anterior || linha_sem_h)`. A linha 1 usa `h_anterior` = 32 bytes zero. `seq` cresce de um em um e nunca se repete.
- **Um único escritor.** Só a API escreve no diário, como **instância única** (não há réplicas): `seq` e `h` vivem na memória dela. `Journal.open`, que repara a última linha incompleta, só roda na subida da API. A CLI nunca abre o arquivo: o que precisa gravar nele (`reset-recovery`) vai por um **listener administrativo** da própria API, em `127.0.0.1:ADMIN_PORT` (padrão 8788), porta separada e não publicada no compose. A API gera a cada subida um segredo de 32 bytes, grava em `os.tmpdir()/portaria-admin.secret` (0600; configurável por `ADMIN_SECRET_PATH`; **fora do volume do diário**, para a cópia dele não levar o segredo) e o compara em tempo constante; qualquer rota que não seja `POST /admin/reset-recovery` responde `404`, segredo errado `401`. Sem a API rodando, a CLI falha com mensagem clara, sem gravar. **Garantia do escritor único:** na subida, antes de abrir o diário, a API toma `pg_try_advisory_lock` numa conexão dedicada, presa enquanto o processo vive; sem o lock, recusa subir com mensagem clara, e se a conexão cair a API encerra. Uma falha ao gravar a linha `commit` depois do COMMIT envenena o diário (a API encerra), como a falha de escrita.
- **Tipos de evento** (`hash` e `keyId` em hex; `blob` em base64):

| `t` | Campos | Quando |
|---|---|---|
| `token-revoked` | `hash`, `reason` | **Toda** revogação, seja qual for o motivo: `revoked`, `key-rotated`, `left`, `pairing-rejected`, `pairing-expired`, `restore` (R9) |
| `recovery-set` | `hash`, `blob` | Criação, troca, código novo após uso, rotação |
| `recovery-retired` | `hash` | Troca (o antigo), uso (o consumido), rotação (o antigo), `cli.ts reset-recovery` |
| `key-id` | `keyId`, `rotationId?` | Rotação e `reenroll` que adota um `keyId` diferente |

**Gravação (R2):**
1. Dentro da transação e **antes do COMMIT**, a API acrescenta as linhas `intent` de todos os eventos da transação (mesmo `tx`) e faz `fsync`.
2. Faz o `COMMIT`.
3. Acrescenta a linha `commit` do `tx` e faz `fsync`.

Se o processo cair entre os passos 2 e 3, o `tx` fica sem `commit`, e isso é tratado na reaplicação.

**Reaplicação pelo `restore.sh`, depois do `pg_restore`:**
1. **Confere a cadeia.** Recalcula `h` linha a linha e mostra o `seq` e a data da última linha válida.
   - Cadeia quebrada: para e pede a confirmação do operador. A opção padrão é o **modo sem diário**.
   - **Diário restaurado de backup**, e não o arquivo vivo do servidor: o guia manda usar o **modo sem diário**, porque um diário antigo não tem os eventos posteriores.
2. **Para cada condomínio, na ordem de `seq`:**
   - `token-revoked`: aplicado **já com o `intent`**. Revogar a mais é sempre seguro. Revoga `devices.token_hash = hash` com o `reason` do diário.
   - `recovery-set`, `recovery-retired` e `key-id`: aplicados **só com o `commit`**. O estado final do código é o último `recovery-set` cujo hash não foi aposentado depois; se não sobrar nenhum, `recovery_auth_hash = NULL`. Do último `key-id` saem `key_id` e `last_rotation_id`. Se o `key_id` do dump for diferente, os `records` do condomínio são apagados.
   - Se o condomínio tiver um `intent` de `recovery-*` ou `key-id` **sem `commit`**, o estado é incerto. Esse condomínio vai para o **modo sem diário**.
3. `UPDATE cli_codes SET used = true;` (R1). Códigos da CLI emitidos antes do dump podem ter sido usados depois dele, então todos são invalidados e o operador gera novos se precisar.
4. Troca o `epoch` de cada condomínio e grava o evento `restore-applied`.

**Modo sem diário** (por condomínio, ou para todos):
- revoga **todos** os aparelhos com `reason=restore`, registrando `token-revoked` no diário;
- apaga o código de recuperação, troca o `epoch` e marca os `cli_codes` como usados.

O diário continua sendo acrescentado: o `seq` nunca volta.

**`jseq` nas respostas (R3):**
- Toda resposta autenticada traz `jseq`, o último `seq` do diário, que a API lê na inicialização e mantém em memória.
- O cliente guarda o maior `jseq` já visto na `sync-config` cifrada.
- Se receber um `jseq` **menor** que o guardado, o cliente **suspende** a sincronização: não envia nem aplica nada e mostra **"Servidor restaurado com diário antigo. Avise o administrador."**
- Uma resposta `403` com `reason=restore` tem precedência sobre essa checagem.
- Uma `sync-config` nova (pareamento ou recadastro) começa com `jseq = 0`.

**Cópia fora do servidor (opcional, documentada):** o container `backup` pode copiar o diário de hora em hora para outra máquina (por exemplo, `rsync` por SSH com chave restrita a escrita). Mesmo assim, a cópia é "diário de backup" e, na restauração, o guia manda usar o modo sem diário. Ela serve para auditoria e para o operador comparar `seq` e data.

**Recadastro depois de uma restauração (R4):**
- **No cliente:** um `403 revoked` com `reason=restore` **só suspende**. Não gera M local novo (N14 não se aplica) e não limpa a `sync-config`. A tela mostra **"Servidor restaurado. Peça o código de recadastro ao administrador."**, com um campo para o código.
- **No servidor:** `node src/cli.ts reenroll <condoId>` gera o código. **A autorização vem desse código**: só quem opera o servidor consegue gerá-lo. O aparelho chama `POST /v1/condos/<id>/reenroll {code, keyId, tokenHash}`, e o servidor executa numa transação com `FOR UPDATE`:
  1. Confere que o código existe, tem `purpose='reenroll'`, é do condomínio, não foi usado e não expirou. Marca como usado (**consumo atômico**).
  2. Exige **zero aparelhos ativos**, isto é, `SELECT count(*) FROM devices WHERE condo_id=$c AND revoked_on IS NULL` = 0, contando também os pendentes. Se houver algum, responde `409 devices_active`.
  3. **Adota o `keyId` apresentado.** Se for diferente do atual, apaga os `records`, grava `key_id`, registra `key-id` no diário e troca o `epoch`.
  4. Cria o aparelho, grava `recovery_reset_device` com ele e registra o evento `condo-reenrolled` (que não conta no limite de adição).
  5. Aposenta o código de recuperação vigente, se houver (`recovery-retired` no diário, hash e blob a `NULL`): ele pode ser de antes da restauração ou embrulhar o M antigo, e o aparelho novo cadastra outro sem `currentAuth`. Apaga também os `pairings`.
  - Ordem: código válido (só leitura; senão `404`, para não revelar o estado do condomínio a quem não tem código) → zero aparelhos ativos ou pendentes (senão `409 devices_active`, **sem tocar em `cli_codes`**: o operador reaproveita o código) → consumo atômico. O código `reenroll` vale **2 h**. Com `keyId` novo, `last_rotation_id` volta a `NULL`; com o mesmo `keyId`, `records` e `epoch` ficam e não há `key-id` no diário. Rate limit de 5/h por IP.
- **Depois:** o aparelho reenvia tudo, pelo resync de 4.7, e cria um código de recuperação novo. Os demais pareiam a partir dele.

**`key_mismatch` com `epoch` novo:** o cliente suspende e mostra "Servidor restaurado de antes da troca de chave. Avise o administrador." Não oferece parear de novo e não apaga nada.

### 4.3 Envelope

```
texto claro = [u32 BE: tamanho][JSON UTF-8][zeros até a faixa]
JSON = { "v":1, "kind":"pkg"|"sig"|"contact"|"condo-settings"|"audit", "id":string, "deleted"?:true, "body"?:..., "deviceId":uuid }
```

- **Cifragem.** AES-GCM com a chave de dados, IV aleatório e AAD `sync:v1:<condoId>:<rid hex>`. Overhead: 12 B de IV + 16 B de tag.
- **Faixas de tamanho (N1).**
  - Registro vivo: 512 B, 1, 2, 4, 8 ou 16 KiB de texto claro; assinaturas em múltiplos de 16 KiB até 256 KiB. Cifrado, ocupa de **540 B** a 262 172 B.
  - **Tombstone:** **256 B** de texto claro, **284 B** cifrado. Fica **fora** das faixas vivas, e nenhum registro vivo tem esse tamanho.
- **Ids (B6, N4).**
  - `pkg`, `sig` e `audit`: UUID v4 minúsculo. `deviceId` também.
  - `condo-settings`: id fixo `"condo-settings"`.
  - **`contact`: o id é a chave do apartamento `BLOCO|APTO`**. É validado pelo parser de bloco/apto do domínio (`normalizeBlock` e `normalizeUnit` têm de devolver o próprio valor; apto não pode ser vazio). Não é UUID. O corpo traz `{block, unit, entries, updatedAt}` e não leva o id local do contato, que continua só no aparelho.
  - Em todos os tipos, `HMAC(kind:id) === rid`.
- **Exclusões (M5).**
  - O cliente decide se algo foi excluído **só pelo `deleted` de dentro do envelope**. Coluna e envelope divergentes contam como suspeito.
  - O servidor aplica a mesma regra do `CHECK` (tombstone = 284 B com `deleted`, vivo ≥ 540 B sem `deleted`). Um item fora da regra volta como `rejected` no push (4.5).
- **Falha de validação.** O registro é ignorado, o local é mantido e o contador de **suspeitos** aumenta.

### 4.4 Estado local (IndexedDB v3)

- **Store `sync`:** `{rid → {rev, dirty}}`.
- **`meta['sync-config']`:** cifrado. Guarda `{condoId, deviceId, token, epoch, cursor, jseq, apiOrigin, suspicious, suspendedSince?, suspendedReason?, retentionReductionSeenAt?}`.
- **`meta['pending-rotation']`:** só durante a rotação (3.9).
- **Limpeza (A3).** `sync` e `sync-config` são apagados na restauração de backup, em "Apagar tudo", em "Sair" e na revogação confirmada (3.8). Nesses dois últimos casos, o app também gera um M local novo (N14).

### 4.5 Push (N1)

1. **Marcação.** Toda gravação da `Session` marca `dirty` nos rids afetados, na mesma transação.
2. **Lotes.** Até 100 itens ou 2 MiB. Assinaturas vão antes das encomendas. `baseRev` = rev conhecida, ou 0 se o registro é novo.
3. **Servidor.** Uma transação com `FOR UPDATE` no condomínio e **status por item**:
   - `ok`, com a nova `rev`, quando `baseRev` é igual à rev atual;
   - `conflict`, com `current: {rev, blob, deleted} | null`, quando `baseRev` é diferente, **inclusive maior** que a atual, ou quando o rid não existe e `baseRev` > 0;
   - **`rejected`**, com `reason` (`size`, `tombstone_size`, `duplicate_rid`, `quota` ou `invalid` — item malformado), quando o item não passa na validação. Os outros itens do lote seguem normalmente. O cliente trata `reason` desconhecido como rejeição genérica, sem reenviar em laço. Um `conflict` pode vir com `truncated: true` e `current` sem blob quando a resposta passa do orçamento de 4 MiB; o cliente busca o registro pelo pull.

   O lote inteiro só recebe `400` se o corpo não for JSON válido, não tiver a forma esperada ou faltar `X-Key-Id`; `X-Key-Id` diferente do condomínio dá `409 key_mismatch` com `epoch` e `head`. O pull inicial e o resync usam `full=1` em todas as páginas, sempre começando em `since=0` (sem `full=1`, `since < gc_rev` dá `410`).
4. **Cliente, item `ok`:** grava `{rev, dirty:false}`, desde que o registro local não tenha mudado no meio (a conferência é pelo IV).
5. **Cliente, item `conflict`:** aplica `merge(local, remoto)`, grava a rev remota (0 se `current: null`) e mantém `dirty` se o resultado diferir do remoto.
6. **Cliente, item `rejected`:** continua `dirty`, o contador de suspeitos sobe e o item não é reenviado em laço. Ele volta a ser enviado só depois de uma nova gravação local.

### 4.6 Pull (C1)

- `GET /v1/sync/pull?since=<cursor>&limit=500`. Toda resposta traz `epoch` e `head`.
- Se o `epoch` mudou ou se `head < cursor`, o cliente faz um resync (4.7). Exceção: `key_mismatch` com `epoch` novo segue a regra de 4.2.
- Para cada mudança recebida:
  - **Já existe registro local:** aplica sempre `merge(local, remoto)`. Se o resultado diferir do remoto, marca `dirty`.
  - **Não existe registro local:** aplica o remoto, desde que passe na validação.
  - **Tombstone:** aplica as regras de 4.8.
- O cursor só avança depois de gravar a página.

### 4.7 Resync completo e reconciliação (C2, C3, N10)

**Quando acontece:** resposta `410`, `epoch` diferente, `head < cursor`, ou `conflict` com `current: null` num rid que estava sincronizado.

1. Zera as revs do store `sync`, mantendo os `dirty`. Baixa com `since=0&full=1` e aplica o merge.
2. **Reconciliação.** Para cada registro local que não veio do servidor:
   - `pkg` e `sig`: apaga **só** se `isExpired` com a **retenção efetiva local** (piso de 30 dias e carência, 4.8);
   - `audit`: apaga só se `at < agora - 365 dias` (estritamente mais de 365 dias);
   - telefones e ajustes: nunca são apagados;
   - o restante vira `dirty` com `baseRev=0` e é reenviado.

   **A ausência no servidor, sozinha, nunca apaga nada.**
3. Grava o novo `epoch` e o `head`. Avisa: "O servidor foi restaurado; reenviando N registros".

**Restauração do `pg_dump`:** obrigatoriamente pelo `restore.sh`, que troca o epoch e reaplica o diário (4.2).

### 4.8 Exclusões, tombstones e retenção (A5, N3, N10)

- **Origem das exclusões.**
  - Expurgo por retenção de `pkg` (com suas assinaturas, inclusive as de `extraSignatureIds`).
  - Expurgo de `audit` com mais de 365 dias: também gera tombstone (N10).
  - O "Desfazer" é um cancelamento, não uma exclusão.
  - "Apagar tudo" e "Sair" são ações só locais.
- **Quando um tombstone recebido é aplicado (N3).** Vale a **mesma regra do `reconcile`**: `applyTombstone(local, retençãoEfetiva, now)` só apaga se o registro local não existir, ou se:
  - `pkg`: `isExpired(local, retençãoEfetiva, now)`;
  - `sig`: todas as encomendas locais que a referenciam podem ser apagadas, ou nenhuma a referencia;
  - `audit`: `local.at < now - 365 dias`.

  Fora disso, o tombstone é **ignorado e conta como suspeito**. O registro local fica, e o rid recebe a rev do tombstone.

  O servidor **não tem como conferir** idade nem expiração, porque o registro é opaco. As regras de tombstone de `audit` e de `pkg` valem no cliente, que é quem decide apagar.
- **Retenção efetiva.** `effectiveRetention` aplica:
  - piso de **30 dias** (`parseCondoSettings` recusa valores menores);
  - **carência de 7 dias** para uma redução vinda de outro aparelho, contada a partir de quando este aparelho a viu (`retentionReductionSeenAt`), com aviso;
  - aumento vale na hora.
- **Datas no futuro.** Versão remota com `updatedAt` ou `events[].at` mais de 24 h à frente do relógio local é recusada e conta como suspeita.
- **GC.** Um job diário apaga tombstones com `deleted_on < hoje - 90 dias` e atualiza `gc_rev`.
- **Backup local e sincronização (N17).** Restaurar um backup num aparelho sincronizado:
  - avisa antes: **"A sincronização será desligada neste aparelho. N mudanças ainda não enviadas serão perdidas."** (N = rids `dirty`; o aviso não aparece se N = 0);
  - limpa `sync` e `sync-config`;
  - cria um cofre v2 com M novo.

  Para voltar, é preciso parear de novo (ID-038) ou criar um condomínio novo, que usa esse M (M9).

### 4.9 Eventos de segurança (A2, M6)

São duas camadas, mostradas a todos os aparelhos em Sincronização → **Segurança**:

1. **Servidor (`security_events`).**
   - Grava: aparelho adicionado, revogado, saiu, recusado, expirado; código de recuperação criado, trocado, usado, reaberto pela CLI, **consultado** (`recovery-opened`: o `open` entregou o blob sem consumir o código; sem diário, no máximo 10 por dia por condomínio); rotação; recadastro; restauração aplicada. Inclui `via_recovery`.
   - Um cliente desonesto não consegue impedir que esses eventos sejam gravados.
2. **Cifrada (`kind: "audit"`, imutável, expurgada com 365 dias).**
   - O aparelho que agiu grava `{type, at, by: operador, deviceLabel, targetLabel?}`.
   - Um evento do servidor sem o par cifrado aparece destacado: "Ação sem registro do aparelho".
   - `recovery-opened` não tem par cifrado (quem consulta ainda não tem cofre): aparece destacado quando não vem seguido de `recovery-used` no mesmo dia.
   - Esses eventos não são autenticados por aparelho (2.6).

### 4.10 O que sincroniza

| Dado | Sincroniza? | Regra |
|---|---|---|
| Encomendas | Sim | Merge da seção 5; tombstone conforme 4.8 |
| Assinaturas | Sim | Imutáveis: vale a primeira; uma divergente é suspeita (B7) |
| Telefones | Sim | Id = `BLOCO\|APTO` (N4). LWW por `(updatedAt, deviceId)`. Remover = corpo com `entries: []` e `deleted: true` (exclusão lógica, **não** é tombstone) |
| Ajustes do condomínio (`retentionDays` ≥ 30, `autoLockMinutes`, `unitList`) | Sim | LWW; redução de retenção com carência |
| Ajustes do aparelho (`lastBlock`, `lastOperator`, `lastBackupAt`) | Não | Locais |
| Auditoria | Sim | Imutável; tombstone só com mais de 365 dias (N10) |
| Bloqueio por tentativas, cabeçalho do cofre | Não | Locais |


---

## 5. Resolução de conflitos (domínio puro)

O merge fica em `src/domain/merge.ts`, sem DOM, sem IndexedDB e sem relógio. A conferência de datas futuras (4.8) é uma função separada que recebe `now`.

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

A função é `applyTombstone(local, retençãoEfetiva, now)`. É pura, fica no domínio e usa exatamente a regra do `reconcile`:

- `pkg`: só se `isExpired`;
- `sig`: só se as encomendas que a referenciam podem ser apagadas;
- `audit`: só com mais de 365 dias.

As regras completas estão em 4.8.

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
  - `applyTombstone(local, retençãoEfetiva, now)`, com a mesma regra do `reconcile` (N3);
  - `rejectsFuture(record, now)` (24 h);
  - `effectiveRetention(local, remoto, seenAt, now)` (piso e carência);
  - `reconcile(localIds, serverIds, isExpired)` (C2).
- `sync-envelope.ts`: `parseEnvelope` (UUID para pkg, sig e audit; `BLOCO|APTO` validado para contact; id fixo nos ajustes; tamanhos).
- `recovery-code.ts`: formato e verificação do código de recuperação.
- `pairing-qr.ts`: formato e leitura do QR.
- `pairing-confirm.ts`: transforma os bytes do código de confirmação nos 6 dígitos.
- `duplicates.ts`: detecta etiquetas pendentes repetidas.
- `sync-status.ts`: textos de estado da sincronização.
- `types.ts` e `package-parse.ts`: novo campo `extraSignatureIds`.
- Novos tipos: `CondoSettings` (com `retentionDays` ≥ 30 e `updatedAt`) e `AuditEvent`.

### 6.2 `src/crypto/` (não importa `db` nem `ui`)

- `vault.ts`:
  - `VaultHeaderV2`, `createVault`, `openVault` (via `unwrapKey` para HKDF não extraível) e `rewrapMaster(currentPin, newPin)`;
  - `masterBytesForTransfer(pin, header)`, de uso restrito a pareamento, recuperação e rotação;
  - `migrateFromV1`;
  - `sameVaultHeader` passa a comparar todos os campos.
- `keys.ts`: derivações HKDF (`deriveUseKeys` de M; `derivePairingKeys(S)` com Kc; `deriveRecoveryKeys(R)`), `pairingAad`/`recoveryAad`, `hmacRid`, `sha256` e `confirmationMac`/`confirmationCodeFor`.
- `envelope.ts`: `sealEnvelope`/`sealTombstone` (só selam o que aceitariam abrir; IV sempre aleatório) e `openEnvelope` (tamanho antes de decifrar, faixa mínima canônica, confere rid = HMAC(tipo:id), nunca lança).
- `envelope.ts`: `sealEnvelope`, `openEnvelope` e `sealTombstone` (256 B de texto claro e 284 B cifrados, fora das faixas vivas).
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
  - **abort por geração (B9)**: o transporte guarda uma geração. `abortAll()` (chamado por `Session.dispose`) avança a geração, cancela o que está em andamento e fecha o transporte: um `request` iniciado depois, ou cuja resposta termine depois, rejeita com `SyncAbortedError` e a resposta é descartada. A sessão seguinte chama `resume()` antes do primeiro request. Nenhuma chave fica referenciada por closures pendentes.
- `sync-transport.ts`:
  - `fetch` só para a origem do build, com timeout de inatividade de 15 s (reiniciado a cada cabeçalho ou pedaço do corpo) e teto total de 120 s, corpo de pedido de até 2 MiB (`SyncPayloadTooLargeError`), `credentials:'omit'`, `cache:'no-store'`, `redirect:'error'`, `Authorization` e `X-Key-Id`;
  - validação estrita das respostas antes de decifrar.
- `sync-setup.ts`: ativar, parear (os dois lados, em duas etapas), recuperar, revogar, sair (com M local novo, N14) e rotacionar (duas fases, `pending-rotation`, N9).
- `backup.ts` (A1):
  - O **backup v3** gera uma chave de backup aleatória BK, recifra os registros com ela e grava BK embrulhada pela KEK de um salt novo, derivado do PIN atual.
  - **Não leva M**, nem `sync`, nem `sync-config`.
  - Restaurar v1, v2 ou v3 cria um cofre v2 com **M novo** e recifra tudo com ele.
  - A restauração continua validando PIN e integridade antes de apagar.
  - Com a sincronização ligada, avisa: "A sincronização será desligada neste aparelho. N mudanças ainda não enviadas serão perdidas." (só se N > 0). Para voltar, é preciso parear de novo.
- `coordination.ts`: nova mensagem `data-changed`, sem dado.

### 6.4 `src/ui/`

- **Ajustes → Sincronização.** Só aparece se o build tem origem de API. Estados:
  - desligado: **Ativar**;
  - ligado: status, **Sincronizar agora**, **Adicionar aparelho**, **Aparelhos**, **Segurança** (eventos), **Código de recuperação**, **Trocar a chave do condomínio**, **Sair**;
  - removido.
- **Avisos:** contador de registros suspeitos; redução de retenção em carência; PIN curto (precisa de 8+ dígitos); código de recuperação obrigatório depois de usar o código ou de rotacionar.
- **Auth, primeira vez:** **Entrar com QR de outro aparelho** e **Usar código de recuperação**.
- **Pareamento:**
  - no aparelho que autoriza, campo para **digitar** o código de 6 dígitos mostrado no aparelho novo, com os botões **Confirmar** e **Não fui eu**;
  - o código aparece também no aparelho novo.
- **Gerador de QR:** `qrcode-generator` (cerca de 20 KB, MIT, sem dependências), carregado por import dinâmico. O desenho é feito em `<canvas>` ou SVG com elementos Preact, sem `innerHTML`.
- **Histórico:** baixa dupla e assinatura extra. **Na portaria:** etiqueta repetida.

### 6.5 CSP, CORS, service worker, offline

- **Origem da API no build: `VITE_SYNC_ORIGIN`, validada em `scripts/sync-origin.ts`, chamado pelo `vite.config.ts` (B5).** O build falha se a origem não atender a todas estas regras:
  - `URL` válida com protocolo `https:`;
  - no máximo **200 caracteres** (N16);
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
- **CORS da API:** só `CORS_ORIGIN`; expõe `X-Epoch`, `X-Head`, `X-Jseq` e `Retry-After` (o 204 leva `epoch`/`head`/`jseq` só nos cabeçalhos); sem credentials; métodos `GET, POST, PUT, DELETE`; cabeçalhos `Authorization, Content-Type, X-Key-Id`; `Max-Age 600`.
- **Cabeçalhos de toda resposta da API (B4):**
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`;
  - `Referrer-Policy: no-referrer`;
  - `Content-Type: application/json; charset=utf-8`;
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains`, aplicado no Caddy.
- **Service worker:** o SW ignora outras origens, métodos diferentes de GET, caminhos que começam por `/v1/` e pedidos com `Authorization`. Por isso a API também é suportada na mesma origem do PWA. Não há sincronização em segundo plano.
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
    - os limites de 1 h têm **um mapa por finalidade** (criação de condomínio, pareamento, recuperação, recadastro): encher um não afeta a recuperação. A chave agrega IPv4 em /24 e IPv6 em /48 (atrás de CGNAT, todo o bloco /24 divide o mesmo saldo);
    - `POST /v1/condos`: 5/h por IP;
    - claim de pareamento: 10/h por IP;
    - claim e revogação por código de recuperação: 5/h por IP;
  - recadastro (`reenroll`): 5/h por IP;
    - revogação sem código: 2/dia por condomínio; aparelhos adicionados: 5/dia por condomínio. Os dois são contados **no Postgres** (`security_events`, sob `FOR UPDATE`), não em memória (N11, N12).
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
  - Script `restore.sh`, que **troca o `epoch` e reaplica o diário de segurança**. Sem diário, revoga todos os aparelhos e apaga o código de recuperação (4.2, 4.7).
- **Cópia do diário (opcional, R3):** o container `backup` copia `/journal/security.log` de hora em hora para outra máquina (`rsync` por SSH, com chave restrita). Na restauração, essa cópia conta como "diário de backup" (modo sem diário; 4.2).
- **`journal`:** volume nomeado só para o diário (`/journal`, diretório `0700`, arquivo `0600`). É montado só na `api`, com permissão de escrita, e no `backup`, só leitura. Entra no backup do servidor separado dos dumps, com as mesmas permissões e a mesma rotação.
  - Teste de restauração documentado.
- **Atualização das imagens:** um `renovate.json` (ou checklist mensal) troca os digests.

**Exposição recomendada:** domínio próprio (ou DuckDNS) + Caddy com Let's Encrypt, abrindo as portas 443 e 80 no roteador. Assim nenhum terceiro fica no caminho dos dados.

- **Com CGNAT:** a alternativa é o Cloudflare Tunnel (`TRUST_PROXY=cloudflare`). A Cloudflare passa a ver tokens, horários e IPs e precisa constar no aviso LGPD.
- **Tailscale:** descartado como padrão, porque exige o app em cada celular.

---

## 7. API HTTP (v1)

- **Formato:** JSON UTF-8, binários em base64, `rid` em hex.
- **Tamanho:** corpo de até 2 MiB (o Caddy aceita até 4 MiB).
- **Toda resposta autenticada** inclui `epoch`, `head` e **`jseq`** (último `seq` do diário, R3).
- **Erros** no formato `{"error":"<codigo>", ...}` com `Content-Type: application/json`. Os cabeçalhos estão em 6.5.
- **`tokenHash`** é sempre o SHA-256 (32 bytes, em base64) do token gerado no aparelho. O token em si só trafega no `Authorization: Bearer`.

| Método e rota | Auth | Corpo | Resposta |
|---|---|---|---|
| `GET /healthz` | — | — | `200 {"ok":true}` |
| `POST /v1/condos` | código `enroll` | `{enrollCode, keyId, tokenHash}` | `201 {condoId, deviceId, epoch}` |
| `POST /v1/condos/:id/reenroll` | código `reenroll` da CLI | `{code, keyId, tokenHash}` | `201 {deviceId, epoch}`; `409 devices_active` (há aparelho ativo ou pendente); `404` (código inválido, usado ou expirado). Adota o `keyId` apresentado (R4) |
| `GET /v1/devices` | token | — | `200 {devices:[{id, label, pending, createdOn, lastSeenOn, revokedOn?, revokedReason?, self}]}` |
| `PUT /v1/devices/me` | token | `{label(≤512)}` | `204` |
| `DELETE /v1/devices/:id` | token | — | `204`; `409 cannot_revoke_self`; `429 revoke_limit` (aparelho pendente não conta) |
| `DELETE /v1/devices/me` | token | — | `204` (motivo `left`) |
| `POST /v1/pairings` | token | `{pairingId, authHash, blob(≤512)}` | `201 {expiresAt}` |
| `GET /v1/pairings/:id` | token (criador) | — | `200 {status:"waiting"\|"claimed"\|"confirmed"\|"expired", deviceId?, tokenHash?}` |
| `POST /v1/pairings/:id/claim` | `auth` no corpo | `{auth, tokenHash}` | `200 {deviceId}` (pendente); `404 not_found`; `429 add_limit` |
| `POST /v1/pairings/:id/confirm` | token (criador) | `{code, deviceId, tokenHash}` | `204`; `404` (`deviceId`/`tokenHash` diferentes do reivindicado, expirado ou já confirmado); `429 add_limit` |
| `POST /v1/pairings/:id/reject` | token (criador) | — | `204` (revoga o pendente; não conta no limite) |
| `GET /v1/pairings/:id/result` | token pendente | — | `200 {blob, condoId, epoch, keyId}` (de novo por 1 h para o mesmo aparelho); `202` enquanto aguarda; `404`; `405` em `HEAD` |
| `PUT /v1/condo/recovery` | token | `{authHash, blob(≤512), currentAuth?}` | `204` (idempotente); `403 recovery_auth_required`; `403 recovery_not_reset_device` |
| `POST /v1/recovery/open` | `auth` | `{auth}` | `200 {condoId, epoch, keyId, blob}` (não consome); `404`; `429` |
| `POST /v1/recovery/claim` | `auth` | `{auth, tokenHash, newAuthHash, newBlob(≤512)}` | `200 {deviceId, condoId, epoch, keyId}` (idempotente); `404`; `429 add_limit` |
| `POST /v1/recovery/revoke` | `auth` | `{auth, deviceId}` | `204`; `404` |
| `GET /v1/security-events?before=N` | token | — | `200 {events (até 200, do mais novo ao mais antigo):[{id, type, viaRecovery, actorDevice, targetDevice, on}]}` |
| `POST /v1/rotation` | token + `X-Key-Id` (obrigatório se o `rotationId` for novo) | `{rotationId, newKeyId, recoveryAuth, newRecoveryAuthHash, newRecoveryBlob(≤512)}` | `200 {epoch}` (idempotente por `rotationId`); `403 recovery_auth_required`; `409 key_mismatch`; `409 rotation_conflict` |
| `GET /v1/rotation/:rotationId` | token | — | `200 {epoch}` só se for a rotação vigente (`last_rotation_id`); `404` se não foi aplicada **ou** se foi superada por outra |
| `POST /v1/sync/push` | token + `X-Key-Id` | `{changes:[{rid, baseRev, blob, deleted?}]}` (1 a 100) | `200 {results:[{rid,status:"ok",rev} \| {rid,status:"conflict",current:{rev,blob,deleted}\|null} \| {rid,status:"rejected",reason}], epoch, head}` |
| `GET /v1/sync/pull?since=N&limit=L[&full=1]` | token + `X-Key-Id` | — | `200 {changes:[...], next, hasMore, epoch, head}` |

No `POST /v1/rotation`, o `recoveryAuth` pode ser o código `rotation` da CLI quando o condomínio não tem código de recuperação cadastrado.

Um token **pendente** só é aceito em `GET /v1/pairings/:id/result`. Em qualquer outra rota recebe `403 pending`.

**Limites**

- Registro vivo cifrado: de 540 a 262 172 B.
- Tombstone cifrado: exatamente 284 B e `deleted:true`.
- Pull: até 1000 itens ou 4 MiB por página.
- Cota por condomínio: 2 GiB e 300 mil registros (item `rejected` com `quota`).
- Blobs de pareamento e de recuperação: até 512 B.
- Por dia: 5 aparelhos adicionados e 2 revogações sem código.
- `baseRev` acima da rev atual gera `conflict`, nunca `400`.

**Erros**

| Status | Códigos |
|---|---|
| 400 | `bad_request` (corpo inteiro inválido ou `X-Key-Id` ausente) |
| 401 | `unauthorized` |
| 403 | `revoked` (com `reason` e `on`), `pending`, `recovery_auth_required`, `recovery_not_reset_device` |
| 404 | `not_found` |
| 409 | `key_mismatch`, `cannot_revoke_self`, `rotation_conflict`, `devices_active` |
| 410 | `resync_required` |
| 413 | `too_large` |
| 429 | `rate_limited`, `revoke_limit`, `add_limit` (com `Retry-After`) |
| 503 | `unavailable` |

**Como o cliente reage**

- **5xx, erro de rede ou resposta fora do formato:** trata como falha transitória e tenta de novo.
- **401 ou 403 válidos:** segue 3.8 (primeiro suspende, depois confirma; nunca apaga dados).
- **`key_mismatch` com o mesmo epoch:** a chave foi trocada; o aparelho precisa parear de novo, confirmando antes com o síndico.
- **`key_mismatch` com epoch novo:** mostra o aviso de 4.2.
- **`jseq` menor que o guardado:** suspende com "Servidor restaurado com diário antigo. Avise o administrador." (4.2).
- **`403 revoked` com `reason=restore`:** suspende e mostra a tela de recadastro (3.8, item 6).


---

## 8. Backlog (ID-027 a ID-041)

Cada item é entregável e testável sozinho. O usuário só vê a sincronização a partir do ID-036. Os itens 028 a 031 não dependem do servidor.

- [ ] **ID-027 Esqueleto do servidor** (P). Inclui:
  - `server/`, `node:http`, `/healthz`;
  - adaptadores pg e PGlite, runner de migrations;
  - `0001_init.sql` com **o esquema completo de 4.1 (rev. 3)**: `cli_codes`, `condos.epoch`/`last_rotation_id`/`recovery_reset_device`, `devices.pending`/`revoked_reason`, `CHECK` de tamanho em `records`, `pairings.blob ≤ 512`, `security_events.via_recovery` com os tipos novos;
  - compose `db`+`api` e CI.

  *Aceite:*
  - PGlite roda no Windows sem Docker;
  - `/healthz` responde 200;
  - migrations idempotentes;
  - os `CHECK` recusam tombstone ≠ 284 B e registro vivo < 540 B;
  - o app não muda.

- [ ] **ID-028 Regras puras de sincronização no domínio** (M). Inclui:
  - `merge.ts`, `sync-rules.ts` (`applyTombstone` com a mesma regra do `reconcile`, `effectiveRetention`, `rejectsFuture`);
  - `sync-envelope.ts` (UUID para pkg/sig/audit, **`BLOCO|APTO` para contact**);
  - `recovery-code.ts`, `pairing-qr.ts`, `pairing-confirm.ts` (u32 BE mod 10^6), `duplicates.ts`, `extraSignatureIds`.

  *Aceite:*
  - merge comutativo, associativo, idempotente e monotônico;
  - **servidor reenviando versão antiga de pkg, contato ou ajustes → aparelho não regride**;
  - assinatura imutável;
  - tombstone de pkg só apaga se `isExpired` com a retenção efetiva (piso de 30 dias, carência de 7);
  - tombstone de audit só com mais de 365 dias;
  - data mais de 24 h no futuro é recusada;
  - `reconcile` só apaga o que já expirou;
  - id de contato inválido (bloco/apto não normalizado) é recusado;
  - vetor fixo do código de confirmação.

- [ ] **ID-029 Primitivas de cripto** (M). Inclui:
  - `keys.ts` (inclui `Kc` e o HMAC do código de confirmação);
  - `envelope.ts` (faixas vivas a partir de 512 B, tombstone com **256 B de texto claro / 284 B cifrado**);
  - `unwrapKey` para HKDF, `backup-key.ts`.

  *Aceite:*
  - vetores fixos;
  - troca de AAD falha;
  - **nenhuma faixa viva tem o tamanho do tombstone**;
  - chaves não extraíveis;
  - PIN errado falha no `unwrapKey`.

- [ ] **ID-030 Cofre v2 + IndexedDB v3 + migração** (G). Inclui:
  - cabeçalho v2, `DB_VERSION=3`, migração;
  - `changePin(currentPin,newPin)`, `assertVaultCurrent` por bytes;
  - **Reparar** com PIN, que antes oferece a cópia bruta cifrada dos registros ilegíveis e avisa que eles não entram no backup;
  - máquina de "M local novo" reutilizável (para o N14).

  *Aceite:*
  - um v1 completo migra;
  - falha simulada deixa o v1 intacto;
  - aba antiga não grava nem conta tentativa errada;
  - telefones ilegíveis geram aviso;
  - registro corrompido não faz a migração rodar a cada desbloqueio;
  - Reparar sem PIN é recusado;
  - a cópia bruta contém exatamente os ilegíveis;
  - troca de PIN não muda IVs;
  - outra aba detecta a troca;
  - os e2e passam.

- [ ] **ID-031 Backup v3 com chave de backup** (M). Inclui:
  - BK aleatória embrulhada pelo PIN, sem M;
  - restauração gera M novo;
  - aviso "N mudanças ainda não enviadas serão perdidas".

  *Aceite:*
  - round-trip;
  - o arquivo não contém M;
  - fixtures v1 e v2;
  - adulteração não apaga nada;
  - a restauração limpa `sync` e `sync-config`;
  - o aviso mostra o número de `dirty` e não aparece com zero.

- [ ] **ID-032 Servidor: cadastro, autenticação, aparelhos, limites, diário** (M). Inclui:
  - CLI `enroll`; `POST /v1/condos` (grava `recovery_reset_device` = criador);
  - autenticação por hash; token pendente só em `/result`;
  - rotas de `devices` com `revoked_reason`;
  - **revogar pendente grava `pairing-rejected`** (não conta);
  - limite de 2 revogações/dia e de 5 adições/dia com as **consultas exatas de 4.1**, sob `FOR UPDATE`;
  - rate limit por IP (/64, `TRUST_PROXY`) sem limite global; CORS, cabeçalhos, logs sem IP;
  - **diário** (4.2): `intent` + `fsync` antes do COMMIT, `commit` + `fsync` depois, `seq` + `h` encadeado, `token-revoked` em **todos** os motivos, `jseq` em toda resposta autenticada.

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
- [ ] **ID-033 Servidor: push, pull e epoch** (M). Inclui:
  - rev com `FOR UPDATE`;
  - **status por item** (`ok`/`conflict`/`rejected` com motivo);
  - `baseRev` maior que a atual → `conflict`;
  - tombstone só com 284 B;
  - GC, 410, cotas como `rejected`, `X-Key-Id`, `epoch`/`head`.

  *Aceite:*
  - push, pull, conflito, paginação e 410;
  - item inválido não derruba o lote;
  - pushes concorrentes sem buraco (Docker).

- [ ] **ID-034 Servidor: pareamento, recuperação, rotação e recadastro** (M). Inclui:
  - **pareamento:** criação; claim + aparelho na mesma transação, com limite de adição (`added_today + pending_now`); status com `tokenHash`; **confirm com `{code, deviceId, tokenHash}`** e `UPDATE … WHERE claimed_device = $deviceId`, que **confere de novo o limite de adição**; reject; result; job dos pendentes expirados;
  - **recuperação:** regra única do `recovery_reset_device`; claim **fora do limite diário** (só rate limit por IP); revogação por código;
  - **diário:** `recovery-set` e `recovery-retired` em troca, uso, rotação e `reset-recovery`;
  - **rotação em duas fases:** idempotente por `rotationId`; **`X-Key-Id` igual a `condos.key_id` para `rotationId` novo**; exige o código atual e o troca na mesma transação; **apaga os pairings ativos**; revogações `key-rotated` como `device-revoked` com `via_recovery=true`; `key-id` no diário;
  - **CLI e recadastro:** `reset-recovery`, `authorize-rotation`, `reenroll`; recadastro **só com zero aparelhos ativos**, adotando o `keyId` apresentado, gravando `recovery_reset_device` e consumindo o código atomicamente.

  *Aceite:*
  - **pareamento:**
    - dois claims simultâneos: só um vence (Docker);
    - **confirm com `deviceId` ou `tokenHash` diferente do reivindicado → 404/409, sem ativar**;
    - **confirm quando o limite já foi atingido entre o claim e o confirm → 429**;
    - `result` só depois do confirm, só para o aparelho reivindicado (migração 0003, `delivered_at`);
    - pendente expirado é revogado;
  - **recuperação:**
    - PUT sem `currentAuth` recusado fora da regra;
    - código usado deixa de valer;
    - **claim por código não conta no limite de adição**;
    - revogação por código ignora o limite;
  - **rotação:**
    - sem o código atual → 403;
    - **`rotationId` novo com `X-Key-Id` antigo → 409 `key_mismatch`**;
    - mesmo `rotationId` → 200 com o mesmo epoch;
    - **`GET /v1/rotation/:id` de rotação anterior à última → 404**;
    - **pairings ativos somem**;
    - revogações da rotação não contam no limite;
  - **recadastro:**
    - **`reenroll` com aparelho ativo → 409 `devices_active`**;
    - **`keyId` diferente → records apagados e epoch novo**;
    - código consumido não serve de novo;
  - **todo fluxo gera `security_events` e as linhas de diário corretas** (`recovery-set`, `recovery-retired`, `key-id`, `token-revoked`).
- [ ] **ID-035 App: origem da API, CSP e transporte** (M). Inclui:
  - `VITE_SYNC_ORIGIN` validada (**até 200 caracteres**);
  - `connect-src` e `_headers` gerados;
  - transporte com `redirect:'error'` e `AbortController`;
  - **classificação de 401/403 (só JSON válido com `error` conhecido)**.

  *Aceite:*
  - sem a variável, CSP e headers idênticos aos atuais;
  - origens inválidas ou com mais de 200 caracteres quebram o build;
  - resposta malformada é rejeitada antes de decifrar;
  - bloquear aborta as requisições;
  - **401/403 com HTML ou `error` desconhecido é tratado como falha transitória**.

- [ ] **ID-036 App: motor de sincronização + ativação** (G). Inclui:
  - `dirty`, push com `rejected`, pull com merge sempre;
  - resync com reconciliação C2/N10; tombstone pela regra do `reconcile`;
  - data futura, carência, suspeitos, trava entre abas, `data-changed`;
  - **Ativar** (PIN 8+);
  - tombstones do expurgo de pkg e de audit;
  - suspensão e confirmação de 401/403;
  - Sair e revogação confirmada → limpa `sync` e gera M local novo, **exceto `reason=restore`, que só suspende e oferece o recadastro** (código da CLI, `reenroll`);
  - **`jseq`** guardado na `sync-config`;
  - aviso de `key_mismatch` com epoch novo.

  *Aceite:*
  - **convergência e não regressão:**
    - convergência com servidor falso;
    - blob antigo não faz regredir;
    - epoch novo → resync;
  - **respostas do servidor nunca apagam dados:**
    - 401/403/410/ausência não apagam dados no prazo;
    - primeiro 401 válido só suspende; a confirmação limpa a configuração e mantém os dados;
    - depois de Sair, o `keyId` local muda;
  - **regras de tombstone e push:**
    - tombstone de pkg não expirado é ignorado;
    - tombstone de audit com menos de 365 dias é ignorado;
    - `rejected` não entra em laço;
  - **restauração do servidor:**
    - **`403 reason=restore` → suspende sem gerar M novo e sem limpar a `sync-config`; o recadastro com código válido volta a sincronizar e reenvia tudo**;
    - **`jseq` menor que o guardado → suspende, mostra "Servidor restaurado com diário antigo" e não envia nem aplica nada**;
    - `key_mismatch` com epoch novo mostra o aviso e não oferece parear;
  - **ambiente:**
    - e2e com dois contextos;
    - offline;
    - sem configuração, nenhuma requisição.
- [ ] **ID-037 App: pareamento em duas etapas** (G). Inclui:
  - QR, claim, código de 6 dígitos (HMAC de `Kc`); o porteiro digita em A o código mostrado em B;
  - **texto contra engenharia social em A** ("Digite só o código que aparece no aparelho novo que está na sua mão. Ninguém da administração pede este código por telefone ou mensagem.");
  - Confirmar envia `{code, deviceId, tokenHash}`; Não fui eu;
  - mensagem de QR já usado em B;
  - conferência de `condoId`/`apiOrigin`, PIN 8+, rótulo com AAD, aparelho vazio.

  *Aceite:*
  - e2e com dois contextos;
  - código errado não confirma;
  - `tokenHash` trocado pelo servidor → código diferente, sem confirmar;
  - **a UI nunca chama `/confirm` sem a conferência local do código, nem depois de timeout ou nova tentativa** (teste com transporte falso que falha e repete: o `confirm` só sai com o código conferido para o mesmo `deviceId`/`tokenHash`);
  - QR usado, expirado ou de outro host é tratado;
  - gerador fora do bundle inicial.
- [ ] **ID-038 App: juntar dados ao parear** (M). Recifra para o M do condomínio, envia e sinaliza duplicatas. Também usado para reparear depois de restaurar backup, sair ou rotacionar.

  *Aceite:*
  - união de dois aparelhos;
  - duplicatas sinalizadas;
  - LWW nos contatos.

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
- **Diário restaurado de backup ou com cadeia quebrada:** sempre leva ao modo sem diário e a recadastro, que dá trabalho, mas é seguro. Os clientes detectam um diário antigo pelo `jseq`.
- **Diário de segurança perdido junto com o banco:** a restauração sem diário revoga todos os aparelhos e exige recadastro pela CLI (4.2). O volume do diário precisa entrar no backup do servidor, separado dos dumps.
- **Limites diários** (2 revogações e 5 aparelhos novos) podem atrapalhar uma troca grande de aparelhos. Nesses casos, use o código de recuperação para revogar; para adicionar, espere o dia seguinte ou distribua as trocas ao longo dos dias.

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

## 10. Rastreabilidade das revisões de segurança

### 10.1 Primeira passada (rev. 2)

| Achado | Onde |
|---|---|
| C1 merge sempre, monotônico | 1, 4.6, 5, ID-028, ID-036 |
| C2 nenhuma resposta apaga; reconciliação só apaga o expirado | 1, 3.8, 4.7, 7, ID-036 |
| C3 epoch; head < cursor; baseRev > atual = conflict | 4.1, 4.5, 4.7, 7, ID-027, ID-033, ID-036 |
| A1 backup sem M; PIN 8+; rotação na v1; 2.4; README | 2.4, 2.6, 3.4, 3.9, 6.3, ID-031, ID-040, ID-041 |
| A2 recuperação protegida; revogação por código; limite; eventos | 3.6, 3.8, 4.9, ID-032, ID-034, ID-039 |
| A3 limpeza do store `sync` | 4.4, ID-031, ID-036 |
| A4 pareamento em duas etapas, claim atômico, condoId e origem no blob | 3.5, ID-034, ID-037 |
| A5 piso do tombstone, piso e carência da retenção, data futura | 4.8, 5.3, ID-028, ID-036 |
| M1–M9 | 3.1, 3.2, 3.3, 3.4/3.5, 4.3, 3.6/4.9, 6.6, 3.5, 4.8 |
| B1–B10 | 2.2, 2.7, 6.5, 4.3, 4.10, 2.6, 6.3, 3.8, 6.7, 3.1 |

### 10.2 Segunda passada (rev. 3)

| Achado | Resolução | Onde |
|---|---|---|
| N1 tombstone confundível com faixa viva; 400 derrubava o lote | Tombstone com 256 B de texto claro (284 B cifrado), fora das faixas; vivo ≥ 540 B; `CHECK` no banco; push com `rejected` por item | 4.1, 4.3, 4.5, 7, ID-027, ID-029, ID-033 |
| N2 rotação só com token | Exige o código atual e troca o código na mesma transação; sem código, só com a CLI; 403 com `reason`/`on` e "Confirme com o síndico" | 3.8, 3.9, 7, ID-034, ID-039 |
| N3 tombstone com piso fixo de 30 dias | `applyTombstone` = regra do `reconcile` (`isExpired` com a retenção efetiva) | 4.8, 5.3, ID-028 |
| N4 id de contato como UUID | Id = `BLOCO\|APTO` validado pelo parser de bloco/apto | 4.3, 4.10, ID-028 |
| N5 restauração ressuscitava tokens, códigos e chave | Diário só de acréscimo fora do banco; `restore.sh` reaplica; sem diário, revoga tudo e recadastra; aviso no cliente | 4.2, 7, ID-032, ID-041 |
| N6 regra do `recovery_reset_device` | Criador ao criar; regra única; revogado → só a CLI | 3.4, 3.6, ID-034 |
| N7 código de confirmação fraco ou mal explicado | `Kc` + HMAC sobre pairingId, tokenHash e deviceId; u32 BE mod 10^6; o porteiro digita; mensagem no 404; texto corrigido | 3.5, 7, ID-028, ID-037 |
| N8 401/403 forjados por proxy | Só JSON válido com `error` conhecido; primeiro suspende, segundo confirma | 3.8, ID-035, ID-036 |
| N9 rotação não atômica entre cliente e servidor | Duas fases, `rotationId` idempotente, M′ pendente até o 200, cancelar só após 404 | 3.9, 7, ID-034, ID-040 |
| N10 audit sem expurgo | Tombstone de audit só com mais de 365 dias (regra no cliente; o servidor não consegue ver a idade); reconcile igual | 4.7, 4.8, ID-028, ID-036 |
| N11 limite de revogação em memória | Contado em `security_events` sob `FOR UPDATE`, com `via_recovery`; pendentes e "Não fui eu" não contam; caminho do código | 3.8, 4.1, ID-032, ID-039 |
| N12 sem limite de aparelhos adicionados | 5 por dia por condomínio | 3.5, 3.6, 4.1, ID-032 |
| N13 Reparar sem PIN e sem cópia | PIN; cópia bruta cifrada; aviso de que não entra no backup | 3.3, ID-030 |
| N14 aparelho que saiu mantinha M | M local novo e recifragem | 3.8, ID-036 |
| N15 pendentes órfãos; token pendente com acesso amplo | Job diário; claim e aparelho na mesma transação; `403 pending` | 3.5, 7, ID-034 |
| N16 limites de tamanho | Blob de pareamento ≤ 512 B; origem ≤ 200 caracteres | 3.5, 4.1, 6.5, ID-035 |
| N17 inconsistências | Tipos de `security_events` (`device-left` etc.) + `via_recovery`; tombstone de 284 B em todo o documento; `tokenHash` definido em 7; campos da rotação; aceites do ID-034; aviso de mudanças não enviadas ao restaurar | 4.1, 4.3, 4.8, 7, ID-031, ID-034 |

### 10.3 Terceira passada (rev. 4)

| Achado | Resolução | Onde |
|---|---|---|
| R1 diário incompleto para recuperação, rotação e códigos da CLI | `recovery-set {hash, blob}` e `recovery-retired {hash}` em troca, uso, rotação e `reset-recovery`; reaplicação grava `key_id` e `last_rotation_id`; `UPDATE cli_codes SET used=true` | 3.6, 3.9, 4.2, ID-034, ID-041 |
| R2 diário sem fronteira de transação | `intent` (com fsync) antes do COMMIT e `commit` (com fsync) depois; revogação reaplicada com `intent`; `key-id` e código só com `commit`; sem `commit`, aquele condomínio vai para o modo sem diário | 4.2, ID-032, ID-041 |
| R3 diário antigo não detectável | `seq` + `h` encadeado; `jseq` em toda resposta autenticada; o cliente guarda o maior e suspende se receber um menor; o `restore.sh` confere a cadeia; diário vindo de backup → modo sem diário; cópia horária opcional | 4.2, 4.4, 6.7, 7, ID-032, ID-036, ID-041 |
| R4 recadastro inseguro e N14 indevido após restauração | `reason=restore` só suspende e mostra a tela de recadastro; `reenroll` só com zero aparelhos ativos, adota o `keyId` apresentado, grava `recovery_reset_device` e consome o código atomicamente; a autorização vem do código da CLI | 3.8, 4.2, 7, ID-034, ID-036, ID-039 |
| R5 R′ podia se perder | R′ exibido na fase 1 com "Anotei" e reexibido enquanto houver `pending-rotation` | 3.9, ID-040 |
| R6 contagens dos limites ambíguas | Revogar pendente = `pairing-rejected`; revogações da rotação e por código = `device-revoked` com `via_recovery=true`; limite de adição conferido no claim e no confirm; claim por recuperação fora do limite; consultas exatas | 3.5, 3.6, 3.8, 3.9, 4.1, ID-032, ID-034 |
| R7 rotação a partir de estado velho | `X-Key-Id == condos.key_id` para `rotationId` novo; a rotação apaga os pairings ativos; 404 também para rotação anterior à última | 3.9, 7, ID-034, ID-040 |
| R8 confirmação sujeita a engenharia social e confirmação cega | Texto de alerta em A; confirm com `{code, deviceId, tokenHash}` e `UPDATE … WHERE claimed_device=$deviceId`; a UI nunca confirma sem conferir o código localmente | 3.5, 7, ID-034, ID-037 |
| R9 nem toda revogação ia para o diário | `token-revoked` para todos os motivos | 4.2, ID-032 |


### 10.4 O que mudou no esquema 4.1 (rev. 2 → rev. 3), para o ID-027

**Rev. 4: nenhuma coluna nova no `0001`.** R1–R9 usam só colunas que já existem (`last_rotation_id`, `recovery_reset_device`, `via_recovery`, `revoked_reason`, `cli_codes.used`, `pending`). O `jseq` e o encadeamento ficam no arquivo do diário, não no banco. Os únicos acréscimos são de comportamento: as consultas de limite (4.1) e o `409 devices_active`. A lista abaixo continua sendo a diferença da rev. 2 para a rev. 3.


1. **`enroll_codes` → `cli_codes`**:
   - nova coluna `purpose text NOT NULL CHECK (purpose IN ('enroll','reenroll','rotation'))`;
   - nova coluna `condo_id uuid` (nulo só em `enroll`);
   - novo `CHECK ((purpose = 'enroll') = (condo_id IS NULL))`.
2. **`condos`**:
   - nova coluna `last_rotation_id uuid`;
   - `recovery_blob` ganha `CHECK (length(recovery_blob) <= 512)`;
   - `recovery_reset_device` continua com o mesmo tipo, mas passa a ser **preenchido com o criador** no `POST /v1/condos`.
3. **`devices`**:
   - nova coluna `revoked_reason text CHECK (IN ('revoked','key-rotated','left','pairing-rejected','pairing-expired','restore'))`;
   - novo `CHECK ((revoked_on IS NULL) = (revoked_reason IS NULL))`.
4. **`records`**:
   - novo `CHECK ((deleted AND length(blob) = 284) OR (NOT deleted AND length(blob) BETWEEN 540 AND 262172))`.
5. **`pairings`**:
   - `blob` passa de `<= 256` para `<= 512`;
   - `auth_hash` ganha `CHECK (length = 32)`;
   - `claimed_device` passa a ser `REFERENCES devices`.
6. **`security_events`**:
   - nova coluna `via_recovery boolean NOT NULL DEFAULT false`;
   - o `CHECK` de `type` ganha `device-left`, `pairing-expired`, `recovery-reset`, `condo-reenrolled` e `restore-applied`;
   - novo índice `security_events_by_day (condo_id, occurred_on, type)`.
7. **Fora do banco:** volume do diário (`/journal/security.log`), que fica no ID-032 e no ID-041, não no 0001.


### 10.5 Como o ID-036 foi implementado (diferenças de detalhe em relação ao texto acima)

- **Onde fica o quê:** regras puras em `src/domain/sync-*.ts` (`sync-apply`, `sync-status`, `sync-config`, `sync-normalize`); orquestração em `src/db/sync-*.ts` (`sync-engine`, `sync-local`, `sync-push`, `sync-setup`, `sync-schedule`, `sync-controller`); tela em `src/ui/components/SyncCard.tsx` (Ajustes > Sincronização, só em build com `VITE_SYNC_ORIGIN`).
- **Store `sync`:** cada entrada (chave = rid em hex) guarda `rev`, `dirty`, `gen` (contador de edições locais; o ack só limpa `dirty` se `gen` não mudou), `rejected`, `sent` (impressão do último conteúdo enviado, evita reenviar o mesmo conteúdo para a mesma rev) e `tomb` (memória de id expurgado, esquecida em 90 dias). `info` (tipo, id, `seenAt`, `closedSeenAt`, `purgedAt`, exclusão lógica de telefone) fica **cifrado com a chave de dados**, com AAD `syncinfo:<rid>`, para o banco não guardar ids em claro.
- **Auditoria** fica em `meta['audit:<id>']` (cifrada, AAD `audit:<id>`); versão anterior de telefone/ajustes em `meta['prev:...']` e assinatura perdedora em `meta['quarantine:sig:...']`. Tudo isso some em "Sair".
- **Ajustes do condomínio:** `Settings.condoUpdatedAt` e `condoDeviceId` (ausente = este aparelho) dão a identidade da versão (LWW por data, depois `deviceId`). Reduzir a retenção ou aumentar a trava por outro aparelho adota a versão mas só vale depois de 7 dias (`retentionReductionSeen`/`autoLockIncreaseSeen` na config).
- **Sair e remoção:** "Sair" exige conexão (o `DELETE /v1/devices/me` precisa dar certo, ou 401/403) e o PIN; depois apaga a sincronização local e troca o M. Quando a remoção é confirmada sem o PIN à mão (segunda resposta 401/403 igual, 60 s depois), a config sai, o aviso fica em `meta['sync-removed']` e `meta['master-renewal']` faz o M local ser trocado no próximo desbloqueio por PIN.
- **Servidor atrás do cursor:** `parsePullResponse` aceita a página vazia com `next = head < since` (servidor restaurado de backup com o aparelho ainda válido); o motor trata como resync completo.
- **Transporte:** `ApiRequest.accept` permite 201 só em `POST /v1/condos` e no recadastro; o padrão continua 200/204.
- **Testes:** `tests/sync-engine.test.ts` (servidor falso em `tests/helpers/fake-sync-server.ts`, dois aparelhos com o mesmo M), `tests/sync-status.test.ts`; e2e em `e2e/sync.spec.ts` (projeto Playwright `sync`, segundo build com `VITE_SYNC_ORIGIN=https://sync.e2e.test` em `dist-sync/`, API interceptada por `context.route`). O segundo aparelho do e2e é um par em Node que usa as mesmas chaves do condomínio, porque o pareamento é do ID-037.
- **Ativação interrompida:** antes do `POST /v1/condos` o app guarda `meta['pending-activation']` (cifrado; token, código, `keyId`). Se a resposta se perder, a próxima tentativa com o mesmo código repete o mesmo pedido, sem trocar o M de novo. O servidor responde de forma idempotente (mesmo `tokenHash`, mesmo `keyId`, código já consumido pelo criador): devolve o mesmo `{condoId, deviceId, epoch}`. Recusa de verdade (4xx) descarta a tentativa guardada.
- **PIN:** com sincronização ativa o PIN precisa ter 8 dígitos ou mais (ativação, troca de PIN e Ajustes), pois quem tem o blob do servidor pode tentar o PIN offline.
- **Contadores:** `suspicious` (item remoto recusado pelas regras) e `refused` (o servidor recusou o envio: cota ou tamanho) são separados, cada um com seu texto. Item ilegível pode ser recontado depois de um resync.
- **Assinatura:** PNG local legível sempre vence; o remoto diferente vai para `quarantine:sig:*`. Sem cópia local, o `seenAt` é a data da encomenda local que a cita (se houver); senão, agora. `quarantine:*` e `prev:*` sobrevivem a "Sair" e à troca do M.
- **Ressurreição:** sem cópia local, uma encomenda já vencida pelas próprias datas não é adotada (conta como suspeita); a memória de expurgo dura retenção + 90 dias.
- **"Sair só neste aparelho":** para servidor fora do ar; exige PIN e confirmação, limpa a sincronização local e troca o M. O administrador precisa revogar o aparelho pela CLI.
- **Limitações conhecidas:** (1) a ausência de um registro no servidor só é detectada numa edição ou numa troca de epoch; (2) ainda não há produtor de auditoria: a regra existe, mas `addAudit` não é chamado por nenhum fluxo; (3) a confirmação da seção 3.8 (segunda resposta 401/403 igual, 60 s depois) não protege contra um servidor malicioso, que pode repeti-la.

### 10.6 Como o ID-037 foi implementado (diferenças de detalhe em relação ao texto acima)

- **Onde fica o quê:** QR em `src/domain/qr.ts` (gerador próprio, modo byte, nível M, versões 1 a 10, até 213 bytes; sem dependência; só entra por `import()` dinâmico em `ui/components/QrCode.tsx`, então vira o chunk `qr-*.js`, fora do bundle inicial); formatos em `domain/pairing-wire.ts` e `domain/pairing-qr.ts`; blob em `crypto/pairing.ts`; lado A em `db/sync-pair-host.ts`; lado B em `db/sync-join.ts`; mapeamento único de erros de transporte em `db/sync-errors.ts`; telas `ui/components/AddDevice.tsx` (Ajustes > Sincronização > Adicionar aparelho) e `ui/screens/Join.tsx` ("Entrar num condomínio" na tela inicial, só em build com `VITE_SYNC_ORIGIN`).
- **Conteúdo do blob:** formato binário fixo, sem JSON: versão (1 byte), M (32), `condoId` (16), tamanho de `apiOrigin` (1) e `apiOrigin` em UTF-8. Nenhuma string contém M. O JavaScript não garante apagar memória: `fill(0)` nos buffers (M logo depois de entrar no payload, o payload logo depois de cifrado) só reduz a janela.
- **A:** o PIN é conferido por `Session.masterForPairing`, que desembrulha M com uma só derivação PBKDF2 e mantém o bloqueio progressivo (`attemptWith` em `db/pin.ts`). O QR mostra o segredo S, então: o texto do QR só é renderizado depois de um toque ("Sem câmera? Mostrar o texto do QR") e QR e texto vêm com o aviso "Não envie nem fotografe este QR. Quem tiver o QR pode entrar no condomínio.". **S vazado vale enquanto o blob existir no servidor**: por isso o servidor apaga o blob (`blob = NULL`) quando o pareamento vence, e 10 min (não mais 1 h) depois da primeira entrega; "Não fui eu" apaga a linha.
- **A, confirmação:** A consulta o status de novo dentro do `confirm`, calcula o código para o `deviceId`/`tokenHash` informados e só então envia `confirm` com esses mesmos valores. Falha de rede deixa a confirmação conferida na memória (`canRetry`) e "Tentar de novo" reenvia exatamente os mesmos valores; nova digitação, código errado ou status com outro aparelho descartam o que estava guardado. Um 404 no reenvio consulta o status: se for `confirmed`, conta como sucesso. **3 códigos errados** cancelam o pareamento sozinhos (reject) e A explica o motivo. Se o status já é `confirmed`, A diz "Este aparelho já tinha sido confirmado" em vez de tratar como conferência nova.
- **A, não ficar preso:** consulta de status com 404 (pareamento removido) vale `expired`; "Não fui eu" com 404 conta como feito; antes de rejeitar, A consulta o status e, se estiver `confirmed`, diz "O aparelho já foi adicionado. Para tirá-lo, use Remover aparelho." (a lista de aparelhos é do ID-039). O painel também encerra sozinho quando passa de `expiresAt`.
- **Bloqueio de A:** `startPairing` registra em `Session.onDispose` um `abandon()` que dispara o reject sem esperar resposta, **antes** do `abortAll`. O pedido usa `ApiRequest.detached` (não entra no `abortAll`, com `keepalive`). Sair da tela de Ajustes faz o mesmo.
- **B em três tempos:** (1) `startJoin`: confere cofre vazio e QR (host igual ao do build), faz o claim e mostra o código de 6 dígitos; (2) `receive`: espera `/result` (202 = aguardando; respeita `Retry-After`; sono abortável), abre o blob (AAD `pair:v1:<pairingId>`), confere `condoId`, `apiOrigin` e `HKDF(M) = keyId`, zera M e mostra o **identificador curto do condomínio** (4 primeiros bytes do `condoId`, `AB12-CD34`), que A mostra em Ajustes, no card de sincronização e no painel de adicionar; (3) `create(pin)`: só agora o PIN de 8 ou mais dígitos; reabre o blob, cria o cofre v2 e grava, na mesma transação, o cabeçalho e a `sync-config` (cifrada). Cancelar (`AbortSignal`) é conferido depois de cada pedido, antes de abrir o blob e dentro da trava, imediatamente antes do `put`. O rótulo é enviado em segundo plano. O primeiro sync é o do agendador.
- **Aparelho órfão:** depois de confirmado, B é um aparelho ativo no servidor. Se o resultado não conferir (blob inválido, `condoId`/`apiOrigin`/`keyId` diferentes) ou B desistir no passo do PIN, B chama `DELETE /v1/devices/me` com o próprio token (o servidor permite: o aparelho já é ativo). Se B some sem fazer isso, a limpeza do servidor revoga (`pairing-expired`) o aparelho entregue que nunca fez push nem pull (`devices.synced`, migration 0005) passada a carência.
- **Nada persiste antes do fim:** S, `Kp`, `Kc`, token, PIN e código ficam só na memória. Recarregar abandona o pareamento; o servidor expira e revoga o aparelho pendente.
- **Servidor:** migration 0005 (`pairings.blob` aceita NULL; `devices.synced`); `blob = NULL` no claim recusado, na consulta de `/result` e na limpeza para o que venceu ou passou da carência; carência pós-entrega de 10 min (a de 1 h continua para o resultado que B nunca retirou).
- **Testes:** `tests/qr.test.ts`, `tests/sync-pairing.test.ts` (fluxo, código errado e 3 erros, servidor trocando `tokenHash`/`deviceId`, falha e reenvio, QR usado/vencido/outro host, Não fui eu, resultado adulterado e aparelho órfão, A preso, bloqueio, corrida de cancelamento), `tests/pairing-wire.test.ts`, e2e `e2e/pareamento.spec.ts` (dois contextos de navegador no mesmo servidor falso), e no servidor `tests/pairing.test.ts` (PGlite).
- **Limitações conhecidas:** (1) "Entrar num condomínio" na tela inicial só serve a aparelho sem cofre; com cofre, a entrada é a de Ajustes (ID-038, 10.7); (2) a câmera só foi exercitada com texto colado nos testes automáticos (a leitura do QR gerado é provada por `tests/qr.test.ts`); (3) se B receber o resultado e a página recarregar antes do PIN, precisa de um QR novo (e o aparelho órfão é revogado pela limpeza); (4) lista de aparelhos, remoção e código de recuperação continuam no ID-039.

### 10.7 Como o ID-038 foi implementado (juntar dados ao parear e reparear)

A entrada com dados é feita **em duas fases**. A razão é de segurança: comparar o identificador do condomínio não protege quando o próprio atacante mostra o QR. Por isso o aparelho primeiro só ESPIA o condomínio (uma prévia em memória, que não entra no cofre), mostra o que o identifica e o que sairia dele, e só aplica e envia com um toque explícito.

- **Entrada.** Ajustes > Sincronização (só com a sincronização desligada) tem "Entrar num condomínio". O pareamento é o do 3.5, sem mudança no servidor nem no protocolo: `startJoin(db, deps, { qrText, withData: true })` exige cofre (sem `withData`, exige cofre vazio, como antes) e o resultado traz `joinWithData(session, { pin, saveBackup, signal })`. A tela é a de `Join.tsx` (parâmetro `existing`). **Nesse modo não há campo para colar o texto do QR: só câmera.** O PIN pedido é o atual (não se cria PIN novo).
- **Textos de segurança** (valem também para o B vazio do ID-037): na leitura do QR, "Só leia o QR de um aparelho da portaria deste prédio, na sua frente. Nunca de foto, mensagem ou pedido por telefone."; no código de 6 dígitos de B, "Digite você mesmo no outro aparelho. Não diga este código por telefone ou mensagem."; no identificador, "Confira com o de outro aparelho que você já usa nesta portaria."
- **Fase 1, só leitura (`Session.joinCondoWithData`).** Ordem, parando no primeiro problema sem gravar nada: (1) PIN de 8 ou mais dígitos, cofre v2, nenhum registro corrompido ou migração bloqueada, e **nenhuma sincronização ativa**, nem de outro condomínio nem do mesmo ("saia da sincronização antes de entrar de novo"; só uma configuração suspensa pode ser substituída); (2) **dentro da mesma seção exclusiva** (trava entre abas): backup v3 (`exportBackup`, que recusa o que não restauraria) entregue a `saveBackup`, que na tela só dispara o download (não pode usar a sessão); o `lastBackupAt` é gravado na própria recifragem (`mapSettings`), portanto só depois de o backup ser entregue; (3) recifragem de TUDO para o M do condomínio (`rekeyAll`, a mesma da migração e do "M local novo"). A mesma transação do cabeçalho novo grava a `sync-config` (cifrada com a chave nova) **com `joinReview`**, limpa a configuração e as entradas antigas e as marcas de saída (`clearSyncData`, `clearSyncMarkers`), e, ao trocar de condomínio, apaga `quarantine:*` e `prev:*` do antigo (`clearSyncAux`; o backup já as levou). Os ajustes do condomínio voltam à versão sentinela (ver abaixo).
- **Cancelar e prazo.** O botão Cancelar fica desabilitado enquanto a operação roda e o timer do prazo da tela não age nesse intervalo. Em vez disso, `beforeCommit()` roda **de forma síncrona dentro da transação**, junto da conferência do cabeçalho (`accept` do `atomicWrite`), e confere o `AbortSignal` e o prazo (`PIN_WINDOW_MS`). Se vetar, nada é gravado; no prazo vencido o aparelho também sai do servidor. Depois do commit, `discard()` não faz nada (flag `committed`).
- **O motor só espia (nada do condomínio é gravado).** Com `joinReview` na configuração, o ciclo NÃO usa `pullAll`: `reviewPull` baixa todas as páginas (`since=0&full=1`), decifra e valida cada uma **em memória**, acumula encomendas, aptos resumidos (até 12), retenção e se há lista de aptos, e grava só essa prévia, cifrada, dentro da `sync-config` (`joinReview.preview`). Não aplica encomenda, contato nem ajuste ao cofre, não cria entradas no store `sync`, não avança o cursor e não envia. Um condomínio malicioso, portanto, não deixa nada no aparelho se o porteiro desistir. Vale em todos os ciclos, inclusive depois de recarregar o app. **Tetos:** a prévia guarda no máximo 200 mil ids de encomenda e lê até 10 mil páginas; se bater em qualquer um, grava `incomplete: true`, o cartão mostra "Não foi possível conferir tudo" e `approveJoin` recusa (só resta "Não enviar e sair"). A flag `joinKeepUnitList` só é apagada no fim de um ciclo que começou sem `joinReview` (que aplicou o pull de verdade), para um ciclo de revisão em andamento não apagar o que a aprovação acabou de gravar.
- **Revisão (Ajustes > Sincronização, `JoinReviewCard`).** Enquanto a prévia não chega: "Baixando os dados do condomínio… Seus dados ainda não foram enviados." Depois: identificador, quantidade de encomendas do condomínio e resumo dos aptos, aviso quando a retenção do condomínio é maior que a deste aparelho, e "Serão enviadas N encomendas, M assinaturas e K telefones para todos os aparelhos deste condomínio." Esses números (`previewOutgoing`) são recalculados a cada leitura e de novo ao aprovar: se mudaram desde o que o porteiro viu (por exemplo, uma encomenda registrada durante a revisão), a aprovação é recusada com "Seus dados mudaram durante a conferência…" e ele confere de novo. A lista de aparelhos ficou de fora: a API ainda não a expõe (ID-039).
- **Fase 2.** "Enviar meus dados" (`approveJoin`) exige a prévia pronta e roda `activateLocal` (o mesmo da ativação): marca tudo o que há aqui como `dirty` (rev 0), grava a configuração com `resync: true` e cursor 0 e tira `joinReview`, numa transação. O primeiro ciclo faz então o pull completo desde 0, que **aplica com merge** o que é do condomínio (baixa local não é sobrescrita, contato mais novo vence), reconcilia e envia. Se a gravação falhar, nada muda e o botão repete. **"Não enviar e sair"** reaproveita o fluxo de Sair (`leaveSync`: avisa o servidor, apaga só a parte de sincronização e troca o M local); os dados locais ficam e nada do condomínio entra. Se a troca de chave voltar `blocked` (registros corrompidos), o aviso diz que ela ficou pendente e o `RenewalCard` ("Troca de chave pendente", com Reparar) aparece em Ajustes.
- **Falha depois do commit.** A fase 1 não tem trabalho depois do commit além do rótulo do aparelho (segundo plano, sem efeito). Marcar `dirty` é a aprovação, que é atômica e repetível, então não há erro relançado depois do commit.
- **Ajustes do condomínio.** Na recifragem, `condoUpdatedAt` vira **sempre** `2020-01-01T00:00:00.000Z` (`JOIN_SETTINGS_AT`) e `condoDeviceId` sai, ignorando um valor herdado de outro condomínio. **Essa data de 2020 é uma sentinela proposital**: é anterior a qualquer edição real, então a versão do condomínio vence no LWW por `(updatedAt, deviceId)`. A tela avisa antes de entrar que os ajustes do condomínio substituem os deste aparelho. Se o condomínio não tem lista de aptos (`unitList`), a local é mantida: a aprovação grava `joinKeepUnitList` na configuração, o primeiro ciclo respeita e o apaga no fim. Se a retenção do condomínio é maior que a local, a revisão avisa. Contatos seguem o LWW por apartamento (5.2).
- **Critério de duplicata.** Duas encomendas com **ids diferentes**, as duas `aguardando`, com o **mesmo código de etiqueta** (comparação exata do texto já normalizado e limitado a `[A-Za-z0-9-_.]`, o mesmo que `receive()` usa para barrar a repetida local). É `findPendingDuplicates` (5.4). **Não entram:** o mesmo id nos dois aparelhos (é a mesma encomenda; `mergePackage` a funde) e etiqueta igual em que uma já foi baixada, devolvida ou cancelada (a etiqueta pode ser reaproveitada; `receive()` também só barra pendente).
- **Sinalização, nunca fusão.** Nada é apagado nem unido. `DuplicatesCard` aparece no topo de "Na portaria" (`role="status"`). Cada linha tem **"Cancelar esta"**, com confirmação que mostra apto e hora; cancelar usa `session.close(id, 'cancelado', 'etiqueta repetida')` e a encomenda continua no Histórico. **Não há rótulo nem sugestão de qual cancelar** ("a mais nova" vem de `receivedAt`, que é controlável por quem enviou o registro): só a confirmação com apto e hora. **A origem ("lançada aqui" ou "veio de outro aparelho") não é mostrada:** o store `sync` não prova isso com segurança (um item recebido e depois editado aqui também tem `sent`), e `events[0].by` é só o nome digitado, não prova de autoria. O cartão de Sincronização também mostra "N etiquetas aparecem repetidas em Pendentes".
- **Reparear.** É o mesmo fluxo, testado: depois de **restaurar um backup** (a restauração limpa `sync` e `sync-config`), depois de **sair** (`leaveSync` troca o M local, que a entrada troca pelo do condomínio), depois de **remoção ou rotação com `master-renewal` pendente** (a entrada apaga a marca) e com configuração velha do mesmo condomínio (substituída na mesma transação). Encomendas que o aparelho já tinha enviado têm o mesmo id no servidor e são mescladas, não duplicadas.
- **Aparelho órfão.** Se o resultado não conferir, se B cancelar ou se o prazo vencer antes do commit, vale o 10.6 (`DELETE /v1/devices/me`). Depois do commit, o aparelho é membro de verdade e sair é pelo fluxo de Sair.
- **Testes.** `tests/sync-join-data.test.ts` (33: tetos da prévia e flag da lista de aptos, fase 1 sem gravar nada do condomínio e sem push, contato e encomenda remotos durante a revisão, sair e enviar, contagem recalculada na aprovação, `lastBackupAt`, revisão, união, duplicatas e cancelamento, LWW, ajustes e lista de aptos, backup não entregue, falha no commit, cancelar e prazo antes do commit, PIN, registro corrompido, outro condomínio ativo, quarentenas, interrupções antes e depois de "Enviar", recusar e sair, reparear depois de sair, de restaurar backup, com `master-renewal` pendente e com configuração velha); `tests/sync-rules.test.ts` (duplicata sem sugestão com aptos diferentes); e2e `e2e/juntar-dados-pareamento.spec.ts` (dois contextos, os dois com dados, câmera falsa mostrando o QR de A em canvas, backup baixado, revisão, só então o envio, convergência, duplicata com confirmação, e o caminho "Não enviar e sair").
- **Limitações conhecidas.** (1) O backup só prova que o arquivo foi gerado e o download disparado; o navegador não confirma que o porteiro o guardou. (2) A recifragem lê tudo em memória, como as outras. (3) A entrada com dados só aparece com a sincronização desligada. (4) O aviso de duplicata é uma lista: decidir qual vale é do porteiro. (5) A lista local de aptos mantida no primeiro sync continua só neste aparelho até a próxima edição dos ajustes. (6) A camada de revisão depende do porteiro conferir o identificador com outro aparelho conhecido; o app não consegue verificar isso sozinho.

### 10.8 Como o ID-041 foi implementado (diferenças de detalhe em relação ao texto acima)

- **Onde fica o quê:** a reaplicação do diário é TypeScript testado em `server/src/restore.ts` (`analyzeJournal`, `runRestore`), exposto como `node src/cli.ts restore-journal [--check] [--sem-diario]`. `server/deploy/restore.sh` só orquestra (confere a cadeia, para a API, `pg_restore --single-transaction`, migrations, `restore-journal`, sobe e espera o `/healthz`). Guia: `server/README.md`, seção "Operação".
- **Modos:** `restore.sh <dump> --diario-vivo` (reaplica o diário) ou `--sem-diario`. Não há padrão: o operador escolhe, e o guia manda usar o modo sem diário para o diário vindo de backup ou da cópia externa. Cadeia quebrada em `--diario-vivo`: `restore.sh` para antes do `pg_restore`, com o último `seq` válido, e só segue em modo sem diário se o operador digitar `sem-diario`.
- **Data da última linha válida:** as linhas do diário não levam data (só `token-revoked` leva `on`), então o relatório mostra a data de gravação do arquivo e o `on` do último `token-revoked`. Formato do diário inalterado.
- **Cadeia quebrada no modo sem diário:** o arquivo vai inteiro para `security.log.corrompido-seq<N>` (0600) e o original é cortado no último `seq` válido, para o diário voltar a abrir e o `seq` não regredir. Linha incompleta no fim (cópia no meio da gravação) é ignorada na conferência.
- **Modo sem diário num condomínio que estava em modo diário (`intent` sem `commit`):** todos os aparelhos saem com `reason=restore`, inclusive os que o diário já dizia revogados por outro motivo (por exemplo `key-rotated` de uma rotação de resultado incerto): o aparelho só suspende e pede o recadastro. Além do código de recuperação, o `last_rotation_id` vai a `NULL`, para o `GET /v1/rotation/:id` da rotação pendente dar 404.
- **Diário vivo sem arquivo:** `journal-missing` (código 4); um diário apagado não passa por "sem eventos".
- **Dump:** feito pelo serviço `backup` com o papel `portaria_backup` (só `SELECT` no schema `public`, somente leitura, 2 conexões, novo em `roles.sql`). A restauração roda como `portaria_owner` (não superusuário), com `--no-owner`. `journal_state.seq` nunca regride (trigger na 0006).
- **Rede:** a API deixou a rede com saída. Redes `backend` (db, api, backup) e `proxy` (api, caddy; sub-rede fixa 172.29.41.0/24 = `TRUST_PROXY_FROM`) são internas; só o Caddy publica porta. A cópia externa do diário é um serviço à parte (`journal-offsite`, profile `offsite`), sem acesso ao banco.
- **Backup:** `backup.sh` (loop, `dump`, `offsite`, `health`), `umask 077`, `.pgpass` em tmpfs, rotação 7 + 4 igual para dumps e cópias do diário. O diretório de backups é um bind mount do host (`BACKUP_DIR`), do uid 1000, 0700.
- **Testes:** `server/tests/restore.test.ts` (15 casos, PGlite, dump por `dumpDataDir`) e `server/tests/deploy.test.ts` (compose, Caddyfile, digests, permissões e rotação do `backup.sh`). Validado também com Postgres e Caddy reais em Docker (subida, dump, `restore.sh` nos dois modos, reenroll).
- **Revisão do ID-041:** (1) `restore-pending`: marca gravada pelo `restore.sh` ao lado do diário antes do `pg_restore`; `index.ts` não sobe com ela e só um `restore-journal` que termina a remove. (2) `journal_state(seq)` (migration 0006), atualizada na mesma transação do `intent`: `restore-journal` em modo `journal` recusa (código 5) se o `seq` do dump for maior que o do diário. (3) A cadeia é conferida antes e depois do `stop api`; `--check` sai com 4 sem arquivo. (4) `pg_restore` como `portaria_owner`; SHA-256 por dump. (5) Papel `portaria_backup` só com `SELECT` no `public`. (6) Caddy sem root e sem capabilities, `admin off`, remove `CF-Connecting-IP`. (7) `applyFromJournal` apaga os `pairings` do condomínio.
- **Fora do que foi feito:** `renovate.json` (ficou o checklist mensal do README do servidor); Cloudflare Tunnel não vem pronto no compose.
### 10.9 Como o ID-039 foi implementado (código de recuperação, aparelhos, segurança)

- **Onde fica o quê:** regras puras em `domain/recovery-wire.ts` (resposta do claim), `domain/security.ts` (aparelhos, eventos, pareamento com a auditoria, invariantes, textos) e `domain/recovery-code.ts` (a folha impressa); cripto em `crypto/recovery.ts` (blob `AES-GCM(Kr, ...)`, AAD `recovery:v1:<condoId>`, mesmo formato binário do pareamento); banco e rede em `db/sync-recovery.ts` (gerar, trocar, entrar com o código, revogar com o código) e `db/sync-devices.ts` (lista, remoção, eventos, auditoria); telas em `ui/screens/Security.tsx` e `ui/components/` (`RecoveryCard`, `DevicesCard`, `SecurityEventsCard`, `PrintSheet`, `RestoreForm`); a entrada com o código é um modo de `Join.tsx`.
- **O código nunca é gravado.** Vive só na memória da tela (gerar, trocar) ou do campo digitado (entrar, revogar), e sai da memória depois do "Anotei". Teste e e2e varrem o IndexedDB e o armazenamento do navegador e não o encontram. Não há botão "Copiar": só imprimir ou anotar.
- **Gerar e trocar.** `prepareRecovery` confere o PIN, monta o blob e devolve o código sem falar com o servidor; o `PUT` só sai com o "Anotei". Trocar exige o código atual. Se a resposta do PUT se perder, o rascunho fica `uncertain`: repetir é seguro (o servidor responde 204 se já aplicou, sem evento duplicado). Um 403 depois de `uncertain` já não é tratado como "gravado": quer dizer que o código mudou no meio, e o texto manda pedir ao administrador para reabrir. A tela não deixa descartar um rascunho `uncertain` sem aviso. O 403 `recovery_not_reset_device` mostra "Só o aparelho que reabriu o código pode gerar. Peça ao administrador para reabrir o código." (sem pedir código atual). Quem diz se há código é o servidor (`hasRecovery` em `GET /v1/devices`: hash e blob presentes), não a leitura dos eventos.
- **Entrar com o código (`planRecoveryJoin`).** Vale para aparelho vazio e com dados (fase 1 do 10.7, só leitura). Ordem:
  1. `POST /v1/recovery/open` devolve o blob sem consumir nada; o app abre M, confere `condoId`, origem e `keyId`, gera R′, sela o blob novo e **mostra o código novo**;
  2. só com o "Anotei" (`proceed`) sai o claim atômico (3.6): consome R, grava R′ com o blob e cria este aparelho. Repetir é seguro (idempotente), então a resposta perdida se resolve sozinha;
  3. **só depois** o prazo de 8 min do PIN começa (`joinReceived`) e a tela do PIN aparece.
  "Cancelar" ao lado do "Anotei" pede confirmação. Antes do claim: "O código de recuperação continua valendo." e não há chamada ao servidor. Depois do claim (raro, o PIN vem em seguida): "O código antigo já não vale. Use o código novo que você anotou." e `abandon()` tira o aparelho órfão do servidor. Há aviso `beforeunload` durante a entrada. No aparelho com dados a tela avisa que depois de 30 s em segundo plano o app bloqueia e o código novo se perde.
- **Auditoria da entrada.** Não há sessão na hora de entrar, então a configuração leva `pendingAudit` (`recovery-created`); a primeira sessão (`start` ou `afterJoin`) toma a marca (apaga antes de gravar, com as chamadas de uma sessão em fila, e a devolve se a gravação falhar) e grava o par cifrado: duas chamadas juntas gravam uma auditoria só. Assim a entrada legítima não vira "sem registro".
- **Aparelhos.** `GET /v1/devices`; o rótulo é aberto com a chave de dados (AAD `device-label:v1:<condoId>:<deviceId>`; se não abrir, "Aparelho a1b2"; até 40 caracteres, sem controle nem formatação Unicode `\p{Cc}\p{Cf}`). A tela mostra sempre o sufixo do id (`#a1b2`) junto do rótulo, porque o rótulo vem de quem tem M. **Remover** (PIN) chama `DELETE /v1/devices/:id`; `revoke_limit` vira `RevokeLimitError` e a tela oferece o código (`POST /v1/recovery/revoke`, sem limite diário, não consome o código).
- **Auditoria cifrada (o par do 4.9).** `recordAudit` grava `{type, at, by, deviceLabel (o rótulo real conhecido), targetLabel?, actorDeviceId, targetDeviceId}` ao gerar/trocar, remover (também pelo código), confirmar pareamento e entrar com o código. Melhor esforço.
- **Eventos.** O servidor entrega do mais novo ao mais antigo, 200 por resposta (`before=`, constante `SECURITY_EVENTS_PAGE` nos dois lados); o app pagina até 25 páginas e sabe se a lista veio completa. `pairSecurityEvents` casa evento e auditoria por tipo, **aparelhos** (ator e alvo, quando ambos existem) e dia (±1). O que pede atenção fica no topo com contador, **fora do corte dos 50**: evento esperado sem par, evento que quebra uma regra, e auditoria sem evento ("Registro do aparelho sem evento no servidor", dentro de 365 dias, só com a lista completa e só se o `actorDeviceId` for um aparelho da lista de `GET /v1/devices` deste condomínio). Remover um aparelho já removido não grava auditoria (o servidor não gera evento).
- **Consulta do código.** `recovery-opened` (migration 0007; a 0006 é a `journal_state` do ID-041) é mostrado como "Código de recuperação consultado" e destacado se não houver `recovery-used` no mesmo dia (3.6). Cancelar depois de um claim sem resposta (`abandon()`) repete o claim (idempotente) e, se passou, tira o aparelho criado; o texto é "Se o código já foi usado, vale o novo que você anotou."
- **Invariantes verificadas** (um servidor adulterado, sem assinatura por aparelho, poderia disfarçar um aparelho falso): `device-added` por código exige um `recovery-used` com o mesmo alvo; ator = alvo só no primeiro evento do condomínio (lista completa) ou em `condo-reenrolled`; `device-revoked` por código **com ator** exige um `key-rotated` no mesmo dia. **Limite:** sem assinatura por aparelho (2.6), quem controla o servidor ainda pode forjar eventos coerentes com essas regras e esconder o legítimo; as regras só pegam o disfarce simples.
- **Revogado e restore.** Como antes: `reason=restore` mostra `RestoreForm`, sem "Sincronizar agora", sem Segurança, sem Adicionar aparelho e nunca "pareie de novo". Depois do recadastro a Segurança pede para gerar o código (o aparelho recadastrado é o `recovery_reset_device`).
- **Servidor.** `recovery.ts`: `open`, claim atômico e idempotente (com `newAuthHash` e `newBlob`), PUT idempotente e `recovery_not_reset_device`. `routes.ts`: `hasRecovery` em `GET /v1/devices` e `GET /v1/security-events?before=N` (descendente). O servidor falso (`tests/helpers/fake-sync-server.ts`) replica tudo, com `recoveryPending()`.
- **Testes.** `tests/sync-recovery.test.ts` (entre outros: resposta perdida do PUT e do claim, 403 depois de `uncertain`, `recovery_not_reset_device`, recusa do blob novo, desistir antes e depois do "Anotei", prazo do PIN só depois do blob, auditoria depois da entrada, invariantes e órfãs), `server/tests/recovery.test.ts` e e2e `e2e/recuperacao.spec.ts`.
- **Limitações conhecidas.** (1) A auditoria cifrada não é autenticada por aparelho (2.6): quem tem M pode forjar o par de um evento. (2) A troca da chave do condomínio e o reenvio de R′ continuam no ID-040.

### 10.10 Como o ID-040 foi implementado (rotação da chave do condomínio)

- **Onde fica o quê:** regras puras em `domain/rotation.ts` (textos, classificação das falhas, `canDiscard`, máquina de estados `rotationStep`, formato do conteúdo selado); cripto em `crypto/rotation.ts` (`PendingRotation`, selar e abrir com o PIN) e em `crypto/vault.ts` (`sealMasterWithPin`, `openVaultWithExtra`: uma única derivação PBKDF2 por abertura); banco e rede em `db/sync-rotation.ts` (`prepareRotation`, `resumeRotation`, `RotationRun`); telas em `ui/components/RotationCard.tsx` (`RotationPanel`, `RotationCard`) e `ui/screens/RotationPending.tsx` (desbloqueio).
- **Fase 1 (local).** `prepareRotation` confere o PIN, exige um ciclo de sincronização bem-sucedido, pergunta ao servidor se há código de recuperação (define se o código atual é o de recuperação ou o `rotation` da CLI), gera M′, R′ e `rotationId` e grava `meta['pending-rotation']` = `{v, rotationId, next (cabeçalho v2 do M′ com a KEK′ do PIN), sealed, postedAt?}`. `sealed` é AES-GCM(KEK′, `{condoId, código R′, authHash, blob, hadRecovery}`, AAD `pending-rotation:v1:<rotationId>`). Só `rotationId` e `postedAt` ficam em claro. No cofre v4 (ID-057c, dormente) o registro é `v: 2`, com `next` = cabeçalho v4 assinado por `rewrapAllLocks` (epoch + 1) e `sealed` cifrado com a chave de dados de M′ (AAD `pending-rotation:v2:<rotationId>`); a retomada abre `next` com `openVaultLock` e o mesmo PIN, e `v:1` sobre cofre v4 é ilegível (descarte, nunca adoção). Ver `docs/cofre-fechaduras.md`. O código atual **nunca** é gravado: vive na memória da `RotationRun`.
- **Fase 2.** O "Anotei" chama `commit`: grava `postedAt` (write-ahead, antes do primeiro envio), manda `POST /v1/rotation` com a chave antiga em `X-Key-Id` e o `newKeyId` de M′. Falha de rede ou 5xx: `uncertain` (repetir manda o mesmo corpo). `403 recovery_auth_required`: pede outro código, o pendente fica. `409` e `400`: recusada, só resta cancelar. Antes de enviar, `commit` confere que não há registro ilegível (a ativação local abortaria depois de o servidor ter trocado a chave).
- **Ativação (só depois do 200, ou de um `GET` 200).** `Session.adoptRotatedMaster` reusa o `rekey` e, na mesma transação, recifra tudo com M′, troca o cabeçalho, remapeia o store `sync` (o rid é um HMAC com a chave `rid`, que muda com M′: `remapSyncEntries` põe `rev: 0`, `dirty`), grava a configuração com o `epoch` novo e `resync`, e apaga `pending-rotation`. Depois, em melhor esforço: rótulo do aparelho e a auditoria `key-rotated` e `recovery-changed`/`recovery-created` (`key-rotated` entrou no conjunto com par cifrado). O controlador então avisa as outras abas e dispara um ciclo manual, que reenvia tudo com rids novos.
- **Retomada.** No desbloqueio o App abre o pendente com o PIN digitado (que não é guardado) e mostra `RotationPending`: R′ de novo, e a consulta `GET` decide (200 conclui sem pedir o código; 404 pede o código atual e repete o POST). "Continuar sem concluir" entra no app com a sincronização pausada. PIN errado conta no bloqueio progressivo.
- **Bloqueios com troca pendente:** trocar o PIN, adicionar aparelho (`masterForPairing`), trocar o código de recuperação, sair da sincronização (online) e restaurar backup são recusados; "Sair só neste aparelho" exige a confirmação explícita e descarta o pendente. O backup não leva o `pending-rotation`.
- **Servidor falso** (`tests/helpers/fake-sync-server.ts`): `POST/GET /v1/rotation` com a semântica do servidor real, mais os ganchos `dropNextResponse(path)`, `failBefore(path, n)` e `addRotationCode`. No e2e, uma resposta marcada como `network` vira `route.abort`.
- **Diferença em relação ao plano:** o instantâneo de verificação do `rekey` não foi estendido aos stores `sync` e `audit`: o que `extra` lê depende do trinco de escrita (`Session.exclusive`, Web Locks entre abas). Sem `navigator.locks` (navegador sem Web Locks) esse trinco só vale dentro da aba, e o app inteiro já depende dele para as demais gravações; é uma limitação conhecida, não específica da rotação.
- **Revisão (correções):** (1) `cancel`, `discard` e `post` decidem pelo `pending-rotation` gravado, não pela memória da execução (duas abas: uma envia, a outra cancela). Com `postedAt` no banco só o 404 descarta. (2) No modo `cli` o campo recusa qualquer texto que seja código de recuperação ("Este é o código de recuperação. Não digite aqui."), e o código da CLI precisa ter o formato do servidor (20 caracteres do alfabeto dele), para um servidor malicioso não colher R pedindo o "código do administrador". (3) O motor marca `rotationApplied` quando a sondagem recebe 200 e o SyncCard e a Segurança mostram "Troca aplicada no servidor. Desbloqueie e conclua agora." (sem PIN). (4) Pendente ilegível (registro quebrado, ou PIN certo do cofre que não abre o selado): estado `unreadable` e a saída "Descartar troca ilegível" (PIN e aviso do R′), no cartão e no desbloqueio; a restauração recusada cita "Apagar tudo e restaurar". (5) A existência do pendente é conferida de novo já na fila exclusiva em `changePin`, `masterForPairing` e `leaveSync`; `prepareRotation` recusa se o cabeçalho do cofre mudou entre a conferência do PIN e a gravação. (6) A auditoria da troca vai na configuração nova (`pendingAudit` com `also`), com a data do envio (`postedAt`), e é drenada logo depois da ativação, como no ID-039. (7) "Sair só neste aparelho" com troca já enviada consulta o servidor antes: com 200 conclui a troca em vez de sair.
- **Revisão 2.** (A1) A saída local relê o pendente já na fila: sem aceite recusa se existir; com aceite exige que o `rotationId`/`postedAt` gravados sejam os que a tela consultou. (A2) O modo `cli` mostra "20 caracteres, gerado pelo administrador na CLI" e é recusado se a auditoria local tiver `recovery-created` ou `recovery-changed` (o servidor diz que não há código, o histórico do aparelho diz que houve). (A3) "Descartar troca ilegível" e "Sair só neste aparelho" consultam o servidor antes quando há `postedAt` (que fica em claro): 200 conclui (se abre) ou recusa com "Troca aplicada no servidor. Desbloqueie e conclua agora."; sem rede não descarta. (A4) A retomada confere o cofre com `checkPin` (PIN errado conta uma falha) e só então abre o pendente; PIN certo com pendente quebrado vira `RotationUnreadableError` e não conta falha.
- **Limitações conhecidas.** (a) O tamanho do blob de cada registro é preservado na recifragem, então quem vê o servidor pode correlacionar os rids antigos com os novos pelo tamanho (e pela ordem do reenvio). (b) A KEK′ do pendente serve ao mesmo tempo para desembrulhar M′ e decifrar o selado; separar em duas subchaves por HKDF não foi feito (mudaria o formato do cofre v2 sem ganho real: as duas operações já exigem o PIN).
- **Testes.** `tests/rotation-domain.test.ts`, `tests/rotation-crypto.test.ts`, `tests/sync-rotation.test.ts`, `server/tests/rotation.test.ts` (GET com token revogado dá 403) e e2e `e2e/rotacao.spec.ts`. O reingresso do aparelho removido (ID-038) está coberto no Vitest; no e2e só se confere que o pendente é descartado e os dados ficam.
