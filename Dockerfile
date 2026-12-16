FROM node:22-bookworm-slim AS builder
WORKDIR /app

# Build tools for native better-sqlite3 on both linux/amd64 and linux/arm64
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY applications ./applications
COPY apps ./apps

RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

RUN groupadd -r nicepro && useradd -r -g nicepro -m nicepro \
  && mkdir -p /data /data/files /data/backups \
  && chown -R nicepro:nicepro /data

COPY --from=builder --chown=nicepro:nicepro /app/package.json ./package.json
COPY --from=builder --chown=nicepro:nicepro /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder --chown=nicepro:nicepro /app/node_modules ./node_modules
COPY --from=builder --chown=nicepro:nicepro /app/packages ./packages
COPY --from=builder --chown=nicepro:nicepro /app/applications ./applications
COPY --from=builder --chown=nicepro:nicepro /app/apps ./apps

ENV NODE_ENV=production
ENV NICEPRO_CONFIG=/data/nicepro.deploy.json

VOLUME ["/data"]
EXPOSE 18888

USER nicepro

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:18888/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "apps/cli/dist/index.js"]
CMD ["serve", "--config", "/data/nicepro.deploy.json"]
