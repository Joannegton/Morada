# Contexto de build: a RAIZ do repositório (docker build -f server/Dockerfile .), para alcançar shared/.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/src ./src
COPY server/migrations ./migrations
# Domínio compartilhado com o app. Em /shared para que "../../shared" a partir de /app/src resolva como no repositório.
COPY shared /shared
# Node 24 roda TypeScript direto (type stripping): sem passo de build.
# Diário de segurança (seção 4.2): volume próprio, diretório 0700, do usuário node.
RUN mkdir -m 0700 /journal && chown node:node /journal
USER node
EXPOSE 8080
CMD ["node", "src/index.ts"]
