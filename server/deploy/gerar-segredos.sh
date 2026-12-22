#!/bin/sh
# Gera as três senhas em deploy/secrets/ (16+ caracteres, só A-Z a-z 0-9). Não sobrescreve as existentes.
set -e
cd "$(dirname "$0")"
umask 077
mkdir -p secrets
chmod 700 secrets
for nome in postgres_password owner_password app_password; do
  if [ -e "secrets/$nome" ]; then echo "secrets/$nome já existe, mantido"; continue; fi
  LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > "secrets/$nome"
  chmod 600 "secrets/$nome"
  echo "secrets/$nome criado"
done
