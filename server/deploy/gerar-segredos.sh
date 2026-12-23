#!/bin/sh
# Gera as senhas em deploy/secrets/ (32 caracteres, só A-Z a-z 0-9), cria os arquivos vazios opcionais da cópia externa do
# diário e o diretório de backups (0700). Não sobrescreve nada que já exista.
#
# Donos (num servidor Linux, rode com sudo ou como root para os chown valerem):
#   senhas        1000:70, modo 0640 (uid 1000 = `node` da API e usuário do backup; gid 70 = grupo `postgres` do container do banco,
#                 que lê as senhas no initdb). Em outro host, ajuste com chown.
#   chave SSH etc 1000, modo 0600 (o ssh exige chave só do dono).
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
  if [ -e "secrets/$nome" ]; then echo "secrets/$nome já existe, mantido"; continue; fi
  LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > "secrets/$nome"
  if [ "$(wc -c < "secrets/$nome" | tr -d ' ')" -ne 32 ]; then
    rm -f "secrets/$nome"
    echo "erro: não consegui gerar 32 caracteres para secrets/$nome (sem /dev/urandom?)" >&2
    exit 1
  fi
  adjust 640 1000:70 "secrets/$nome"
  echo "secrets/$nome criado"
done
# Só o profile "offsite" usa estes dois; vazios, o compose sobe do mesmo jeito.
for nome in backup_ssh_key backup_known_hosts; do
  if [ -e "secrets/$nome" ]; then echo "secrets/$nome já existe, mantido"; continue; fi
  : > "secrets/$nome"
  adjust 600 1000:1000 "secrets/$nome"
  echo "secrets/$nome criado (vazio)"
done
echo "backups/ pronto (0700)"
