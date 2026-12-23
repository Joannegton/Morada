# Imagem do Caddy com o app (dist/) embutido. Contexto de build: a RAIZ do repositório
# (docker build -f server/deploy/caddy/Dockerfile .), para alcançar o app e shared/.
# Estágio 1: só compila o app (Vite). Nada deste estágio vai para a imagem final: sem node, sem dev-server, sem código-fonte.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force
COPY tsconfig.json tsconfig.node.json vite.config.ts index.html ./
COPY scripts/sync-origin.ts ./scripts/sync-origin.ts
COPY public ./public
COPY src ./src
COPY shared ./shared
# Sem VITE_SYNC_ORIGIN: o app não fala com ninguém além da própria origem (connect-src 'self').
RUN npx vite build && rm -f dist/_headers

# Estágio 2: Caddy como usuário comum (uid 1001), imagem base fixada por digest. /data e /config (certificados) pertencem ao
# 1001: o volume nomeado herda esse dono na primeira criação. As portas 80/443 vêm do sysctl do compose, sem capabilities.
FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
RUN mkdir -p /data/caddy /config/caddy && chown -R 1001:1001 /data /config
COPY --from=build /app/dist /srv
USER 1001:1001
