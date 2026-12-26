# Игра и сервер в одном образе. Папка с игрой передаётся в compose.yaml как additional_contexts
FROM node:24-slim AS game
WORKDIR /game
COPY --from=game-src package.json package-lock.json ./
RUN npm ci
COPY --from=game-src index.html vite.config.ts tailwind.config.js postcss.config.js tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY --from=game-src public ./public
COPY --from=game-src src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_FILE=/data/game.db STATIC_DIR=/app/game BACKUP_DIR=/backups
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY --from=game /game/dist ./game
RUN mkdir /data /backups && chown node:node /data /backups
USER node
EXPOSE 3000
CMD ["node", "src/index.ts"]
