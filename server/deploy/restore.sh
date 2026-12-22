#!/bin/sh
# Restaura o banco de um dump e reaplica o diário de segurança (docs/arquitetura-sync.md, 4.2).
#
#   sh restore.sh <dump> --diario-vivo   o volume do diário é o do servidor, intacto: reaplica o diário (condomínio a condomínio)
#   sh restore.sh <dump> --sem-diario    o diário veio de backup, ou não existe, ou está adulterado: revoga TUDO (reason=restore),
#                                        apaga o código de recuperação; cada condomínio precisa do código de recadastro
#
# Opções: --sim (não pergunta; para uso em script), --sem-copia-previa (não guarda um dump do banco atual antes),
#         --sem-checksum (aceita um dump sem o .sha256 ao lado; um .sha256 que não confere sempre para).
# Ordem: confere o dump (SHA-256) e o diário -> para a API -> confere o diário de novo -> grava a marca restore-pending
# (a API não sobe com ela) -> copia o banco atual -> pg_restore como portaria_owner, numa transação -> migrations ->
# restore-journal (API parada, com o lock do escritor; remove a marca) -> sobe API e Caddy -> /healthz.
# Se qualquer passo depois da marca falhar, a API continua bloqueada: o script avisa "NÃO suba a API".
# A lógica de reaplicação está em src/restore.ts (testada); este script só orquestra.
set -eu
umask 077
orig_dir=$(pwd)
script_dir=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "uso: sh restore.sh <arquivo.dump> (--diario-vivo | --sem-diario) [--sim] [--sem-copia-previa] [--sem-checksum]" >&2
  exit 2
}

dump=
mode=
sim=0
prev=1
checksum=1
for arg in "$@"; do
  case "$arg" in
    --diario-vivo) mode=journal ;;
    --sem-diario) mode=none ;;
    --sim) sim=1 ;;
    --sem-copia-previa) prev=0 ;;
    --sem-checksum) checksum=0 ;;
    -*) usage ;;
    *) [ -z "$dump" ] || usage; dump=$arg ;;
  esac
done
[ -n "$dump" ] && [ -n "$mode" ] || usage
[ -f "$dump" ] && [ -r "$dump" ] || { echo "erro: não consegui ler $dump" >&2; exit 1; }
# Caminho absoluto, resolvido antes do cd (o dump pode ser relativo ao diretório de onde você chamou).
case "$dump" in
  /*) ;;
  *) dump="$orig_dir/$dump" ;;
esac
cd "$script_dir"

# Permissões: o dump guarda metadados, hashes de token e o código de recuperação embrulhado: só o operador deve lê-lo.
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
cli() { $compose run --rm --no-deps -T api node src/cli.ts "$@"; }

ask() { # ask <texto> <resposta esperada>
  [ "$sim" = 1 ] && return 0
  printf '%s ' "$1"
  read -r answer
  [ "$answer" = "$2" ]
}

pending=0
trap 'if [ "$pending" = 1 ]; then echo "ERRO: a restauração parou no meio. NÃO suba a API (ela se recusa a subir com a marca restore-pending); rode restore-journal de novo (sh restore.sh <dump> ...)." >&2; fi' EXIT

# Confere a cadeia (só leitura). Quebrada: o padrão é parar; o operador pode seguir em modo sem diário.
check_chain() {
  status=0
  cli restore-journal --check || status=$?
  case "$status" in
    0) ;;
    3)
      echo "A cadeia do diário está quebrada (veja o último seq válido acima)."
      if [ "$sim" = 1 ]; then echo "com --sim a cadeia quebrada para a restauração; rode de novo com --sem-diario" >&2; exit 3; fi
      ask "Seguir em MODO SEM DIÁRIO (revoga todos os aparelhos)? Digite 'sem-diario':" sem-diario || { echo "Nada foi alterado." >&2; exit 3; }
      mode=none
      ;;
    4)
      echo "erro: não há arquivo de diário. Com --diario-vivo ele é obrigatório; use --sem-diario se ele realmente não existe mais. Nada foi alterado." >&2
      exit 4
      ;;
    *)
      echo "erro ao conferir o diário (código $status). Nada foi alterado." >&2
      exit "$status"
      ;;
  esac
}

# 1. Cadeia do diário, antes de qualquer pergunta.
if [ "$mode" = journal ]; then
  echo "== Conferindo o diário de segurança =="
  check_chain
fi

ask "Isto SUBSTITUI o banco atual pelo conteúdo de $dump (modo: $mode). Digite 'restaurar':" restaurar || { echo "Cancelado." >&2; exit 1; }

# 2. API parada: ninguém escreve no banco nem no diário durante a restauração.
echo "== Parando a API =="
$compose stop api
$compose up -d --wait db

# 3. De novo, com a API parada: um diário que ela ainda escrevia agora está estável.
if [ "$mode" = journal ]; then
  echo "== Conferindo o diário (API parada) =="
  check_chain
fi

# 4. Marca restore-pending: daqui até o restore-journal terminar, a API se recusa a subir.
cli restore-journal --mark-pending
pending=1

# 5. Cópia do banco atual (se existir), para poder voltar atrás. Fica 7 dias.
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

# 6. pg_restore como portaria_owner (não superusuário), numa transação: se falhar, o banco atual fica como estava.
echo "== Restaurando o dump =="
# SC2016 é intencional: o $(cat ...) deve expandir DENTRO do container (a senha não passa pelo host nem pela linha de comando).
# shellcheck disable=SC2016
$compose exec -T db sh -c 'PGPASSWORD=$(cat /run/secrets/owner_password) exec pg_restore -h 127.0.0.1 -U portaria_owner -d portaria --clean --if-exists --no-owner --exit-on-error --single-transaction' <"$dump"

# 7. Migrations (o dump pode ser de um esquema mais antigo) e reaplicação do diário.
echo "== Aplicando migrations =="
$compose run --rm --no-deps -T api-migrate
echo "== Reaplicando o diário (modo: $mode) =="
if [ "$mode" = journal ]; then
  cli restore-journal
else
  cli restore-journal --sem-diario
fi
pending=0

# 8. Sobe API e Caddy (o backup segue o próprio ritmo) e espera o /healthz.
echo "== Subindo a API =="
$compose up -d --wait api caddy
if $compose exec -T api node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
  echo "OK: /healthz verde."
else
  echo "erro: /healthz não respondeu 200. Veja: docker compose logs api" >&2
  exit 1
fi
if [ "$mode" = none ]; then
  echo "Modo sem diário: todos os aparelhos foram revogados. Para cada condomínio listado acima:"
  echo "  docker compose exec api node src/cli.ts reenroll <condoId>"
  echo "e entregue o código (vale 2 h) a quem opera a portaria."
fi
