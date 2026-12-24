#!/bin/sh
# Restaura o banco de um dump do Postgres.
#
#   sh restore.sh <dump> [--sim] [--sem-copia-previa] [--sem-checksum]
#
# Opções: --sim (não pergunta; para uso em script), --sem-copia-previa (não guarda um dump do banco atual antes),
#         --sem-checksum (aceita um dump sem o .sha256 ao lado; um .sha256 que não confere sempre para).
# Ordem: confere o dump (SHA-256) -> para a API -> copia o banco atual -> pg_restore como portaria_owner, numa transação ->
# migrations -> sobe API e Caddy -> /healthz. Se qualquer passo depois do pg_restore falhar, o script avisa "NÃO suba a API".
# Provisório: dump cifrado com age, pré-restauração também cifrada e teste de restauração (S19) chegam no PR 3.
set -eu
umask 077
orig_dir=$(pwd)
script_dir=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "uso: sh restore.sh <arquivo.dump> [--sim] [--sem-copia-previa] [--sem-checksum]" >&2
  exit 2
}

dump=
sim=0
prev=1
checksum=1
for arg in "$@"; do
  case "$arg" in
    --sim) sim=1 ;;
    --sem-copia-previa) prev=0 ;;
    --sem-checksum) checksum=0 ;;
    -*) usage ;;
    *) [ -z "$dump" ] || usage; dump=$arg ;;
  esac
done
[ -n "$dump" ] || usage
[ -f "$dump" ] && [ -r "$dump" ] || { echo "erro: não consegui ler $dump" >&2; exit 1; }
# Caminho absoluto, resolvido antes do cd (o dump pode ser relativo ao diretório de onde você chamou).
case "$dump" in
  /*) ;;
  *) dump="$orig_dir/$dump" ;;
esac
cd "$script_dir"

# Permissões: o dump guarda tudo o que o servidor guarda (nomes, apartamentos, hashes de senha): só o operador deve lê-lo.
if [ -n "$(find "$dump" -maxdepth 0 -perm /077)" ]; then
  echo "aviso: $dump tem permissões abertas (grupo/outros); o esperado é 0600 (chmod 600)" >&2
fi

# Integridade do dump: o backup.sh grava o SHA-256 ao lado. Conferido antes de tocar em qualquer coisa.
if [ -f "$dump.sha256" ]; then
  want=$(cut -d' ' -f1 "$dump.sha256" | tr -d '\r')
  got=$(sha256sum <"$dump" | cut -d' ' -f1)
  if [ -z "$want" ] || [ "$want" != "$got" ]; then echo "erro: o SHA-256 de $dump não confere. Nada foi alterado." >&2; exit 1; fi
  echo "SHA-256 do dump confere."
elif [ "$checksum" = 1 ]; then
  echo "erro: não há $dump.sha256. Se este dump é confiável, repita com --sem-checksum." >&2
  exit 1
fi

# BACKUP_DIR do .env, lido sem executar o arquivo (só caracteres seguros).
backups=${BACKUP_DIR:-}
if [ -z "$backups" ] && [ -f .env ]; then
  backups=$(sed -n 's/^BACKUP_DIR=//p' .env | tail -n 1 | tr -d '\r')
fi
backups=${backups:-./backups}
case "$backups" in
  -*) echo "erro: BACKUP_DIR não pode começar com '-'" >&2; exit 1 ;;
  *[!A-Za-z0-9_./-]*) echo "erro: BACKUP_DIR com caracteres fora de [A-Za-z0-9_./-]" >&2; exit 1 ;;
esac

compose="docker compose -f docker-compose.yml"

ask() { # ask <texto> <resposta esperada>
  [ "$sim" = 1 ] && return 0
  printf '%s ' "$1"
  read -r answer
  [ "$answer" = "$2" ]
}

pending=0
trap 'if [ "$pending" = 1 ]; then echo "ERRO: a restauração parou no meio. NÃO suba a API; confira o banco e rode de novo (sh restore.sh <dump>)." >&2; fi' EXIT

ask "Isto SUBSTITUI o banco atual pelo conteúdo de $dump. Digite 'restaurar':" restaurar || { echo "Cancelado." >&2; exit 1; }

# 1. API parada: ninguém escreve no banco durante a restauração.
echo "== Parando a API =="
$compose stop api
$compose up -d --wait db
pending=1

# 2. Cópia do banco atual (se existir), para poder voltar atrás. Fica 7 dias.
if [ "$prev" = 1 ]; then
  mkdir -p "$backups"
  chmod 0700 "$backups" 2>/dev/null || echo "aviso: não consegui deixar $backups em 0700" >&2
  find "$backups" -maxdepth 1 -name 'pre-restauracao-*' -mtime +7 -exec rm -f -- {} +
  before="$backups/pre-restauracao-$(date -u +%Y%m%d-%H%M%S).dump"
  if $compose exec -T db pg_dump -U postgres_admin -d portaria -Fc >"$before" 2>/dev/null && [ -s "$before" ]; then
    (cd "$backups" && sha256sum "$(basename "$before")" >"$(basename "$before").sha256")
    echo "Cópia do banco atual: $before (removida sozinha depois de 7 dias)"
  else
    rm -f "$before"
    echo "aviso: não foi possível copiar o banco atual (vazio?). Seguindo." >&2
  fi
fi

# 3. pg_restore como portaria_owner (não superusuário), numa transação: se falhar, o banco atual fica como estava.
echo "== Restaurando o dump =="
# SC2016 é intencional: o $(cat ...) deve expandir DENTRO do container (a senha não passa pelo host nem pela linha de comando).
# shellcheck disable=SC2016
$compose exec -T db sh -c 'PGPASSWORD=$(cat /run/secrets/owner_password) exec pg_restore -h 127.0.0.1 -U portaria_owner -d portaria --clean --if-exists --no-owner --exit-on-error --single-transaction' <"$dump"

# 4. Migrations (o dump pode ser de um esquema mais antigo).
echo "== Aplicando migrations =="
$compose run --rm --no-deps -T api-migrate
pending=0

# 5. Sobe API e Caddy (o backup segue o próprio ritmo) e espera o /healthz.
echo "== Subindo a API =="
$compose up -d --wait api caddy
if $compose exec -T api node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
  echo "OK: /healthz verde."
else
  echo "erro: /healthz não respondeu 200. Veja: docker compose logs api" >&2
  exit 1
fi
