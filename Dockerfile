# Production image for PISCONAUTA (Next.js 16 + Prisma + sharp), built by Coolify.
#
# Debian-based with openssl: Prisma's query engine needs it. The full node_modules go
# into the runtime image because `prisma migrate deploy` and `tsx prisma/seed.ts --base`
# run inside the container at start-up.

FROM node:22-slim AS base
# curl: Coolify runs its health check inside the container.
RUN apt-get update -y \
  && apt-get install -y --no-install-recommends openssl ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# --- dependencies (dev included: the build needs prisma, typescript, tsx) ---
FROM base AS deps
# package.json's postinstall runs `prisma generate`, which needs the schema.
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

# --- build ---
# NEXT_PUBLIC_* overrides are optional (defaults live in src/lib/site.ts) and inlined here.
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# --- runtime ---
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    STORAGE_DIR=/app/storage
COPY --from=build --chown=node:node /app ./
# Uploaded photos: mount a persistent volume on /app/storage.
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
EXPOSE 3000
# Migrations + base seed (both idempotent), then the server.
CMD ["npm", "run", "start:prod"]
