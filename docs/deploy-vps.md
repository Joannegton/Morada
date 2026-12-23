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

No laptop: `ssh-keygen -t ed25519-sk -C "portaria-suporte"` (a chave fica na YubiKey; é preciso tocá-la a cada login). Na VPS, como root, só uma vez:

```sh
adduser suporte && usermod -aG docker suporte
install -d -m 700 -o suporte -g suporte /home/suporte/.ssh
# cole a chave pública (.pub) em /home/suporte/.ssh/authorized_keys (modo 600, dono suporte)
```

Em `/etc/ssh/sshd_config` (confira que consegue entrar com `suporte` **antes** de reiniciar o sshd):

```
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
```

`systemctl restart ssh`. Depois: firewall só com 22, 80 e 443 (`ufw allow 22,80,443/tcp`, `ufw allow 443/udp`, `ufw enable`), atualizações automáticas de segurança (`unattended-upgrades`) e o laptop de suporte com disco cifrado. Quem está no grupo `docker` equivale a root: só você.

## 3. DNS

Registro `A` (e `AAAA`, se a VPS tiver IPv6 e você testou) do domínio apontando para o IP da VPS. O Caddy emite o certificado (Let's Encrypt) sozinho; as portas 80 e 443 precisam estar abertas. IPv6: veja o item "IPv6" do `server/README.md` antes de publicar o `AAAA`.

## 4. Código e configuração

```sh
git clone <repositório> portaria && cd portaria/server/deploy
sudo sh gerar-segredos.sh      # secrets/ (senhas de 32 caracteres) e backups/ (0700); com sudo para os chown valerem
cp env.example .env
```

Edite `.env`:

- `SITE_ADDRESS=portaria.seudominio.com.br`
- `APP_ORIGIN=https://portaria.seudominio.com.br` (a mesma origem, sem barra no final; a API recusa gravações de outra `Origin`)
- `TRUST_PROXY=caddy` e `TRUST_PROXY_FROM=172.29.41.0/24` (a sub-rede `proxy` do `docker-compose.yml`; troque as duas juntas se colidir com a sua rede). Sem isso a API não sobe (S4).
- `ACCESS_LOG=off` (S11: o registro de IP dos logins fica desligado até a confirmação jurídica sobre o art. 15 do Marco Civil).
- `AGE_RECIPIENTS_FILE=./age-recipients.txt` e, se for usar, `BACKUP_OFFSITE_TARGET`.

O Caddy repassa `X-Forwarded-For` (sempre sobrescrito) e `X-Client-Port`; a API só os lê de um socket dentro de `TRUST_PROXY_FROM`.

## 5. Chaves de backup (age), 2 cópias offline (S19)

Os dumps são **sempre cifrados**, por pipe, sem nenhum arquivo em claro no disco. Na VPS ficam só as chaves **públicas**; a **privada nunca fica na VPS**. Gere duas, no **laptop**, não na VPS:

```sh
age-keygen -o chave-portaria-A.txt     # imprime "Public key: age1..."
age-keygen -o chave-portaria-B.txt
```

1. Guarde **duas cópias offline da privada, fora da VPS**, em lugares separados (ex.: pendrive cifrado em casa e outro com outra pessoa de confiança ou cofre). Sem elas, **os backups não abrem**; com uma só, perder o pendrive é perder tudo. Teste abrir um dump com cada cópia (item 9).
2. Coloque as **duas chaves públicas** (`age1...`) em `age-recipients.txt`, uma por linha, na VPS (`server/deploy/age-recipients.txt`, modo 644). Qualquer das duas privadas abre o dump. O `backup.sh` **recusa** rodar com menos de 2 chaves ou se encontrar uma `AGE-SECRET-KEY` nesse arquivo.
3. Apague as privadas do laptop depois de copiá-las para os meios offline (ou deixe só no cofre de senhas cifrado).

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

A senha provisória aparece **uma vez** no terminal (vale 72 h; nunca vai para log). Entregue em mãos ou por canal privado; no primeiro acesso a pessoa cria a própria senha. Detalhes e outros comandos: `server/README.md`, "Suporte (CLI)".

## 9. Cron: expurgo diário e backup

O backup diário já roda sozinho no serviço `backup` (03:00 UTC; 7 diários + 4 semanais; `docker compose exec backup backup.sh dump` força um agora). O expurgo precisa de cron no host (`crontab -e` do usuário `suporte`):

```
15 4 * * * cd /home/suporte/portaria/server/deploy && docker compose run --rm -T support expurgar --por expurgo-diario >> /home/suporte/expurgo.log 2>&1
```

**Cópia externa (opcional, recomendada):** envia só os arquivos já cifrados (`.dump.age`) por rsync/ssh.

1. `ssh-keygen -t ed25519 -N '' -f secrets/backup_ssh_key` (dono uid 1000, modo 600).
2. No destino, restrinja a chave a escrita no diretório dos backups (`restrict,command="rrsync -wo /caminho"`).
3. `ssh-keyscan -t ed25519 destino > secrets/backup_known_hosts` (confira a impressão digital; o host é verificado de forma estrita).
4. `.env`: `BACKUP_OFFSITE_TARGET=usuario@destino:/caminho/`.
5. `docker compose --profile offsite up -d --build offsite`.

A retenção do destino é dele (ex.: cron lá com `find /caminho -name '*.dump.age*' -mtime +45 -delete`); proteja o destino contra sobrescrita (snapshots ou `chattr +i`). Como o arquivo já é cifrado, o destino não precisa ser confiável quanto ao sigilo. rclone não vem na imagem (superfície menor); se precisar dele, monte a sua própria cópia a partir de `backups/`.

## 10. Teste de restauração (faça agora e depois a cada trimestre)

Um backup que nunca passou por teste de restauração não é backup. Num **servidor de teste** (outra VPS, ou outro diretório com `COMPOSE_PROJECT_NAME=teste` e outro `SITE_ADDRESS`), com a stack no ar:

1. Traga o dump (`backups/daily/portaria-AAAAMMDD-HHMMSS.dump.age` e o `.sha256`) e **uma** das duas privadas, colocando a chave em memória: `install -m 600 /caminho/chave-portaria-A.txt /dev/shm/chave.txt`.
2. `sh restore.sh backups/daily/portaria-....dump.age --chave /dev/shm/chave.txt`
3. Confirme `OK: /healthz verde.` e entre com o síndico. Repita **com a outra chave** (A e B).
4. `shred -u /dev/shm/chave.txt` (ou `rm`: é memória).

O `restore.sh` confere o SHA-256, confere que a chave abre o dump (sem gravar nada), faz um dump **pré-restauração também cifrado** (`backups/pre-restauracao-*.dump.age`, 7 dias), para a API, restaura (`pg_restore` como `portaria_owner`, numa transação), aplica as migrations, sobe API e Caddy e espera o `/healthz`. O dump decifrado nunca vai para o disco. Se algo falhar depois do `pg_restore`, o script diz "NÃO suba a API". No CI, um teste gera chaves age de teste, faz o backup de um Postgres real e restaura num banco limpo conferindo os dados.

## 11. Atualização

```sh
cd portaria && git pull
cd server/deploy
docker compose up -d --build         # reconstrói api, support e caddy (app novo); aplica as migrations
curl https://SEU_DOMINIO/healthz
docker compose run --rm support condo listar --por "Seu Nome"
```

Faça um dump antes (`docker compose exec backup backup.sh dump`). Os digests das imagens base são atualizados por checklist mensal (veja "Atualização das imagens" no `server/README.md`). O service worker do app tem `Cache-Control: no-cache`: o celular pega a versão nova na próxima abertura.

## O que este deploy NÃO protege (texto honesto, S19 e S20)

- **O servidor e quem o opera leem tudo.** Os dados (nomes, apartamentos, assinaturas, trilha) ficam em claro no Postgres para a API poder consultá-los. A auditoria (`audit_log`) protege contra erro e dá transparência; **não** protege contra operador mal-intencionado com acesso à VPS.
- **O volume do Postgres fica em claro no disco da VPS se o provedor não cifrar o disco.** Quem tiver acesso ao disco (provedor, snapshot, descarte) lê o banco. Pergunte ao provedor, prefira um plano com disco cifrado e trate snapshots do provedor como dados sensíveis. Só os **backups** são cifrados por nossa conta (age).
- **A chave privada dos backups não está na VPS** (de propósito) e existe em 2 cópias offline. Perder as duas significa perder a capacidade de restaurar; comprometer uma delas significa que quem também tiver um dump (por exemplo, da cópia externa) o lê. Se uma cópia vazar, gere um par novo, troque `age-recipients.txt` e descarte os dumps antigos quando houver novos.
- Os titulares (moradores e também os porteiros: nome, usuário, trilha) precisam do aviso de privacidade e o condomínio (controlador) do termo com você (operador). Plano de incidente, registro das operações (art. 37) e o aviso final chegam com o PR 9; até lá, trate qualquer suspeita de vazamento como incidente e avise o síndico.
