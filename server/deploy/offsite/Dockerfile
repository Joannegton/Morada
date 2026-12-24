# Cópia externa opcional (S19): só rsync sobre ssh, para um destino que o operador escolhe. Não tem acesso ao banco nem à
# chave privada: envia arquivos que já estão cifrados com age. Base fixada por digest.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache rsync openssh-client && adduser -D -u 1000 offsite
COPY offsite.sh /usr/local/bin/offsite.sh
RUN chmod 0755 /usr/local/bin/offsite.sh
USER offsite
CMD ["offsite.sh", "loop"]
