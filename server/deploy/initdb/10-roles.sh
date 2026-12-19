#!/bin/sh
# Roda uma única vez, na criação do volume do banco (docker-entrypoint-initdb.d).
# Para refazer: docker compose down -v (apaga os dados!).
psql -v ON_ERROR_STOP=1 \
  -v owner_pw="$(cat /run/secrets/owner_password)" \
  -v app_pw="$(cat /run/secrets/app_password)" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /roles.sql
