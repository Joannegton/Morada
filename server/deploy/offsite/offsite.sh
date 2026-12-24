#!/bin/sh
# Cópia externa (S19) dos dumps JÁ CIFRADOS (*.dump.age e .sha256) para um destino configurável, por rsync sobre ssh.
# Só envia: o contêiner monta /backups somente leitura e não tem a chave privada do age nem acesso ao banco.
#
#   offsite.sh loop   envia a cada OFFSITE_INTERVAL segundos (padrão 6 h)
#   offsite.sh once   envia agora
#
# BACKUP_OFFSITE_TARGET=usuario@destino:/caminho/ (obrigatório). Chave ssh e known_hosts em /run/secrets (host verificado de
# forma estrita). Sem --delete: a retenção do destino é dele (ex.: cron com find -mtime +45 -delete).
set -eu
umask 077

TARGET=${BACKUP_OFFSITE_TARGET:-}
KEY=${OFFSITE_SSH_KEY:-/run/secrets/backup_ssh_key}
KNOWN=${OFFSITE_KNOWN_HOSTS:-/run/secrets/backup_known_hosts}
SRC=${BACKUP_DIR:-/backups}

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

send() {
  [ -n "$TARGET" ] || { log "BACKUP_OFFSITE_TARGET vazio"; return 1; }
  [ -s "$KEY" ] && [ -s "$KNOWN" ] || { log "faltam secrets/backup_ssh_key e secrets/backup_known_hosts"; return 1; }
  # Só arquivos cifrados: nada de .tmp nem outra coisa que apareça no diretório.
  rsync -rt --chmod=F600,D700 \
    --include='daily/' --include='weekly/' --include='*.dump.age' --include='*.dump.age.sha256' --include='*.dump.age.sha256.sig' --exclude='*' \
    -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KNOWN" \
    "$SRC/" "$TARGET" || { log "cópia externa falhou"; return 1; }
  log "cópia externa ok"
}

case "${1:-}" in
  loop)
    while :; do
      send || true
      sleep "${OFFSITE_INTERVAL:-21600}"
    done
    ;;
  once) send ;;
  *)
    echo "uso: offsite.sh loop | once" >&2
    exit 2
    ;;
esac
