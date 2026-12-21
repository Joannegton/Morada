FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
# Node 24 roda TypeScript direto (type stripping): sem passo de build.
# Diário de segurança (seção 4.2): volume próprio, diretório 0700, do usuário node.
RUN mkdir -m 0700 /journal && chown node:node /journal
USER node
EXPOSE 8080
CMD ["node", "src/index.ts"]
