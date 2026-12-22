FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
# Node 24 roda TypeScript direto (type stripping): sem passo de build.
USER node
EXPOSE 8080
CMD ["node", "src/index.ts"]
