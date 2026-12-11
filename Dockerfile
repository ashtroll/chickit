# Chickit production image. Data (SQLite database + product photos) lives in
# the /data volume, never in the image, so rebuilding or replacing the
# container keeps every order.
#
#   docker build -t chickit .
#   docker run -d --name chickit --env-file .env -p 127.0.0.1:3000:3000 -v chickit-data:/data chickit
#
# Or use docker-compose.yml, which also adds optional off-site replication.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# better-sqlite3 and sharp ship prebuilt Linux binaries: no compiler needed.
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json .npmrc ./
COPY src ./src
COPY public ./public
COPY seed ./seed
COPY scripts ./scripts
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# node runs as PID 1 and handles SIGTERM itself (graceful shutdown in src/server.js).
CMD ["node", "src/server.js"]
