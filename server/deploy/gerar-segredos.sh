#!/bin/sh
# Gera as senhas em deploy/secrets/ (32 caracteres, só A-Z a-z 0-9) e o diretório de backups (0700). Não sobrescreve nada que já exista.
#
# Donos (num servidor Linux, rode com sudo ou como root para os chown valerem):
#   senhas        1000:70, modo 0640 (uid 1000 = `node` da API e usuário do backup; gid 70 = grupo `postgres` do container do banco,
#                 que lê as senhas no initdb). Em outro host, ajuste com chown.
#   backups/      1000, modo 0700.
set -e
cd "$(dirname "$0")"
umask 077
mkdir -p secrets backups

adjust() { # adjust <modo> <dono:grupo> <caminho>
  chmod "$1" "$3"
  chown "$2" "$3" 2>/dev/null || echo "aviso: não consegui 'chown $2 $3'; rode como root/sudo ou ajuste no host" >&2
}
adjust 750 1000:70 secrets
adjust 700 1000:1000 backups

for nome in postgres_password owner_password app_password backup_password maint_password; do
  if [ -e "secrets/$nome" ]; then adjust 640 1000:70 "secrets/$nome"; echo "secrets/$nome já existe, mantido"; continue; fi
  LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > "secrets/$nome"
  if [ "$(wc -c < "secrets/$nome" | tr -d ' ')" -ne 32 ]; then
    rm -f "secrets/$nome"
    echo "erro: não consegui gerar 32 caracteres para secrets/$nome (sem /dev/urandom?)" >&2
    exit 1
  fi
  adjust 640 1000:70 "secrets/$nome"
  echo "secrets/$nome criado"
done
# Chave de assinatura dos backups (S19): ssh-keygen -Y sign. A privada fica aqui (só o `backup` a lê); a pública
# (secrets/backup_sign_key.pub) deve ser guardada FORA da VPS e da cópia externa, é o que o restore.sh confere.
if [ ! -e secrets/backup_sign_key ]; then
  if command -v ssh-keygen >/dev/null 2>&1; then
    ssh-keygen -q -t ed25519 -N '' -C portaria-backup -f secrets/backup_sign_key
    adjust 600 1000:1000 secrets/backup_sign_key
    adjust 644 1000:1000 secrets/backup_sign_key.pub
    echo "secrets/backup_sign_key criado. GUARDE secrets/backup_sign_key.pub FORA da VPS (veja docs/deploy-vps.md)."
  else
    echo "erro: ssh-keygen não instalado (apt install openssh-client). Sem a chave de assinatura o backup não roda." >&2
    exit 1
  fi
else
  adjust 600 1000:1000 secrets/backup_sign_key
  echo "secrets/backup_sign_key já existe, mantido"
fi

# Chaves PÚBLICAS do age (2 ou mais): o arquivo precisa existir antes do `up`, senão o Docker cria um DIRETÓRIO no lugar.
if [ ! -e age-recipients.txt ]; then
  : > age-recipients.txt
  chmod 644 age-recipients.txt
  echo "age-recipients.txt criado VAZIO: coloque 2 chaves públicas age (age1...) antes do 'docker compose up' (veja docs/deploy-vps.md)." >&2
elif [ "$(grep -c '^age1' age-recipients.txt || true)" -lt 2 ]; then
  echo "aviso: age-recipients.txt tem menos de 2 chaves públicas; o backup vai recusar rodar." >&2
fi

# Arquivos do `offsite` (opcional): vazios por padrão, para o compose validar. Veja docs/deploy-vps.md.
for nome in backup_ssh_key backup_known_hosts; do
  if [ ! -e "secrets/$nome" ]; then : > "secrets/$nome"; adjust 600 1000:1000 "secrets/$nome"; echo "secrets/$nome criado (vazio; só para a cópia externa)"; fi
done
echo "backups/ pronto (0700)"
