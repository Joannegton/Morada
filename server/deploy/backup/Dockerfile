# Backup do Postgres (pg_dump) cifrado com age. Mesma versão do banco, imagem fixada por digest.
# `age` (pacote do Alpine, binário estático em Go, ~5 MB) entra SÓ nesta imagem: é a ferramenta que cifra o dump por pipe
# (S19) e a que o restore.sh usa, num contêiner descartável, para decifrar e para cifrar a cópia pré-restauração. A API e o
# Caddy não a têm. Sem rede em tempo de execução (rede backend interna).
FROM postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
RUN apk add --no-cache age && adduser -D -u 1000 backup
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
USER backup
CMD ["backup.sh", "loop"]
