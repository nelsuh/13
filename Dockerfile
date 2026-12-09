# 13 — game page + tournament reminder server. Built on the Mac for linux/amd64,
# shipped to the Usion game host (see game-host-guide). Runs on a read-only root.
FROM node:22-alpine
ENV NODE_ENV=production
# Keeps the heap well inside the container limit (usion.game.json memory_mb: 160).
ENV NODE_OPTIONS=--max-old-space-size=96
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.html rules.js script.js style.css ./
COPY assets/sfx/ ./assets/sfx/
COPY assets/skins/night-steppe/*.webp ./assets/skins/night-steppe/
COPY assets/skins/felt-craft/*.webp ./assets/skins/felt-craft/
COPY assets/skins/neon-city/*.webp ./assets/skins/neon-city/
COPY assets/table/*.webp ./assets/table/
# The whole folder (tests are left out by .dockerignore): a list of files here
# missed server/schedule.mjs on 2026-11-28 and every deploy since crashed on start.
COPY server/ ./server/
USER node
EXPOSE 8080
CMD ["node", "server/index.mjs"]
