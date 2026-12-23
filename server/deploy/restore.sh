#!/bin/sh
# Restaura o banco de um dump do Postgres cifrado com age (S19).
#
#   sh restore.sh <arquivo.dump.age> --chave <chave-privada-age> [--sim] [--sem-copia-previa] [--sem-checksum]
#
# A chave privada NUNCA fica na VPS: traga uma das duas cópias offline, coloque num arquivo temporário fora do disco
# (ex.: /dev/shm/chave.txt, que é memória) só para esta execução e apague depois. Ela só entra no contêiner por stdin.
# O dump decifrado nunca é gravado: age -d | pg_restore, por pipe. O `age` vem da imagem do backup (contêiner descartável).
# Opções: --sim (não pergunta; para uso em script), --sem-copia-previa (não guarda um dump do banco atual antes),
#         --sem-checksum (aceita um dump sem o .sha256 ao lado; um .sha256 que não confere sempre para).
# Ordem: confere o SHA-256 -> confere que a chave decifra (tudo, sem gravar) -> para a API -> copia o banco atual, TAMBÉM cifrado
# com age -> pg_restore como portaria_owner, numa transação -> migrations -> sobe API e Caddy -> /healthz. Se qualquer passo
# depois do pg_restore falhar, o script avisa "NÃO suba a API".
set -eu
umask 077
orig_dir=$(pwd)
script_dir=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "uso: sh restore.sh <arquivo.dump.age> --chave <chave-privada-age> [--sim] [--sem-copia-previa] [--sem-checksum]" >&2
  exit 2
}

dump=
key=
sim=0
prev=1
checksum=1
want_key=0
for arg in "$@"; do
  if [ "$want_key" = 1 ]; then key=$arg; want_key=0; continue; fi
  case "$arg" in
    --chave) want_key=1 ;;
    --sim) sim=1 ;;
    --sem-copia-previa) prev=0 ;;
    --sem-checksum) checksum=0 ;;
    -*) usage ;;
    *) [ -z "$dump" ] || usage; dump=$arg ;;
  esac
done
[ -n "$dump" ] && [ -n "$key" ] && [ "$want_key" = 0 ] || usage
case "$dump" in
  *.dump.age) ;;
  *) echo "erro: o dump precisa ser um .dump.age (cifrado com age). Dump em claro não é aceito." >&2; exit 1 ;;
esac
[ -f "$key" ] && [ -r "$key" ] || { echo "erro: não consegui ler a chave $key" >&2; exit 1; }
grep -q '^AGE-SECRET-KEY-' "$key" || { echo "erro: $key não é uma chave privada do age (AGE-SECRET-KEY-...)" >&2; exit 1; }
[ -f "$dump" ] && [ -r "$dump" ] || { echo "erro: não consegui ler $dump" >&2; exit 1; }
# Caminhos absolutos, resolvidos antes do cd (podem ser relativos ao diretório de onde você chamou).
case "$dump" in
  /*) ;;
  *) dump="$orig_dir/$dump" ;;
esac
case "$key" in
  /*) ;;
  *) key="$orig_dir/$key" ;;
esac
case "$key" in
  "$script_dir"/*) echo "aviso: a chave está dentro de $script_dir (disco da VPS). Prefira /dev/shm e apague depois." >&2 ;;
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

# age na imagem do backup, em contêiner descartável, sem rede nem banco. O dump cifrado entra montado só para leitura; a chave
# privada entra por stdin e não é gravada em lugar nenhum. --user: o dono do arquivo no host (o operador que roda isto).
age_decrypt() {
  $compose run --rm --no-deps -T --user "$(id -u):$(id -g)" --entrypoint age -v "$dump:/entrada.age:ro" backup -d -i - /entrada.age <"$key"
}
# Cifra stdin para os destinatários do backup (só chaves públicas), para stdout.
age_encrypt() {
  $compose run --rm --no-deps -T --user "$(id -u):$(id -g)" --entrypoint age backup -R /age-recipients.txt
}

ask() { # ask <texto> <resposta esperada>
  [ "$sim" = 1 ] && return 0
  printf '%s ' "$1"
  read -r answer
  [ "$answer" = "$2" ]
}

pending=0
trap 'if [ "$pending" = 1 ]; then echo "ERRO: a restauração parou no meio. NÃO suba a API; confira o banco e rode de novo (sh restore.sh <dump>)." >&2; fi' EXIT

ask "Isto SUBSTITUI o banco atual pelo conteúdo de $dump. Digite 'restaurar':" restaurar || { echo "Cancelado." >&2; exit 1; }

# Confere ANTES de parar a API: a chave abre o dump e o arquivo está íntegro (o age autentica o conteúdo inteiro). Nada é gravado.
echo "== Conferindo a chave e o dump =="
age_decrypt >/dev/null || { echo "erro: a chave não decifra este dump (chave errada ou arquivo corrompido). Nada foi alterado." >&2; exit 1; }
echo "Chave e dump conferem."

# 1. API parada: ninguém escreve no banco durante a restauração.
echo "== Parando a API =="
$compose stop api
$compose up -d --wait db
pending=1

# 2. Cópia do banco atual (se existir), para poder voltar atrás. Cifrada com age (S19), nunca em claro. Fica 7 dias.
if [ "$prev" = 1 ]; then
  mkdir -p "$backups"
  chmod 0700 "$backups" 2>/dev/null || echo "aviso: não consegui deixar $backups em 0700" >&2
  find "$backups" -maxdepth 1 -name 'pre-restauracao-*' -mtime +7 -exec rm -f -- {} +
  before="$backups/pre-restauracao-$(date -u +%Y%m%d-%H%M%S).dump.age"
  failed="$before.falhou"
  # Sem pipefail no sh: se o pg_dump falhar, o marcador (sem dados) avisa.
  if { $compose exec -T db pg_dump -U postgres_admin -d portaria -Fc 2>/dev/null || : >"$failed"; } | age_encrypt >"$before" 2>/dev/null && [ ! -e "$failed" ] && [ -s "$before" ]; then
    (cd "$backups" && sha256sum "$(basename "$before")" >"$(basename "$before").sha256")
    echo "Cópia do banco atual (cifrada): $before (removida sozinha depois de 7 dias)"
  else
    rm -f "$before" "$failed"
    echo "aviso: não foi possível copiar o banco atual (vazio?). Seguindo." >&2
  fi
fi

# 3. pg_restore como portaria_owner (não superusuário), numa transação: se falhar, o banco atual fica como estava.
echo "== Restaurando o dump =="
# SC2016 é intencional: o $(cat ...) deve expandir DENTRO do container (a senha não passa pelo host nem pela linha de comando).
# O dump decifrado só existe no pipe. Se o age falhar no meio, o pg_restore recebe um dump truncado e a transação desfaz tudo.
agefail="$backups/.age-falhou-$$"
rm -f "$agefail"
# shellcheck disable=SC2016
{ age_decrypt || : >"$agefail"; } | $compose exec -T db sh -c 'PGPASSWORD=$(cat /run/secrets/owner_password) exec pg_restore -h 127.0.0.1 -U portaria_owner -d portaria --clean --if-exists --no-owner --exit-on-error --single-transaction'
[ ! -e "$agefail" ] || { rm -f "$agefail"; echo "erro: o age falhou no meio do dump." >&2; exit 1; }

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
