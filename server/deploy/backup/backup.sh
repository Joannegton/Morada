#!/bin/sh
# Backup do Postgres. O dump cifrado com age, a cópia externa e a pré-restauração cifrada (S19) chegam no PR 3.
#
#   backup.sh loop    dump diário (BACKUP_HOUR); o serviço `backup` roda isto
#   backup.sh dump    um dump agora, com rotação
#   backup.sh health  sai com 0 se houve dump nas últimas 26 h
#
# Cada dump leva um .sha256 ao lado. Tudo é gravado com umask 077: diretórios 0700 e arquivos 0600. Rotação: 7 diários e 4 semanais
# (30 dias). Nunca imprime senha nem conteúdo.
set -eu
umask 077

BACKUP_DIR=${BACKUP_DIR:-/backups}
BACKUP_HOUR=${BACKUP_HOUR:-3}
KEEP_DAILY=${KEEP_DAILY:-7}
KEEP_WEEKLY=${KEEP_WEEKLY:-4}
PGHOST=${PGHOST:-db}
PGDATABASE=${PGDATABASE:-portaria}
PGUSER=${PGUSER:-portaria_backup}
PASSWORD_FILE=${BACKUP_PASSWORD_FILE:-/run/secrets/backup_password}
TMP_DIR=${TMPDIR:-/tmp}
OK_MARK=$TMP_DIR/ultimo-dump-ok

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Mantém só os $2 mais novos de "$1/$3-*.$4" (o carimbo no nome ordena por data), com o .sha256 de cada um.
rotate() {
  find "$1" -maxdepth 1 -type f -name "$3-*.$4" | sort -r | tail -n +$(($2 + 1)) | while read -r old; do
    rm -f -- "$old" "$old.sha256"
  done
}

prepare_dirs() {
  mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" || return 1
  chmod 0700 "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" || return 1
  # A raiz é o ponto de montagem do host: só o dono dela consegue mudar o modo. Sem isso, apenas avisa.
  chmod 0700 "$BACKUP_DIR" 2>/dev/null || log "aviso: não consegui deixar $BACKUP_DIR em 0700; corrija no host (chmod 700, dono uid 1000)"
  # Cópias prévias do restore.sh: ficam 7 dias.
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'pre-restauracao-*' -mtime +7 -exec rm -f -- {} + || return 1
  # Reforça 0600 nas cópias prévias (o restore.sh já grava com umask 077, mas uma cópia feita à mão ou por versão antiga pode estar aberta).
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'pre-restauracao-*' -exec chmod 0600 {} + || return 1
  # Sobras de um dump interrompido (queda no meio do pg_dump ou antes do mv).
  find "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" -maxdepth 1 -type f -name '*.tmp' -exec rm -f -- {} + || return 1
}

# Cada passo falha explicitamente (`|| return 1`): chamada dentro de `if`/`elif`, a função roda com `set -e` desligado,
# então um cp ou mv que falhe não pode passar batido e marcar o dump como ok.
do_dump() {
  prepare_dirs || { log "dump falhou (diretórios)"; return 1; }
  stamp=$(date -u +%Y%m%d-%H%M%S)
  dump="$BACKUP_DIR/daily/portaria-$stamp.dump"
  # .pgpass no tmpfs, 0600: a senha não vai para a linha de comando nem para o ambiente do pg_dump.
  pgpass="$TMP_DIR/.pgpass"
  printf '%s:5432:%s:%s:%s\n' "$PGHOST" "$PGDATABASE" "$PGUSER" "$(cat "$PASSWORD_FILE")" >"$pgpass" || { log "dump falhou (senha)"; return 1; }
  chmod 0600 "$pgpass" || return 1
  if ! PGPASSFILE=$pgpass pg_dump -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" -Fc -f "$dump.tmp"; then
    rm -f -- "$dump.tmp" "$pgpass"
    log "dump falhou"
    return 1
  fi
  rm -f -- "$pgpass"
  chmod 0600 "$dump.tmp" || return 1
  mv -- "$dump.tmp" "$dump" || { log "dump falhou (mv)"; return 1; }
  # SHA-256 ao lado (nome relativo): o restore.sh confere antes de apagar qualquer coisa.
  (cd "$BACKUP_DIR/daily" && sha256sum "portaria-$stamp.dump" >"portaria-$stamp.dump.sha256") || { log "dump falhou (sha256)"; return 1; }
  chmod 0600 "$dump.sha256" || return 1
  # Domingo (ISO 7): o dump também entra na série semanal.
  if [ "${BACKUP_DOW:-$(date -u +%u)}" = 7 ]; then
    cp -- "$dump" "$BACKUP_DIR/weekly/portaria-$stamp.dump" || return 1
    cp -- "$dump.sha256" "$BACKUP_DIR/weekly/portaria-$stamp.dump.sha256" || return 1
    chmod 0600 "$BACKUP_DIR/weekly/portaria-$stamp.dump" "$BACKUP_DIR/weekly/portaria-$stamp.dump.sha256" || return 1
  fi
  rotate "$BACKUP_DIR/daily" "$KEEP_DAILY" portaria dump
  rotate "$BACKUP_DIR/weekly" "$KEEP_WEEKLY" portaria dump
  touch "$OK_MARK" || return 1
  log "dump ok ($(wc -c <"$dump") bytes)"
}

recent_dump() { find "$BACKUP_DIR/daily" -maxdepth 1 -type f -name 'portaria-*.dump' -mmin "-$1" 2>/dev/null | grep -q .; }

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
