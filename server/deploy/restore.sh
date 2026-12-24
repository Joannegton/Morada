#!/bin/sh
# Restaura o banco de um dump do Postgres cifrado com age (S19).
#
#   sh restore.sh <arquivo.dump.age> --chave <chave-privada-age> --assinantes <allowed_signers> [opções]
#   <dump decifrado> | sh restore.sh --stdin --sim                    (a chave fica no seu laptop; veja docs/deploy-vps.md)
#
# Rode como root/sudo (o dump e a pasta de backups são do uid 1000, modo 0700). O script confere isso ANTES de parar a API.
#
# A chave privada NUNCA fica na VPS: traga uma das duas cópias offline e coloque num arquivo em MEMÓRIA (tmpfs, ex.:
# /dev/shm/chave.txt) só para esta execução; apague depois. O script recusa uma chave em disco (salvo --aceito-disco). Mesmo em
# tmpfs ela passa pela memória da VPS e pelo stdin de um contêiner descartável: se a VPS estiver comprometida, a chave também
# está. O caminho mais forte é o --stdin: decifre no laptop (age -d -i chave dump.age) e mande o dump pelo ssh; a chave nunca
# chega à VPS (mas então a assinatura, o SHA-256 e a chave são conferidos por você, no laptop).
#
# O dump decifrado nunca é gravado: age -d | pg_restore, por pipe. O `age` roda na imagem do backup, em `docker run` descartável
# com log desligado (`--log-driver none`), sem rede, somente leitura e sem capabilities: a saída em claro do age não vai para o
# log do Docker.
#
# Opções: --sim (não pergunta; para uso em script), --sem-copia-previa (não guarda um dump do banco atual antes),
#         --sem-checksum (aceita um dump sem o .sha256), --sem-assinatura (aceita sem a assinatura do .sha256),
#         --aceito-disco (aceita a chave em disco), --stdin (dump decifrado no stdin; exige --sim).
# Ordem: confere a assinatura do .sha256 e o SHA-256 -> confere que a chave decifra tudo (sem gravar) -> confere que dá para gravar
# a cópia prévia -> para a API -> copia o banco atual, TAMBÉM cifrado com age (se falhar e o banco não estiver vazio: religa a API
# e aborta) -> pg_restore como portaria_owner, numa transação -> migrations -> privilégios canônicos (portaria_apply_grants) -> sobe API e Caddy -> /healthz. Se qualquer passo
# depois do pg_restore falhar, o script avisa "NÃO suba a API".
set -eu
umask 077
orig_dir=$(pwd)
script_dir=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "uso: sh restore.sh <arquivo.dump.age> --chave <chave-privada-age> --assinantes <arquivo> [--sim] [--sem-copia-previa] [--sem-checksum] [--sem-assinatura] [--aceito-disco]" >&2
  echo "     <dump decifrado> | sh restore.sh --stdin --sim [--sem-copia-previa]" >&2
  exit 2
}
die() {
  echo "erro: $*" >&2
  exit 1
}

dump=
key=
signers=
sim=0
prev=1
checksum=1
signature=1
disk_ok=0
from_stdin=0
want=
for arg in "$@"; do
  if [ -n "$want" ]; then
    case "$want" in
      key) key=$arg ;;
      signers) signers=$arg ;;
    esac
    want=
    continue
  fi
  case "$arg" in
    --chave) want=key ;;
    --assinantes) want=signers ;;
    --sim) sim=1 ;;
    --sem-copia-previa) prev=0 ;;
    --sem-checksum) checksum=0 ;;
    --sem-assinatura) signature=0 ;;
    --aceito-disco) disk_ok=1 ;;
    --stdin) from_stdin=1 ;;
    -*) usage ;;
    *) [ -z "$dump" ] || usage; dump=$arg ;;
  esac
done
[ -z "$want" ] || usage

abs() { # abs <caminho>: absoluto, resolvido antes do cd (pode ser relativo ao diretório de onde você chamou)
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$orig_dir" "$1" ;;
  esac
}

if [ "$from_stdin" = 1 ]; then
  [ -z "$dump" ] && [ -z "$key" ] || usage
  [ "$sim" = 1 ] || die "--stdin exige --sim (o stdin é o dump; não há como perguntar)"
else
  [ -n "$dump" ] && [ -n "$key" ] || usage
  case "$dump" in
    *.dump.age) ;;
    *) die "o dump precisa ser um .dump.age (cifrado com age). Dump em claro não é aceito." ;;
  esac
  [ -f "$dump" ] && [ -r "$dump" ] || die "não consegui ler $dump (rode com sudo? o dump é do uid 1000, modo 0600)"
  [ -f "$key" ] && [ -r "$key" ] || die "não consegui ler a chave $key"
  grep -q '^AGE-SECRET-KEY-' "$key" || die "$key não é uma chave privada do age (AGE-SECRET-KEY-...)"
  dump=$(abs "$dump")
  key=$(abs "$key")
  # A chave só em memória (tmpfs): em disco ela sobreviveria ao script (e a snapshots do provedor).
  fstype=$(stat -f -c %T "$key" 2>/dev/null || echo desconhecido)
  case "$fstype" in
    tmpfs | ramfs) ;;
    *)
      [ "$disk_ok" = 1 ] || die "a chave $key está em disco ($fstype). Copie para /dev/shm (memória) e aponte para lá, ou use --stdin, ou confirme com --aceito-disco."
      echo "aviso: chave em disco ($fstype); apague-a e os snapshots do provedor que a contenham." >&2
      ;;
  esac
  if [ "$signature" = 1 ]; then
    [ -n "$signers" ] || die "falta --assinantes <arquivo allowed_signers> (a chave pública de verificação, guardada FORA da VPS e da cópia externa). Sem assinatura: --sem-assinatura."
    [ -f "$signers" ] || die "não achei $signers"
    signers=$(abs "$signers")
  fi
fi
cd "$script_dir"

# Permissões: o dump guarda tudo o que o servidor guarda (nomes, apartamentos, hashes de senha): só o operador deve lê-lo.
if [ -n "$dump" ] && [ -n "$(find "$dump" -maxdepth 0 -perm /077)" ]; then
  echo "aviso: $dump tem permissões abertas (grupo/outros); o esperado é 0600 (chmod 600)" >&2
fi

# Valor do ambiente ou do .env (lido sem executá-lo, só caracteres seguros).
env_value() { # env_value <NOME> <padrão>
  v=$(eval "printf '%s' \"\${$1:-}\"")
  if [ -z "$v" ] && [ -f .env ]; then v=$(sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r'); fi
  v=${v:-$2}
  case "$v" in
    -*) die "$1 não pode começar com '-'" ;;
    *[!A-Za-z0-9_./-]*) die "$1 com caracteres fora de [A-Za-z0-9_./-]" ;;
  esac
  printf '%s' "$v"
}
backups=$(env_value BACKUP_DIR ./backups)
recipients=$(env_value AGE_RECIPIENTS_FILE ./age-recipients.txt)
case "$backups" in
  -*) die "BACKUP_DIR não pode começar com '-'" ;;
esac

# Autenticidade e integridade: o age detecta corrupção, mas NÃO falsificação (a chave pública é pública: quem a tem fabrica um
# arquivo válido). Quem garante é a assinatura do .sha256 (feita na VPS com uma chave de assinatura que não vai à cópia externa);
# o SHA-256 amarra o dump à assinatura. Tudo conferido antes de tocar em qualquer coisa.
if [ "$from_stdin" = 0 ]; then
  if [ "$signature" = 1 ]; then
    [ -f "$dump.sha256.sig" ] && [ -f "$dump.sha256" ] || die "faltam $dump.sha256 e $dump.sha256.sig. Se este dump é confiável, use --sem-assinatura."
    command -v ssh-keygen >/dev/null 2>&1 || die "ssh-keygen não instalado (pacote openssh-client)"
    ssh-keygen -Y verify -f "$signers" -I backup -n portaria-backup -s "$dump.sha256.sig" <"$dump.sha256" >/dev/null 2>&1 ||
      die "a assinatura de $dump.sha256 NÃO confere (arquivo adulterado ou chave de verificação errada). Nada foi alterado."
    echo "Assinatura do .sha256 confere."
  else
    echo "aviso: sem verificação de assinatura (--sem-assinatura): a autenticidade do dump não foi conferida." >&2
  fi
  if [ -f "$dump.sha256" ]; then
    want_sum=$(cut -d' ' -f1 "$dump.sha256" | tr -d '\r')
    got=$(sha256sum <"$dump" | cut -d' ' -f1)
    if [ -z "$want_sum" ] || [ "$want_sum" != "$got" ]; then die "o SHA-256 de $dump não confere. Nada foi alterado."; fi
    echo "SHA-256 do dump confere."
  elif [ "$checksum" = 1 ]; then
    die "não há $dump.sha256. Se este dump é confiável, repita com --sem-checksum."
  fi
fi

compose="docker compose -f docker-compose.yml"
backup_image=portaria-backup:local
docker_age="docker run --rm -i --log-driver none --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --entrypoint age"

# age na imagem do backup, em `docker run` descartável SEM log do Docker (a saída em claro não pode ir para /var/lib/docker),
# sem rede, somente leitura. O dump cifrado entra montado só para leitura; a chave privada entra por stdin e não é gravada em
# lugar nenhum. --user: o dono do dump (o do backup, uid 1000; sem capabilities o root não leria um 0600 de outro dono).
age_decrypt() {
  # shellcheck disable=SC2086
  $docker_age --user "$(stat -c %u:%g "$dump")" -v "$dump:/entrada.age:ro" "$backup_image" -d -i - /entrada.age <"$key"
}
# Cifra stdin para os destinatários do backup (só chaves públicas), para stdout. Mesmo isolamento.
age_encrypt() {
  # shellcheck disable=SC2086
  $docker_age --user 1000:1000 -v "$recipients:/age-recipients.txt:ro" "$backup_image" -R /age-recipients.txt
}
# Fonte do dump decifrado (só por pipe).
dump_stream() {
  if [ "$from_stdin" = 1 ]; then cat; else age_decrypt; fi
}

ask() { # ask <texto> <resposta esperada>
  [ "$sim" = 1 ] && return 0
  printf '%s ' "$1"
  read -r answer
  [ "$answer" = "$2" ]
}

pending=0
retry="sh restore.sh ${dump:-(dump pelo stdin)} --chave <chave> --assinantes <arquivo>"
on_exit() {
  if [ "$pending" = 1 ]; then echo "ERRO: a restauração parou no meio. NÃO suba a API; confira o banco e rode de novo ($retry)." >&2; fi
}
trap on_exit EXIT

if [ "$from_stdin" = 0 ]; then
  # A imagem do backup traz o age. Constrói se ainda não existir.
  docker image inspect "$backup_image" >/dev/null 2>&1 || $compose build backup
  # Confere ANTES de parar a API: a chave abre o dump e o arquivo está íntegro (o age autentica o conteúdo inteiro). Nada é gravado.
  echo "== Conferindo a chave e o dump =="
  age_decrypt >/dev/null || die "a chave não decifra este dump (chave errada ou arquivo corrompido). Nada foi alterado."
  echo "Chave e dump conferem."
else
  echo "aviso: --stdin: assinatura, SHA-256 e chave não foram conferidos aqui (confira no laptop antes de enviar)." >&2
fi

# Dá para gravar a cópia prévia? Conferido ANTES de parar a API (pasta de backups do uid 1000, 0700: rode com sudo).
if [ "$prev" = 1 ]; then
  mkdir -p "$backups" || die "não consegui criar $backups. Nada foi alterado."
  chmod 0700 "$backups" 2>/dev/null || echo "aviso: não consegui deixar $backups em 0700" >&2
  probe=$(mktemp "$backups/.sonda-XXXXXX") || die "não consigo gravar em $backups (rode com sudo?). Nada foi alterado. Para seguir sem a cópia prévia: --sem-copia-previa."
  rm -f "$probe"
  [ -f "$recipients" ] || die "não achei $recipients (as chaves públicas do age): sem ele não há como cifrar a cópia prévia. Nada foi alterado."
fi

if [ "$from_stdin" = 1 ]; then
  ask "Isto SUBSTITUI o banco atual pelo dump que vem no stdin. Digite 'restaurar':" restaurar
else
  ask "Isto SUBSTITUI o banco atual pelo conteúdo de $dump. Digite 'restaurar':" restaurar || { echo "Cancelado." >&2; exit 1; }
fi

# 1. API parada: ninguém escreve no banco durante a restauração.
echo "== Parando a API =="
$compose stop api
$compose up -d --wait db

# 2. Cópia do banco atual (se existir), para poder voltar atrás. Cifrada com age (S19), nunca em claro. Fica 7 dias.
# Falhou e o banco não está comprovadamente vazio: religa a API e aborta (sem cópia, o restore não tem volta).
db_empty() {
  n=$($compose exec -T db psql -U postgres_admin -d portaria -tA -c "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'" 2>/dev/null | tr -d ' \r') || return 1
  [ "$n" = 0 ]
}
if [ "$prev" = 1 ]; then
  find "$backups" -maxdepth 1 -name 'pre-restauracao-*' -mtime +7 -exec rm -f -- {} +
  before="$backups/pre-restauracao-$(date -u +%Y%m%d-%H%M%S).dump.age"
  failed="$before.falhou"
  # Sem pipefail no sh: se o pg_dump falhar, o marcador (sem dados) avisa.
  if { $compose exec -T db pg_dump -U postgres_admin -d portaria -Fc 2>/dev/null || : >"$failed"; } | age_encrypt >"$before" 2>/dev/null && [ ! -e "$failed" ] && [ -s "$before" ]; then
    (cd "$backups" && sha256sum "$(basename "$before")" >"$(basename "$before").sha256")
    echo "Cópia do banco atual (cifrada): $before (removida sozinha depois de 7 dias)"
  else
    rm -f "$before" "$failed"
    if db_empty; then
      echo "aviso: banco atual vazio; não há o que copiar. Seguindo." >&2
    else
      echo "erro: não consegui copiar o banco atual. Religando a API; nada foi alterado. Para restaurar mesmo assim: --sem-copia-previa." >&2
      $compose up -d --wait api || echo "aviso: a API não religou; rode: docker compose up -d api" >&2
      exit 1
    fi
  fi
fi
pending=1

# 3. pg_restore como portaria_owner (não superusuário), numa transação: se falhar, o banco atual fica como estava.
echo "== Restaurando o dump =="
# SC2016 é intencional: o $(cat ...) deve expandir DENTRO do container (a senha não passa pelo host nem pela linha de comando).
# O dump decifrado só existe no pipe. Se o age falhar no meio, o pg_restore recebe um dump truncado e a transação desfaz tudo.
agefail="$backups/.age-falhou-$$"
rm -f "$agefail"
# shellcheck disable=SC2016
{ dump_stream || : >"$agefail"; } | $compose exec -T db sh -c 'PGPASSWORD=$(cat /run/secrets/owner_password) exec pg_restore -h 127.0.0.1 -U portaria_owner -d portaria --clean --if-exists --no-owner --no-acl --exit-on-error --single-transaction'
[ ! -e "$agefail" ] || { rm -f "$agefail"; die "o age (ou o stdin) falhou no meio do dump."; }

# 4. Migrations (o dump pode ser de um esquema mais antigo).
echo "== Aplicando migrations =="
$compose run --rm --no-deps -T api-migrate

# 5. Privilégios canônicos. O pg_restore cria tudo como portaria_owner e (--no-acl) sem as ACLs do dump: os default privileges
# dariam à API leitura de `sessions` e `users.password_hash`, e as funções auth_* ficariam sem o dono BYPASSRLS. A função
# portaria_apply_grants() (migration 0011) refaz TODOS os REVOKE/GRANT e os donos. Com a API ainda parada: falhou, a API não sobe.
echo "== Aplicando os privilégios =="
# shellcheck disable=SC2016
$compose exec -T db sh -c 'PGPASSWORD=$(cat /run/secrets/owner_password) exec psql -h 127.0.0.1 -U portaria_owner -d portaria -v ON_ERROR_STOP=1 -q -c "SELECT portaria_apply_grants()"'
pending=0

# 6. Sobe API e Caddy (o backup segue o próprio ritmo) e espera o /healthz.
echo "== Subindo a API =="
$compose up -d --wait api caddy
if $compose exec -T api node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
  echo "OK: /healthz verde."
else
  die "/healthz não respondeu 200. Veja: docker compose logs api"
fi
