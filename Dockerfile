# ── Stage 1: run tests ────────────────────────────────────────────────────────
# Every stage runs on Node 22: vitest 5 needs ^22.12, and Node 20 stopped getting security fixes in April 2026.
FROM node:22-alpine AS test
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm ci
COPY server/ ./server/
RUN npm run test -w server && touch /app/test.ok

# ── Stage 2: build client ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-client
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm ci
COPY client/ ./client/
# GlitchTip DSN must be present at build time — Vite inlines import.meta.env
# into the bundle, so a runtime env var would arrive too late to have any effect.
ARG VITE_SENTRY_DSN
ENV VITE_SENTRY_DSN=${VITE_SENTRY_DSN}
ARG VITE_SENTRY_RELEASE
ENV VITE_SENTRY_RELEASE=${VITE_SENTRY_RELEASE}
# Sourcemap upload auth token is passed as a BuildKit secret (not ARG/ENV) so
# it never persists in an image layer or is visible via `docker history`. It
# is exported into the environment only for the duration of this RUN, where
# the Sentry Vite plugin (client/vite.config.ts) reads it to authenticate the
# upload, then deletes the local .map files afterward.
RUN --mount=type=secret,id=sentry_auth_token \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token 2>/dev/null)" npm run build -w client

# ── Stage 3: build server ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-server
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm ci
COPY server/ ./server/
RUN npm run build -w server

# ── Stage 4: production image ─────────────────────────────────────────────────
FROM node:22-alpine AS production
WORKDIR /app
COPY package.json package-lock.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm ci --omit=dev
COPY --from=test /app/test.ok /app/test.ok
COPY --from=build-server /app/server/dist ./server/dist
COPY server/src/db/migrations ./server/dist/db/migrations
COPY --from=build-client /app/client/dist ./client/dist
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server/dist/index.js"]
