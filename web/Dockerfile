# Build context is the repository root (see docker-compose.yml).

FROM node:26-alpine AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# Type-checks, then bundles to /app/web/dist.
RUN npm run build

# docker compose --profile test run --rm web-test
FROM build AS test
CMD ["npm", "test"]

FROM nginx:1.30-alpine AS runtime
COPY web/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY web/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
