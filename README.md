# Morada — Portaria Encomendas

## Mudança de arquitetura (em andamento)

Decisão de 2026-12-23: o app deixa o cofre no aparelho e passa a usar um **servidor central** (API própria + Postgres numa VPS). Os dados ficam no servidor, legíveis por ele; login, permissões e hierarquia são aplicados lá, e o suporte troca o síndico e redefine senhas. Isso substitui a decisão do ID-012 (sincronização cifrada de ponta a ponta). Desenho: [`docs/arquitetura-servidor-central.md`](docs/arquitetura-servidor-central.md). O restante deste README descreve a **versão atual (cofre no aparelho), que será substituída**.

**Nada disto está implementado ainda; passa a valer com os PRs da migração (o PR 9 publica o texto final).**

### Segurança e LGPD do novo modelo (texto honesto)

- **O servidor e quem o opera leem tudo:** nomes, aptos, códigos, assinaturas e telefones de todos os condomínios. A proteção é controle de acesso e operação (senhas com scrypt, sessão por cookie, permissão e isolamento entre condomínios no servidor, backups cifrados), não criptografia ponta a ponta.
- **Auditoria:** protege contra erro e dá transparência (o síndico vê as ações de suporte); **não** protege contra um operador mal-intencionado com acesso ao servidor.
- **Papéis (LGPD):** o condomínio é o **controlador**, representado pelo síndico; o responsável pelo suporte e pela hospedagem é o **operador**, com termo para cada condomínio (finalidade, segurança, prazos, incidentes, devolução ou exclusão); o provedor da VPS é **suboperador** e deve constar no aviso aos moradores (preferir datacenter no Brasil; fora dele é transferência internacional, art. 33).
- **Incidente de segurança (previsto):** plano com prazos, comunicação ao controlador e à ANPD. **Registro das operações** de tratamento (art. 37), com modelo no guia de operação.
- **Titulares (previsto):** moradores e também os **porteiros** (nome, usuário e trilha de ações). Direitos do titular: a administração apaga telefones, desativa moradores e corrige nome de retirada; o suporte exclui um registro a pedido ou exporta e apaga o condomínio; o morador vê as próprias encomendas.
- **Cópias de segurança:** cifradas com `age`, com a chave privada fora da VPS e em **2 cópias** em lugares separados; o dump feito antes de cada restauração também é cifrado; restauração testada todo trimestre. Mantidas por até 30 dias. O volume do banco fica em claro se o provedor não cifrar o disco.
- **Apagar não é imediato:** registros apagados permanecem em tuplas mortas até o VACUUM, nos arquivos de WAL e nas cópias de segurança por até 30 dias, em claro no volume (as cópias, cifradas).
- **Minimização e retenção:** guarda apto, bloco, nome na etiqueta (opcional), código, quem retirou, assinatura, telefones opcionais e, da equipe, nome, usuário e hash da senha. Sem CPF, RG, e-mail nem IP guardado em regra (exceção: registro de logins, se ligado, art. 15). Encomendas baixadas saem após o prazo configurado (padrão 180 dias, pendentes nunca), telefones até serem apagados, auditoria por 365 dias. Os logs não têm IP.
- **Concentração de risco:** uma invasão da VPS expõe todos os condomínios de uma vez.
- **Disponibilidade:** sem o servidor, a portaria não registra.
- **Marco Civil da Internet, art. 15 (pendente de confirmação jurídica):** ainda não se sabe se a aplicação é provedor obrigado a guardar registros de acesso por 6 meses. O registro de logins fica pronto e desligado até o usuário confirmar com um jurídico; o texto de LGPD muda conforme a decisão.
- **Futuro:** 2FA (TOTP) para síndico, subsíndico e suporte.

---

## Versão atual (cofre no aparelho), será substituída

App web (PWA) para a portaria registrar encomendas lendo o código da etiqueta, avisar os moradores e dar baixa com **assinatura na tela**. Substitui o caderno.

- **Receber:** aponta a câmera para a etiqueta → digita o apto → salva. Uns 3 a 5 segundos por pacote.
- **Retirar:** busca o apto (ou lê a etiqueta; com o apto aberto, a câmera confere cada pacote e avisa se a etiqueta é de outro apto, sem gravar nada) → nome de quem retira → assinatura com o dedo → confirma.
- **Na portaria:** encomendas pendentes por apartamento, busca por apto/bloco, ordem "Por apto" ou "Mais antigas primeiro", filtro "Só paradas há 7+ dias", alerta de paradas há 7+ dias, botão **Copiar lista de paradas** para o síndico (apto, quantidade e dias, sem nome nem código; sempre a lista completa, ignora a busca) e botão **Copiar lista geral** para o grupo do condomínio (só apto e quantidade, sem nomes) e botão **Avisar** por apartamento (WhatsApp no telefone cadastrado, copiar ou compartilhar).
- **Histórico:** busca por código, apto ou nome. Mostra a assinatura e a trilha de auditoria. Permite corrigir apto, marcar como devolvida ou cancelar com motivo.
- **Acesso do síndico:** o app novo começa com uma senha única da portaria. Em Ajustes, o cartão **Crie o acesso do síndico** cria o usuário e a senha (12 caracteres ou mais, com número, letra maiúscula e caractere especial) do síndico: escolha o síndico da equipe ou informe um nome novo, digite a senha duas vezes e a senha atual da portaria. A senha da portaria deixa de valer (ou fica, se marcar "Manter uma senha da portaria até todos terem acesso próprio", com uma senha nova, mas enquanto ela existir trocar a chave, reparar e restaurar backup ficam bloqueados). Depois o app bloqueia e pede usuário e senha. Com sincronização, cada aparelho promove o seu e, quando todos estiverem promovidos, troque a chave do condomínio. Restaurar um backup num aparelho vazio também pede o síndico (da equipe do backup ou nome novo) e uma senha nova para ele, diferente da do backup.
- **Senha de cada pessoa:** em Ajustes > Equipe, o síndico cadastra a pessoa com usuário e usa **Criar senha neste aparelho**: ele confirma com a própria senha e entrega o celular; a pessoa digita a senha nova duas vezes numa tela cheia, sem nada do síndico. Ao terminar ou cancelar, o app bloqueia e o síndico entra de novo com usuário e senha (a senha nova não é comparada com a dele) (porteiro: 8 caracteres ou mais; síndico e subsíndico: 12; toda senha nova precisa de número, letra maiúscula e caractere especial, e a tela mostra o que falta). A pessoa passa a entrar com usuário e senha, vê o nome dela e não altera a equipe. **Redefinir senha** e **Remover senha** estão no mesmo lugar. **Trocar minha senha** (Ajustes, para quem entra com usuário e senha): o porteiro digita a senha atual e a nova e entrega o celular ao síndico ou subsíndico, que confirma com usuário e senha; o síndico troca a própria sem terceiro (se for a única senha do aparelho e sem sincronização, pode trocar a chave junto). Depois o app bloqueia e pede a senha nova. Ao remover quem tem senha, a caixa **Trocar a chave agora (recomendado)** vem marcada (sem sincronização): quem sai pode ter copiado dados do aparelho, e só a troca da chave impede que uma cópia antiga seja lida; a senha dele deixa de entrar de qualquer jeito. Com sincronização, troque depois a chave do condomínio. Enquanto a senha da portaria convive com senhas de pessoas, o cartão **Aposentar a senha da portaria** (só administração) mostra quem ainda está sem senha e tira a da portaria. Cada senha abre todos os dados do aparelho: use senha forte. **Tirar acesso de administrador** (Equipe, em outro administrador): para síndico ou subsíndico que saiu do cargo ou cuja senha vazou; quem sai não precisa estar presente. A tela lista quem perde a senha (porteiros e a senha da portaria também: a chave de assinatura nova só pode ser selada com a senha de cada um, então eles continuam na equipe e a senha é criada de novo) e deixa **rebaixar para porteiro** ou **remover da equipe**. Cada administrador que fica digita a senha atual e escolhe uma nova (passando o celular); o erro de cada uma conta no bloqueio. A chave de assinatura antiga deixa de valer e, sem sincronização, a chave dos dados também é trocada (a senha da portaria sai junto). Com sincronização, repita em cada aparelho e troque depois a chave do condomínio. Com dois administradores, o que fica decide sozinho (risco aceito, ver `docs/cofre-fechaduras.md`). O app bloqueia ao fim.
- **Ajustes:** planilha CSV (abre no Excel/Sheets), backup criptografado, telefones dos apartamentos (opcional), troca de senha, retenção e bloqueio automático.

Funciona sem internet depois do primeiro acesso.

## Stack

- **App:** TypeScript, PWA (offline-first), câmera para leitura de etiquetas, assinatura na tela
- **Servidor de sincronização (opcional):** API própria com PostgreSQL, blobs cifrados de ponta a ponta
- **Qualidade:** testes unitários e e2e, typecheck no build, fluxo de trabalho por pull requests

## Como rodar

Requisitos: Node 20+.

```bash
npm install
npm run dev        # https://<ip-do-pc>:5173 — abra no celular na mesma rede (aceite o certificado de teste)
npm test           # testes unitários
npm run build      # gera dist/ (typecheck + build)
```

A câmera só funciona em **HTTPS** (ou `localhost`). Por isso o `dev` usa certificado autoassinado.

## Sincronização (opcional)

Por padrão o app não fala com ninguém: a CSP é `connect-src 'self'`. Para usar o servidor próprio de sincronização, defina
`VITE_SYNC_ORIGIN` na hora do build (variável de ambiente ou `.env.local`):

```bash
VITE_SYNC_ORIGIN=https://api.exemplo.com.br npm run build
```

- Só `https://`, origem pura (sem caminho, query, fragmento ou usuário), host sem ponto final, até 200 caracteres. Se for inválida, o build falha.
- A origem entra em `connect-src 'self' <origem>` na CSP e no `dist/_headers`. Sem a variável, nada muda.
- `VITE_SYNC_ALLOW_LOCAL=1` libera localhost e IPs privados, só fora do modo `production` (ex.: `vite --mode dev-sync`). O build de produção sempre recusa origem local.
- A API pode ficar na mesma origem do app: o service worker não intercepta `/v1/` nem pedidos com `Authorization`.
- **Servidor próprio (decisão do ID-012):** Postgres + API + Caddy no servidor do usuário, que guarda só blobs cifrados de ponta a ponta. Como subir, expor na internet, fazer backup e restaurar até o `/healthz` ficar verde: [`server/README.md`](server/README.md), seção "Operação". Desenho e modelo de ameaça: [`docs/arquitetura-sync.md`](docs/arquitetura-sync.md).

## Publicar (grátis)

O `dist/` é estático. Opções sem custo e com HTTPS:

- **Cloudflare Pages** ou **Netlify**: build `npm run build`, pasta `dist`. O arquivo `public/_headers` já aplica os cabeçalhos de segurança (CSP, HSTS, `frame-ancestors 'none'`, Permissions-Policy).
- **GitHub Pages**: funciona (`base: './'`), mas não lê `_headers`. A CSP continua valendo pela meta tag.

No celular da portaria: abrir o endereço no Chrome → menu → **Adicionar à tela inicial**.

## Segurança

| Ameaça | Proteção |
|---|---|
| Celular perdido ou usado por outra pessoa | senha de 8+ caracteres com número, letra maiúscula e caractere especial (administração 12+), que rejeita senhas fáceis (sequências, repetidos, teclado, lista de senhas comuns, o próprio usuário), bloqueio automático por inatividade (2 a 30 min, configurável em Ajustes) e ao voltar para o app depois de mais de 30 s em segundo plano (também bloqueia se o relógio do aparelho for atrasado), atraso progressivo após 5 erros; trocar o PIN, apagar tudo, baixar a planilha e baixar o backup pedem o PIN atual, e apagar pela tela bloqueada exige 60 s de espera |
| Alguém copia o banco do navegador | Tudo cifrado com **AES-GCM 256**. Chave derivada da senha com **PBKDF2-SHA256, 600 mil iterações**, não extraível e só em memória. A senha nunca é gravada. O cofre é o v4 (fechaduras; `docs/cofre-fechaduras.md`): cofres antigos migram sozinhos no desbloqueio, com a mesma senha (ou PIN de números). O aparelho guarda em `localStorage` o marcador `pe:cofre-v4` com **só a maior epoch do cofre vista** (um número, sem dado pessoal) para recusar a volta a um cofre antigo; se o cabeçalho for alterado fora do app, a tela pede para chamar o síndico. Depois dessa versão não se volta a um app mais antigo. |
| App aberto em várias abas ou janelas | Gravações são serializadas entre as janelas (Web Locks) e conferem a chave contra o cabeçalho do banco; trocar o PIN, restaurar ou apagar tudo avisa as outras janelas (BroadcastChannel), que bloqueiam e pedem o PIN de novo. Sem esses recursos no navegador, o app funciona como antes. |
| Troca ou adulteração de registros cifrados | O ID do registro entra como AAD no AES-GCM (`pkg:<id>`, `sig:<id>`, `contact:<id>`); trocar um registro por outro falha na decifragem |
| XSS / scripts de terceiros | Zero CDN. CSP `script-src 'self'` sem inline. Nada usa `innerHTML` (Preact escapa tudo). |
| Etiqueta com conteúdo malicioso | Código lido é limitado em tamanho e caracteres (`[A-Za-z0-9-_.]`). O JSON do QR só é lido no campo `id`. |
| Planilha com fórmula injetada (CSV injection) | Células começando com `= + - @` viram texto |
| Backup vazado | O backup é **protegido pela senha com uma chave própria**, sorteada para cada arquivo (formato v3). Ele não leva a chave mestre do aparelho nem nada derivado dela: não abre os dados do aparelho nem do condomínio, só o conteúdo daquele arquivo. Sem a senha da época, é inútil, mas uma senha curta ou só de números pode ser quebrada offline a partir do arquivo (sem bloqueio). Ordem de grandeza numa GPU: 6 dígitos ≈ minutos, 8 caracteres só de números ≈ horas, 12 ou mais caracteres misturados ≈ anos; por isso o app avisa (sem bloquear) quando a senha tem menos de 8 caracteres ao baixar o backup. Guarde o backup com o mesmo cuidado da planilha. A restauração valida a senha e a integridade **antes** de apagar algo, gera uma chave mestre nova no aparelho e desliga a sincronização (avisando quantas mudanças ainda não enviadas serão perdidas). Backups antigos (v1 e v2) continuam restaurando, mas não têm lista autenticada: o app avisa que não dá para conferir se estão completos e recomenda gerar um backup novo depois de restaurar. O v3 limita tamanhos antes de decodificar (encomenda 64 KiB, assinatura 512 KiB, até 100 mil de cada, arquivo até 200 MiB) e o app recusa gerar um backup maior que o limite de restauração. |
| Celular perdido com a sincronização ligada | Quem conseguir extrair os dados e descobrir a senha por força bruta terá a chave do condomínio. Por isso a sincronização exige **senha de 8+ caracteres** (a regra comum já exige isso). Perdeu um aparelho: em Ajustes → Sincronização, remova o aparelho e use **Trocar a chave do condomínio** (a tela de troca chega no ID-040; até lá, a rotação só existe no servidor). |
| Clique duplo gravando duas vezes | Botões travam durante a gravação. Código duplicado pendente é bloqueado. Entrega em lote é uma transação única. |

**Limites honestos:**

- Uma senha curta ou só de números pode ser quebrada por força bruta **se** alguém extrair o banco do aparelho. O PBKDF2 torna isso lento, não impossível. A primeira barreira continua sendo o bloqueio de tela do celular.
- O atraso após senha errada é uma barreira de uso. Quem tem acesso às ferramentas de desenvolvedor contorna isso. A proteção real é a criptografia.
- A assinatura na tela é um **registro de retirada** (quem, quando, com imagem da assinatura). Não é assinatura digital com certificado ICP-Brasil.
- **Esqueceu a senha = perdeu os dados**, a menos que tenha um backup com a senha antiga. É de propósito.

## LGPD / privacidade

- **Minimização:** guarda apto, bloco, nome na etiqueta (opcional), código da encomenda, nome de quem retirou, a assinatura e, opcionalmente, até 2 telefones por apartamento (com rótulo curto opcional, ex.: "Ana"), tudo cifrado no aparelho. Nada de CPF ou RG. Da equipe (Ajustes → Equipe) guarda só nome, papel (síndico, subsíndico ou porteiro), número na portaria e, opcionalmente, um usuário de entrada (o app avisa: "Não use CPF nem telefone"), também cifrados. O usuário não é sincronizado.
- **Dados no aparelho, e só no seu servidor se você ligar a sincronização:** sem a sincronização (o padrão) tudo fica no aparelho. Com ela, os dados ficam cifrados nos aparelhos da portaria e numa cópia cifrada no servidor do próprio condomínio, que não consegue lê-los. Não há analytics nem envio para terceiros em nenhum dos casos.
- **Papéis (com sincronização):** controlador é o condomínio, representado pelo síndico; operador é quem hospeda e opera o servidor (se for a mesma pessoa, atua em nome do condomínio). Não há suboperador: a Let's Encrypt só emite o certificado. Se o servidor ficar atrás de um Cloudflare Tunnel (alternativa para quem está atrás de CGNAT), a Cloudflare passa a transportar os dados (cifrados) e precisa constar no aviso aos moradores.
- **Cópias do servidor (com sincronização):** cópias de segurança cifradas do servidor são mantidas por até 30 dias (7 diárias e 4 semanais). Apagar ou substituir um registro deixa a versão antiga, cifrada, em tuplas mortas do Postgres até o VACUUM e nos arquivos de WAL até a reciclagem (WAL arquivado fica desligado). Um telefone removido pode continuar, cifrado, em cópias por até 30 dias.
- **Logs do servidor:** o Postgres roda sem registrar comandos, conexões nem tempos; a API e o Caddy não registram IP.
- **Aviso aos moradores (texto sugerido; válido só até a migração para o servidor central):** "Os dados ficam cifrados nos aparelhos da portaria e numa cópia cifrada no servidor do condomínio, que não consegue lê-los. Cópias de segurança cifradas do servidor são mantidas por até 30 dias."
- **Retenção:** registros baixados são apagados automaticamente após o prazo configurado (padrão 180 dias). Pendentes nunca são apagados sozinhos.
- **Entrada por usuário (índice local):** para achar a fechadura de quem digita usuário e senha, o aparelho guarda um índice com tags HMAC do usuário (chave não extraível, só deste aparelho) e o número da fechadura. O usuário em si não é gravado em claro nesse índice. O índice não entra em backup, não sincroniza e é apagado quando a pessoa é removida ou o aparelho é apagado. Quem conseguisse extrair a chave do aparelho (perícia) só testaria nomes e saberia quem é da equipe.
- **Retenção da equipe:** nome, papel, número e usuário ficam até a pessoa ser removida (a remoção apaga o registro). Entram no backup cifrado: restaurar um backup antigo traz de volta quem tinha sido removido.
- **Transparência:** recomenda-se que o síndico informe os moradores (ex.: aviso no mural) que a retirada é registrada com nome e assinatura, por quanto tempo, e quem tem acesso. Recomenda-se também que o síndico informe a equipe da portaria de que o nome e o papel dela ficam cadastrados e aparecem na trilha de cada encomenda.
- **Telefones (opcional):** servem só para avisar o morador pelo WhatsApp. O cadastro é feito em Ajustes e **só deve ser feito com a autorização do morador** (base legal: consentimento). O síndico deve avisar os moradores sobre esse cadastro e atender pedidos de remoção: basta apagar o telefone em Ajustes (ou "Apagar todos os telefones").
- **Retenção dos telefones:** ficam até serem apagados manualmente; **não** seguem o prazo de retenção das encomendas. Entram no backup cifrado. Depois de atender um pedido de remoção, faça um novo backup e descarte os antigos: restaurar um backup antigo traz o telefone de volta.
- **Troca de senha:** os telefones são recifrados com a chave nova; telefones ilegíveis são descartados e o app avisa quantos.
- **Avisar no WhatsApp:** só abre o WhatsApp do aparelho por um link (`wa.me`); o app não envia nada a servidor. O texto do aviso não tem nome nem código de rastreio.
- O **relatório mensal** (Ajustes) tem só contagens agregadas, sem nome, código, apto ou telefone; contagens por bloco menores que 3 aparecem como "menos de 3".
- A planilha exportada **não é cifrada**: trate como documento sensível. Ela **nunca** contém telefones (há teste automatizado para isso).

## Estrutura

```
src/
  crypto/vault.ts        PIN → chave, cifra/decifra (Web Crypto)
  db/database.ts         IndexedDB (idb), bloqueio por tentativas
  db/session.ts          sessão desbloqueada: leitura/gravação cifrada, troca de PIN, retenção
  db/backup.ts           exportar/validar/restaurar backup
  domain/                regras puras (etiqueta, encomenda, CSV), testadas sem navegador
  ui/                    telas Preact + leitor de código (ZXing, carregado sob demanda) + assinatura
server/                  servidor de sincronização opcional (API, migrations, deploy com Caddy, backup e restore.sh)
docs/                    arquitetura da sincronização (arquitetura-sync.md)
public/sw.js             service worker (offline), sem cache de dados
public/_headers          cabeçalhos HTTP de segurança
tests/                   Vitest (domínio, criptografia, persistência, backup)
```

## Próximos passos possíveis

- Cadastro de moradores por apto para sugerir o apartamento a partir do nome da etiqueta.
- Foto do pacote na chegada (prova de avaria).
