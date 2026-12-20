# Build context is the repository root (see docker-compose.yml): the image also needs /samples.

FROM node:24-alpine AS deps
WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
RUN npm ci --no-audit --no-fund

# docker compose --profile test run --rm api-test
FROM deps AS test
COPY api/tsconfig.json api/vitest.config.ts ./
COPY api/src ./src
COPY api/test ./test
COPY contracts /app/contracts
COPY samples /app/samples
CMD ["sh", "-c", "npm run typecheck && npm test"]

FROM deps AS build
COPY api/tsconfig.json api/tsconfig.build.json ./
COPY api/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine AS runtime
ENV NODE_ENV=production PORT=4000 FILES_DIR=/data/files ASSETS_DIR=/app/api/assets SAMPLES_DIR=/app/samples
WORKDIR /app/api
COPY --from=build /app/api/node_modules ./node_modules
COPY --from=build /app/api/dist ./dist
COPY api/package.json ./
COPY api/assets ./assets
COPY samples /app/samples
# The file store is a volume; it must belong to the unprivileged user the service runs as.
RUN mkdir -p /data/files && chown -R node:node /data
USER node
EXPOSE 4000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 \
  CMD wget -q -O /dev/null http://127.0.0.1:4000/api/health || exit 1
CMD ["node", "dist/index.js"]
