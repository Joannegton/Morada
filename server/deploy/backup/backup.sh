#!/bin/sh
# Backup do Postgres, SEMPRE cifrado com age (S19): o pg_dump sai por pipe direto para o `age`, então nenhum byte do dump
# existe em claro em disco, em nenhum momento. Na VPS só ficam as chaves PÚBLICAS (AGE_RECIPIENTS_FILE, 2 ou mais:
# uma por cópia offline da chave privada); a privada nunca está aqui e só aparece no restore.sh, na hora de restaurar.
#
#   backup.sh loop    dump diário (BACKUP_HOUR); o serviço `backup` roda isto
#   backup.sh dump    um dump agora, com rotação
#   backup.sh health  sai com 0 se houve dump nas últimas 26 h
#
# Cada arquivo .dump.age leva um .sha256 ao lado (do arquivo já cifrado). Tudo é gravado com umask 077: diretórios 0700 e
# arquivos 0600. Rotação: 7 diários e 4 semanais (30 dias). Nunca imprime senha nem conteúdo.
set -eu
umask 077

BACKUP_DIR=${BACKUP_DIR:-/backups}
BACKUP_HOUR=${BACKUP_HOUR:-3}
KEEP_DAILY=${KEEP_DAILY:-7}
KEEP_WEEKLY=${KEEP_WEEKLY:-4}
PGHOST=${PGHOST:-db}
PGPORT=${PGPORT:-5432}
PGDATABASE=${PGDATABASE:-portaria}
PGUSER=${PGUSER:-portaria_backup}
PASSWORD_FILE=${BACKUP_PASSWORD_FILE:-/run/secrets/backup_password}
TMP_DIR=${TMPDIR:-/tmp}
OK_MARK=$TMP_DIR/ultimo-dump-ok
RECIPIENTS_FILE=${AGE_RECIPIENTS_FILE:-/age-recipients.txt}
SIGN_KEY=${BACKUP_SIGN_KEY:-/run/secrets/backup_sign_key}
LOCK_DIR=$TMP_DIR/backup.lock

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Mantém só os $2 mais novos de "$1/$3-*.$4" (o carimbo no nome ordena por data), com o .sha256 de cada um.
rotate() {
  find "$1" -maxdepth 1 -type f -name "$3-*.$4" | sort -r | tail -n +$(($2 + 1)) | while read -r old; do
    rm -f -- "$old" "$old.sha256" "$old.sha256.sig"
  done
}

prepare_dirs() {
  mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" || return 1
  chmod 0700 "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" || return 1
  # A raiz é o ponto de montagem do host: só o dono dela consegue mudar o modo. Sem isso, apenas avisa.
  chmod 0700 "$BACKUP_DIR" 2>/dev/null || log "aviso: não consegui deixar $BACKUP_DIR em 0700; corrija no host (chmod 700, dono uid 1000)"
  # Cópias prévias (cifradas) do restore.sh: ficam 7 dias.
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'pre-restauracao-*' -mtime +7 -exec rm -f -- {} + || return 1
  # Reforça 0600 nas cópias prévias (o restore.sh já grava com umask 077, mas uma cópia feita à mão ou por versão antiga pode estar aberta).
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'pre-restauracao-*' -exec chmod 0600 {} + || return 1
  # Sobras de um dump interrompido (queda no meio do pg_dump ou antes do mv). Só as com mais de 1 h: um .tmp mais novo pode ser de
  # um dump em andamento (o lock em do_dump já impede dois ao mesmo tempo; isto é cinto e suspensório).
  find "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" -maxdepth 1 -type f -name '*.tmp' -mmin +60 -exec rm -f -- {} + || return 1
}

# S19: só chaves públicas e pelo menos duas (as duas cópias offline da privada). Recusa uma chave privada colada por engano.
check_recipients() {
  [ -f "$RECIPIENTS_FILE" ] || { log "dump falhou: $RECIPIENTS_FILE não existe (veja o guia de deploy: chaves age)"; return 1; }
  if grep -q 'AGE-SECRET-KEY' "$RECIPIENTS_FILE"; then log "dump falhou: há uma chave PRIVADA em $RECIPIENTS_FILE; tire-a daqui"; return 1; fi
  # Chaves DISTINTAS: a mesma chave duas vezes não é "duas cópias".
  n=$(grep '^age1' "$RECIPIENTS_FILE" | sort -u | wc -l | tr -d ' ')
  [ "$n" -ge 2 ] || { log "dump falhou: $RECIPIENTS_FILE precisa de 2 ou mais chaves públicas (age1...); achei $n"; return 1; }
}

# S19: o .sha256 é assinado (ssh-keygen -Y sign, sem dependência nova) com uma chave que fica na VPS e NÃO vai à cópia externa;
# o restore.sh confere com a chave pública, guardada fora. O age detecta corrupção, mas não falsificação: a chave pública do age
# é pública, e quem a tem fabrica um arquivo que decifra. A assinatura é o que impede um destino comprometido de trocar o dump.
sign_sha() { # sign_sha <diretório> <nome do .sha256>
  [ -s "$SIGN_KEY" ] || { log "dump falhou: falta a chave de assinatura $SIGN_KEY (gerar-segredos.sh)"; return 1; }
  (cd "$1" && rm -f -- "$2.sig" && ssh-keygen -Y sign -q -f "$SIGN_KEY" -n portaria-backup "$2") || { log "dump falhou (assinatura)"; return 1; }
  chmod 0600 "$1/$2.sig" || return 1
}

# Cada passo falha explicitamente (`|| return 1`): chamada dentro de `if`/`elif`, a função roda com `set -e` desligado,
# então um cp ou mv que falhe não pode passar batido e marcar o dump como ok.
do_dump_locked() {
  prepare_dirs || { log "dump falhou (diretórios)"; return 1; }
  check_recipients || return 1
  stamp=$(date -u +%Y%m%d-%H%M%S)
  name="portaria-$stamp.dump.age"
  dump="$BACKUP_DIR/daily/$name"
  # .pgpass no tmpfs, 0600: a senha não vai para a linha de comando nem para o ambiente do pg_dump.
  pgpass="$TMP_DIR/.pgpass"
  printf '%s:%s:%s:%s:%s\n' "$PGHOST" "$PGPORT" "$PGDATABASE" "$PGUSER" "$(cat "$PASSWORD_FILE")" >"$pgpass" || { log "dump falhou (senha)"; return 1; }
  chmod 0600 "$pgpass" || return 1
  # pg_dump | age: sem pipefail no sh, o fracasso do pg_dump vai para um marcador (sem dados) e o do age vem no status do pipe.
  failed="$TMP_DIR/dump-falhou"
  rm -f -- "$failed"
  if ! { PGPASSFILE=$pgpass pg_dump -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -Fc || : >"$failed"; } | age -R "$RECIPIENTS_FILE" -o "$dump.tmp"; then
    rm -f -- "$dump.tmp" "$pgpass" "$failed"
    log "dump falhou (age)"
    return 1
  fi
  rm -f -- "$pgpass"
  if [ -e "$failed" ]; then
    rm -f -- "$dump.tmp" "$failed"
    log "dump falhou (pg_dump)"
    return 1
  fi
  chmod 0600 "$dump.tmp" || return 1
  mv -- "$dump.tmp" "$dump" || { log "dump falhou (mv)"; return 1; }
  # SHA-256 ao lado (nome relativo, do arquivo cifrado): o restore.sh confere antes de apagar qualquer coisa.
  (cd "$BACKUP_DIR/daily" && sha256sum "$name" >"$name.sha256") || { log "dump falhou (sha256)"; return 1; }
  chmod 0600 "$dump.sha256" || return 1
  if ! sign_sha "$BACKUP_DIR/daily" "$name.sha256"; then
    rm -f -- "$dump" "$dump.sha256" "$dump.sha256.sig"
    return 1
  fi
  # Domingo (ISO 7): o dump também entra na série semanal.
  if [ "${BACKUP_DOW:-$(date -u +%u)}" = 7 ]; then
    cp -- "$dump" "$BACKUP_DIR/weekly/$name" || return 1
    cp -- "$dump.sha256" "$dump.sha256.sig" "$BACKUP_DIR/weekly/" || return 1
    chmod 0600 "$BACKUP_DIR/weekly/$name" "$BACKUP_DIR/weekly/$name.sha256" "$BACKUP_DIR/weekly/$name.sha256.sig" || return 1
  fi
  rotate "$BACKUP_DIR/daily" "$KEEP_DAILY" portaria dump.age
  rotate "$BACKUP_DIR/weekly" "$KEEP_WEEKLY" portaria dump.age
  touch "$OK_MARK" || return 1
  log "dump ok ($(wc -c <"$dump") bytes)"
}

# Um dump por vez (o loop e um `exec backup.sh dump` à mão dividem o /tmp do contêiner).
do_dump() {
  mkdir "$LOCK_DIR" 2>/dev/null || { log "outro dump em andamento; nada feito"; return 1; }
  rc=0
  do_dump_locked || rc=$?
  rmdir "$LOCK_DIR" 2>/dev/null || true
  return $rc
}

recent_dump() { find "$BACKUP_DIR/daily" -maxdepth 1 -type f -name 'portaria-*.dump.age' -mmin "-$1" 2>/dev/null | grep -q .; }

case "${1:-}" in
  loop)
    last_day=
    if recent_dump 1560; then touch "$OK_MARK"; fi
    while :; do
      today=$(date -u +%Y%m%d)
      hour=$(date -u +%H)
      if [ "$last_day" != "$today" ] && { [ "$hour" -ge "$BACKUP_HOUR" ] || ! recent_dump 1440; }; then
        if recent_dump 1380; then touch "$OK_MARK"; last_day=$today; elif do_dump; then last_day=$today; fi
      fi
      sleep 3600
    done
    ;;
  dump) do_dump ;;
  health) [ -f "$OK_MARK" ] && [ -z "$(find "$OK_MARK" -mmin +1560)" ] ;;
  *)
    echo "uso: backup.sh loop | dump | health" >&2
    exit 2
    ;;
esac
