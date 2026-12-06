# Base pinned by digest for reproducible builds. Tag documents intent;
# digest is authoritative. node:26-alpine as of 2026-07-02 — bump when updating.
FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma/
RUN npm ci

FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG APP_VERSION=dev
ARG GIT_SHA=
ENV NEXT_PUBLIC_APP_VERSION=$APP_VERSION
ENV NEXT_PUBLIC_GIT_SHA=$GIT_SHA
RUN npx prisma generate
RUN npm run build

# Standalone output omits the Prisma CLI, so `migrate deploy` can't run from the
# runner image. Install the CLI from the committed docker/prisma-cli lockfile
# (`npm ci`: every transitive dependency pinned and integrity-checked, incl. the
# schema-engine binary for musl) into an isolated dir with the schema, migrations
# and config beside it. Copied into the runner for the platform pre-deploy step.
# Versions and `overrides` must equal the root lockfile; the jest test
# src/__tests__/prismaCliLock.test.ts enforces that in CI.
FROM builder AS prisma-cli
WORKDIR /opt/prisma-cli
COPY docker/prisma-cli/package.json docker/prisma-cli/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && \
    cp -r /app/prisma ./prisma && cp /app/prisma.config.ts ./prisma.config.ts

FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Alpine's openssl runtime libs (libcrypto3/libssl3) pick up newly-published HIGH
# CVEs (e.g. CVE-2026-14456, OpenSSL unbounded-memory DoS: 3.5.7-r0 → fixed 3.5.8-r0)
# ahead of a base-image refresh, failing the Trivy gate. Upgrade just those packages
# so the build stays current without waiting on a new node:26-alpine digest. zlib + musl + musl-utils
# are included for CVE-2026-85091 / CVE-2026-107891; busybox for CVE-2026-140044 (1.37.0-r31 → r32).
RUN apk --no-cache upgrade libcrypto3 libssl3 zlib musl musl-utils busybox

# Strip bundled npm + corepack from the deployed image. Runtime is `node server.js`
# (Next.js standalone) and never invokes npm, but the base image's bundled npm ships
# undici, which picks up newly-published HIGH CVEs (e.g. CVE-2026-12151) and fails the
# Trivy gate. Removing the tooling drops the vuln surface without touching runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# App code stays root-owned (AUD-7-17): code execution in the app user cannot rewrite
# server.js. Only the Next.js cache dir is writable by the runtime user.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
RUN mkdir -p /app/.next/cache && chown nextjs:nodejs /app/.next/cache
# Migration CLI + migrations stay root-owned: the app user can run them but not alter them.
COPY --from=prisma-cli /opt/prisma-cli /opt/prisma-cli
COPY docker/migrate.sh /app/migrate.sh
COPY docker/entrypoint.sh /app/entrypoint.sh

USER nextjs
EXPOSE 3000

# Container-level liveness: hit /api/health with Node's built-in fetch so
# `docker run`/local debugging can detect a hung event loop without an external
# prober. Managed container hosts have their own ingress probe; this is complementary.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "/app/entrypoint.sh"]
