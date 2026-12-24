#!/bin/sh
# Roda uma única vez, na criação do volume do banco (docker-entrypoint-initdb.d).
# Para refazer: docker compose down -v (apaga os dados!).
# Falha (e a criação do volume aborta) se algum segredo estiver ausente ou vazio: nada de papel com senha vazia.
set -eu

read_secret() {
  [ -s "/run/secrets/$1" ] || { echo "segredo $1 ausente ou vazio (confira secrets/ e o dono dos arquivos)" >&2; exit 1; }
  cat "/run/secrets/$1"
}
owner_pw=$(read_secret owner_password)
app_pw=$(read_secret app_password)
backup_pw=$(read_secret backup_password)
maint_pw=$(read_secret maint_password)

psql -v ON_ERROR_STOP=1 \
  -v owner_pw="$owner_pw" \
  -v app_pw="$app_pw" \
  -v backup_pw="$backup_pw" \
  -v maint_pw="$maint_pw" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /roles.sql
