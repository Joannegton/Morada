# Backup do Postgres (pg_dump) e cópia do diário. Mesma versão do banco, imagem fixada por digest.
FROM postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
RUN apk add --no-cache rsync openssh-client-default \
 && adduser -D -u 1000 backup
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
USER backup
CMD ["backup.sh", "loop"]
