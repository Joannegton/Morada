# Backup do Postgres (pg_dump 17) cifrado com age e com o .sha256 assinado (ssh-keygen -Y sign). Imagem base fixada por digest.
# `age` (pacote do Alpine, binário estático em Go, ~5 MB) entra SÓ nesta imagem: é a ferramenta que cifra o dump por pipe
# (S19) e a que o restore.sh usa, num contêiner descartável, para decifrar e para cifrar a cópia pré-restauração. A API e o
# Caddy não a têm. Sem rede em tempo de execução (rede backend interna).
# Base Alpine (e não a imagem do postgres): a do postgres declara VOLUME e criaria um volume anônimo de dados a cada contêiner de
# backup. O cliente é o mesmo major do banco (17).
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache postgresql17-client age openssh-keygen && adduser -D -u 1000 backup
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
USER backup
CMD ["backup.sh", "loop"]
