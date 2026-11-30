# Align runtime with .nvmrc, CI, and esbuild --target=node20
FROM node:20-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

# 1. Prune the monorepo to only include payroll-worker and its workspace dependencies
FROM base AS builder
WORKDIR /app
RUN npm install -g turbo@2.9.16
COPY . .
RUN turbo prune @nexis/payroll-worker --docker

# 2. Install dependencies and bundle the worker
FROM base AS installer
WORKDIR /app
COPY --from=builder /app/out/json/ .
COPY --from=builder /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --frozen-lockfile

COPY --from=builder /app/out/full/ .
COPY --from=builder /app/tsconfig.base.json ./tsconfig.base.json
RUN pnpm turbo run build --filter=@nexis/payroll-worker...
RUN pnpm prune --prod

# 3. Minimal production runner
FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 express
USER express

COPY --from=installer --chown=express:nodejs /app/node_modules ./node_modules
COPY --from=installer --chown=express:nodejs /app/services/payroll-worker/node_modules ./services/payroll-worker/node_modules
COPY --from=installer --chown=express:nodejs /app/services/payroll-worker/dist ./services/payroll-worker/dist
COPY --from=installer --chown=express:nodejs /app/services/payroll-worker/package.json ./services/payroll-worker/package.json

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "services/payroll-worker/dist/index.js"]
