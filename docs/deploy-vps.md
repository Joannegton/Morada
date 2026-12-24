# Guia de deploy na VPS (staging e produção)

Para quem sobe e opera o servidor sozinho. Tudo a partir de `server/deploy/`. O desenho está em `docs/arquitetura-servidor-central.md` (S4, S9, S10, S11, S19, S20, S21, S22). Staging e produção usam **o mesmo procedimento e o mesmo nível de segurança**.

## O que sobe

`caddy` (única porta: 80 e 443; serve o app e encaminha só `/api/*` e `/healthz`), `api`, `db` (Postgres), `backup` (dump diário cifrado), `api-migrate` (execução única) e, sob demanda, `support` (CLI de suporte) e `offsite` (cópia externa). Só o Caddy tem porta publicada; a API e o banco ficam em redes internas, sem saída para a internet.

## 1. Pré-requisitos

- VPS Linux (Debian/Ubuntu atual), 1 GB de RAM ou mais, **Docker Engine 25+** e Compose v2.
- Um domínio ou subdomínio (ex.: `portaria.seudominio.com.br`).
- Seu laptop com `age` instalado (`apt install age`, `brew install age` ou binário de https://github.com/FiloSottile/age) e uma chave FIDO2 (YubiKey ou similar).
- Prefira datacenter no Brasil (fora do país é transferência internacional, LGPD art. 33). O provedor é suboperador e precisa constar no termo com cada condomínio.

## 2. Acesso à VPS (S6): SSH com chave FIDO2, sem root, sem senha

No laptop: `ssh-keygen -t ed25519-sk -O verify-required -C "portaria-suporte"` (a chave fica na YubiKey; `-O verify-required` exige o PIN da chave além do toque, a cada login). Na VPS, como root, só uma vez:

```sh
adduser suporte && usermod -aG docker,sudo suporte      # sudo: o restore.sh precisa (a pasta de backups é do uid 1000, modo 0700)
install -d -m 700 -o suporte -g suporte /home/suporte/.ssh
# cole a chave pública (.pub) em /home/suporte/.ssh/authorized_keys (modo 600, dono suporte)
```

Em `/etc/ssh/sshd_config` (confira que consegue entrar com `suporte` **antes** de reiniciar o sshd, e mantenha uma sessão aberta):

```
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
PubkeyAcceptedAlgorithms sk-ssh-ed25519@openssh.com,sk-ecdsa-sha2-nistp256@openssh.com
AllowUsers suporte
```

`systemctl restart ssh`. Isso só aceita chaves FIDO2 (a chave de software não entra) e só o usuário `suporte`. Depois: firewall só com 22, 80 e 443 (`ufw allow 22,80,443/tcp`, `ufw allow 443/udp`, `ufw enable`), atualizações automáticas de segurança (`unattended-upgrades`) e o laptop de suporte com disco cifrado. Quem está no grupo `docker` equivale a root: só você. Tenha uma segunda chave FIDO2 guardada, para não se trancar para fora.

## 3. DNS

Registro `A` (e `AAAA`, se a VPS tiver IPv6 e você testou) do domínio apontando para o IP da VPS. O Caddy emite o certificado (Let's Encrypt) sozinho; as portas 80 e 443 precisam estar abertas. IPv6: veja o item "IPv6" do `server/README.md` antes de publicar o `AAAA`.

### Alternativa: Cloudflare Tunnel (sem abrir portas)

Para VPS atrás de CGNAT ou sem como abrir 80/443. **Atenção (LGPD): neste modo a Cloudflare termina o TLS e vê tudo em claro, inclusive senhas, cookies de sessão e os dados do condomínio (nomes, apartamentos, assinaturas).** Passa a ser um operador terceiro (suboperador) e **precisa constar no termo e no aviso**; se isso não for aceitável, use o domínio próprio com portas abertas (o modo acima).

O modo vem pronto como override do compose (`server/deploy/docker-compose.tunnel.yml`), usado **junto** com o principal em todos os comandos `docker compose` (subir, atualizar, suporte, restore):

```sh
docker compose -f docker-compose.yml -f docker-compose.tunnel.yml up -d --build
```

O que o override muda: o Caddy **não publica porta** e escuta só HTTP interno (`SITE_ADDRESS=:80`; o TLS público é o da Cloudflare); entra o serviço `cloudflared` numa sub-rede própria (`tunnel`, `172.29.42.0/24`, interna) com a `api` e o `caddy`, saindo para a internet só pela rede `edge` (a API continua sem saída); e a API passa a confiar no `CF-Connecting-IP` (`TRUST_PROXY=cloudflare`) **só** de socket nessa sub-rede (`TRUST_PROXY_FROM=172.29.42.0/24`, nunca a sub-rede do Caddy).

Passos:

1. No painel da Cloudflare (Zero Trust > Networks > Tunnels), crie um túnel (Cloudflared) e copie o **token**. No `.env`: `CLOUDFLARE_TUNNEL_TOKEN=<token>` (é credencial: só no `.env` da VPS, nunca no git), `SITE_ADDRESS=:80`, `APP_ORIGIN=https://seu.dominio` (o hostname público, sem barra final), `TRUST_PROXY=cloudflare` e `TRUST_PROXY_FROM=172.29.42.0/24`.
2. Ainda no painel, no túnel, adicione os hostnames públicos **nesta ordem** (a primeira regra que casa vence; o caminho é uma regex):
   - `seu.dominio`, caminho `^/(api/.*|healthz)$` → `http://api:8080` (direto na API, sem passar pelo Caddy: o Caddy remove o `CF-Connecting-IP` de propósito, S4, e é dele que a API tira o IP do cliente neste modo);
   - `seu.dominio`, sem caminho → `http://caddy:80` (o app).
3. Suba com os dois arquivos (acima) e confira: `docker compose -f docker-compose.yml -f docker-compose.tunnel.yml ps` não mostra porta publicada em nenhum serviço, e `curl https://seu.dominio/healthz` responde `{"ok":true}`.

Não aponte o hostname inteiro só para `http://caddy:80`: o app carrega, mas a API perde o IP real do cliente (todo mundo vira o IP do túnel e o bloqueio de login por prefixo, S4/S5, deixa de valer). E não reuse um `cloudflared` compartilhado de outros projetos nesta stack: o desenho exige o túnel na sub-rede própria, para nenhum outro contêiner poder forjar o `CF-Connecting-IP`.

## 4. Código e configuração

```sh
git clone <repositório> portaria && cd portaria/server/deploy
sudo sh gerar-segredos.sh      # secrets/ (senhas de 32 caracteres), chave de assinatura dos backups, backups/ (0700); com sudo para os chown valerem
cp env.example .env
```

Edite `.env`:

- `SITE_ADDRESS=portaria.seudominio.com.br`
- `APP_ORIGIN=https://portaria.seudominio.com.br` (a mesma origem, sem barra no final; a API recusa gravações de outra `Origin`)
- `TRUST_PROXY=caddy` e `TRUST_PROXY_FROM=172.29.41.0/24` (a sub-rede `proxy` do `docker-compose.yml`; troque as duas juntas se colidir com a sua rede). Sem isso a API não sobe (S4).
- `ACCESS_LOG=off` (S11: o registro de IP dos logins fica desligado até a confirmação jurídica sobre o art. 15 do Marco Civil).
- `AGE_RECIPIENTS_FILE=./age-recipients.txt` e, se for usar, `BACKUP_OFFSITE_TARGET`.

O Caddy repassa `X-Forwarded-For` (sempre sobrescrito) e `X-Client-Port`; a API só os lê de um socket dentro de `TRUST_PROXY_FROM`.

## 5. Chaves de backup (age) e assinatura, 2 cópias offline (S19)

Os dumps são **sempre cifrados**, por pipe, sem nenhum arquivo em claro no disco. Na VPS ficam só as chaves **públicas** do age; a **privada nunca fica na VPS**. Gere duas, no **laptop**, não na VPS:

```sh
age-keygen -o chave-portaria-A.txt     # imprime "Public key: age1..."
age-keygen -o chave-portaria-B.txt
```

1. Guarde **duas cópias offline da privada, fora da VPS**, em lugares separados (ex.: pendrive cifrado em casa e outro com outra pessoa de confiança ou cofre). Sem elas, **os backups não abrem**; com uma só, perder o pendrive é perder tudo. Teste abrir um dump com cada cópia (item 10).
2. Coloque as **duas chaves públicas** (`age1...`) em `age-recipients.txt` (`server/deploy/age-recipients.txt`, modo 644; o `gerar-segredos.sh` cria o arquivo vazio). Qualquer das duas privadas abre o dump. O `backup.sh` **recusa** rodar com menos de 2 chaves **distintas** ou se encontrar uma `AGE-SECRET-KEY` nesse arquivo. Trate as chaves públicas como **confidenciais**: quem as tem consegue fabricar um arquivo `.dump.age` que decifra (o age detecta corrupção, não falsificação), e elas identificam seus destinatários.
3. **Assinatura dos backups (anti-falsificação).** O `gerar-segredos.sh` criou `secrets/backup_sign_key` (privada, só o serviço `backup` a lê) e `secrets/backup_sign_key.pub`. Cada `.sha256` é assinado com `ssh-keygen -Y sign` (`.sha256.sig`). **Guarde a pública `backup_sign_key.pub` FORA da VPS e da cópia externa** (junto das chaves offline), como arquivo `allowed_signers` com uma linha: `backup ssh-ed25519 AAAA...` (o conteúdo do `.pub` depois de `backup `). O `restore.sh` confere a assinatura com ela: um destino da cópia externa comprometido não consegue trocar o dump por outro, mesmo conhecendo a chave pública do age. Se a própria VPS for comprometida, a chave de assinatura também foi: a assinatura protege a cópia externa, não a VPS.
4. Apague as privadas do laptop depois de copiá-las para os meios offline (ou deixe só no cofre de senhas cifrado).

## 6. Subir

```sh
docker compose up -d --build
docker compose ps                         # api, db, backup e caddy "healthy"
curl https://SEU_DOMINIO/healthz          # {"ok":true}
```

O build compila o app dentro da imagem do Caddy (estágio descartável; a imagem final não tem Node nem dev-server). A imagem da API só tem o código de produção (sem dev-server, PGlite nem testes). Abra `https://SEU_DOMINIO/` no celular: deve carregar o app.

Confira o que está exposto: `docker compose ps --format '{{.Service}} {{.Ports}}'` mostra portas só no `caddy`; `curl -I https://SEU_DOMINIO/` traz `Content-Security-Policy` e `Strict-Transport-Security`.

## 7. Medir o scrypt (S10)

O custo do hash de senha precisa ficar entre **100 e 300 ms** por hash nesta VPS. Rode:

```sh
docker compose run --rm --entrypoint node support src/bench-scrypt.ts
```

(Em desenvolvimento: `cd server && npm run bench:scrypt`.) Abaixo de 100 ms: dá para subir `logN` (cada +1 dobra o custo). Acima de 300 ms: reduza `p` (3 para 2) ou `logN`. Para testar outro valor sem alterar nada: `... src/bench-scrypt.ts --logN 14 --p 3`. Os parâmetros definitivos ficam em `DEFAULT_SCRYPT_PARAMS` (`server/src/password.ts`); o formato do hash guarda os parâmetros, então hashes antigos continuam valendo. Anote o resultado.

## 8. Criar o condomínio e o síndico (CLI de suporte)

```sh
export SUPPORT_OPERATOR=$(id -un)
docker compose run --rm support condo criar --nome "Residencial Aurora" --por "Seu Nome"
docker compose run --rm support sindico criar --condo <id> --usuario maria.silva --nome "Maria Silva" --por "Seu Nome"
```

A senha provisória aparece **uma vez** no terminal (vale 72 h; nunca vai para log). Entregue em mãos ou por canal privado; no primeiro acesso a pessoa cria a própria senha. Todos os comandos (trocar síndico, derrubar sessões, suspender, exportar, pedidos de titulares LGPD, fim de contrato, verificar auditoria): `docs/suporte-cli.md`. Detalhes: `server/README.md`, "Suporte (CLI)".

## 9. Cron: expurgo diário e backup

O backup diário já roda sozinho no serviço `backup` (03:00 UTC; 7 diários + 4 semanais; `docker compose exec backup backup.sh dump` força um agora). O expurgo precisa de cron no host (`crontab -e` do usuário `suporte`):

```
15 4 * * * cd /home/suporte/portaria/server/deploy && docker compose run --rm -T support expurgar --por expurgo-diario >> /home/suporte/expurgo.log 2>&1
```

**Cópia externa (opcional, recomendada):** envia só os arquivos já cifrados (`.dump.age`) por rsync/ssh.

1. `rm secrets/backup_ssh_key` (o `gerar-segredos.sh` deixou um arquivo vazio, e o ssh-keygen se recusa a sobrescrever), depois `ssh-keygen -t ed25519 -N '' -f secrets/backup_ssh_key` e `sudo chown 1000:1000 secrets/backup_ssh_key* && sudo chmod 600 secrets/backup_ssh_key` (o contêiner roda como uid 1000).
2. `sudo chown 1000:1000 secrets/backup_known_hosts && sudo chmod 600 secrets/backup_known_hosts` depois do passo 3. No destino, restrinja a chave a escrita no diretório dos backups (`restrict,command="rrsync -wo /caminho"`).
3. `ssh-keyscan -t ed25519 destino > secrets/backup_known_hosts` (confira a impressão digital; o host é verificado de forma estrita).
4. `.env`: `BACKUP_OFFSITE_TARGET=usuario@destino:/caminho/`.
5. `docker compose --profile offsite up -d --build offsite`.

A retenção do destino é dele (ex.: cron lá com `find /caminho -name '*.dump.age*' -mtime +30 -delete`; **30 dias**, o mesmo prazo prometido aos titulares); proteja o destino contra sobrescrita (snapshots ou `chattr +i`). Como o arquivo já é cifrado, o destino não precisa ser confiável quanto ao sigilo. rclone não vem na imagem (superfície menor); se precisar dele, monte a sua própria cópia a partir de `backups/`.

## 10. Teste de restauração (faça agora e depois a cada trimestre)

Um backup que nunca passou por teste de restauração não é backup. Num **servidor de teste** (outra VPS, ou outro diretório com `COMPOSE_PROJECT_NAME=teste` e outro `SITE_ADDRESS`), com a stack no ar. Para o teste você precisa do dump (`.dump.age`, `.sha256` e `.sha256.sig`), de **uma** das privadas e do `allowed_signers`.

**Caminho A: a chave na VPS, só em memória.**

1. `sudo install -m 600 /caminho/chave-portaria-A.txt /dev/shm/chave.txt` (`/dev/shm` é memória; o script **recusa** uma chave em disco, salvo `--aceito-disco`).
2. `sudo sh restore.sh backups/daily/portaria-....dump.age --chave /dev/shm/chave.txt --assinantes /caminho/allowed_signers` (com `sudo`: o dump e a pasta de backups são do uid 1000, modo 0700; o script confere isso **antes** de parar a API).
3. Confirme `OK: /healthz verde.` e entre com o síndico. Repita **com a outra chave** (A e B).
4. `sudo shred -u /dev/shm/chave.txt` (ou `rm`: é memória).

Honestamente: mesmo em memória, a chave passa pela VPS (arquivo em tmpfs e stdin de um contêiner descartável). Numa restauração **de verdade**, em que a VPS pode estar comprometida, use o caminho B.

**Caminho B: a chave nunca chega à VPS (recomendado em incidente).** No laptop, com a chave e o dump:

```sh
sha256sum -c portaria-....dump.age.sha256                                   # na pasta do dump
ssh-keygen -Y verify -f allowed_signers -I backup -n portaria-backup -s portaria-....dump.age.sha256.sig < portaria-....dump.age.sha256
age -d -i chave-portaria-A.txt portaria-....dump.age | ssh suporte@VPS 'cd portaria/server/deploy && sudo sh restore.sh --stdin --sim'
```

O dump decifrado só existe no pipe (laptop -> ssh -> `pg_restore`). Aqui a assinatura, o SHA-256 e a chave são conferidos por você, no laptop; o `restore.sh --stdin` não tem como conferi-los.

O `restore.sh` (caminho A) confere a assinatura do `.sha256` e o SHA-256, confere que a chave abre o dump (sem gravar nada), confere que dá para gravar a cópia prévia, faz um dump **pré-restauração também cifrado** (`backups/pre-restauracao-*.dump.age`, 7 dias), para a API, restaura (`pg_restore` como `portaria_owner`, numa transação), aplica as migrations, sobe API e Caddy e espera o `/healthz`. Se a cópia prévia falhar e o banco não estiver vazio, **religa a API e aborta** (para seguir sem cópia: `--sem-copia-previa`). O `age` roda em `docker run` descartável, **sem log do Docker** (a saída em claro não vai para `/var/lib/docker`), sem rede e somente leitura. Depois do `pg_restore` (que roda com `--no-acl`) e das migrations, chama `portaria_apply_grants()` (migration 0011), que refaz todos os privilégios e os donos das funções: sem isso, as tabelas restauradas ficariam com o que os default privileges dão à API (por exemplo, ler `sessions`). Se algo falhar depois do `pg_restore`, inclusive nesse passo, o script diz "NÃO suba a API". No CI, um teste gera chaves age de teste, faz o backup de um Postgres real e restaura num banco limpo conferindo dados, políticas RLS e acesso como `portaria_app`.

### Recuperação em VPS nova (a anterior foi perdida)

Os papéis e senhas do Postgres **não estão no dump** (`--no-owner`, sem papéis globais): são recriados pelo initdb com as senhas novas, o que é seguro.

1. Provisione a VPS (itens 1 a 4), `sudo sh gerar-segredos.sh` (gera **senhas novas** e **uma nova chave de assinatura**; atualize o seu `allowed_signers` para os backups **novos**; os antigos continuam verificáveis com o `allowed_signers` antigo), `age-recipients.txt` com as 2 chaves públicas e `.env`.
2. `docker compose up -d --build`: cria o banco vazio, os papéis (`roles.sql`) e o schema (migrations).
3. Restaure o último dump (caminho B, ou A num teste): `restore.sh ... --sem-copia-previa` (não há banco para copiar; o `restore.sh` também aceita um banco vazio). O `restore.sh` já aplica os privilégios canônicos (`portaria_apply_grants()`); se você restaurar de outro jeito (`pg_restore` à mão), rode `docker compose exec db psql -U portaria_owner -d portaria -c 'SELECT portaria_apply_grants()'` antes de subir a API.
4. Aponte o DNS, confira o `/healthz`, entre com o síndico. As sessões abertas caem sozinhas por inatividade.

## 11. Atualização

```sh
cd portaria && git pull
cd server/deploy
docker compose up -d --build         # reconstrói api e caddy (app novo); aplica as migrations
docker compose --profile support build support   # reconstrói a imagem da CLI (api + age)
curl https://SEU_DOMINIO/healthz
docker compose run --rm support condo listar --por "Seu Nome"
```

Faça um dump antes (`docker compose exec backup backup.sh dump`). Os digests das imagens base são atualizados por checklist mensal (veja "Atualização das imagens" no `server/README.md`). O service worker do app tem `Cache-Control: no-cache`: o celular pega a versão nova na próxima abertura.

## O que este deploy NÃO protege (texto honesto, S19 e S20)

- **O servidor e quem o opera leem tudo.** Os dados (nomes, apartamentos, assinaturas, trilha) ficam em claro no Postgres para a API poder consultá-los. A auditoria (`audit_log`) protege contra erro e dá transparência; **não** protege contra operador mal-intencionado com acesso à VPS.
- **O volume do Postgres fica em claro no disco da VPS se o provedor não cifrar o disco.** Quem tiver acesso ao disco (provedor, snapshot, descarte) lê o banco. Pergunte ao provedor, prefira um plano com disco cifrado e trate snapshots do provedor como dados sensíveis. Só os **backups** são cifrados por nossa conta (age).
- **O age detecta corrupção, não falsificação.** Por isso o `.sha256` é assinado (item 5): sem isso, quem tivesse a chave pública (que é pública por natureza) poderia gravar um dump falso na cópia externa. Trate as chaves públicas do age como confidenciais.
- **A chave privada dos backups não está na VPS** (de propósito) e existe em 2 cópias offline. Perder as duas significa perder a capacidade de restaurar; comprometer uma delas significa que quem também tiver um dump (por exemplo, da cópia externa) o lê. Se uma cópia vazar, gere um par novo, troque `age-recipients.txt` e descarte os dumps antigos quando houver novos.
- **HSTS com `includeSubDomains`** vale para o domínio inteiro e fica no cache do navegador por 1 ano: para staging, use um domínio (ou subdomínio) em que nenhum outro subdomínio precise de HTTP puro.
- Os titulares (moradores e também os porteiros: nome, usuário, trilha) precisam do aviso de privacidade e o condomínio (controlador) do termo com você (operador). Plano de incidente e modelo do registro das operações (art. 37): `docs/operacao.md`.
