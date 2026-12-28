FROM node:24-alpine AS builder
WORKDIR /app

# Copy workspace manifests first for better layer caching
COPY package*.json ./
COPY apps/api/package*.json ./apps/api/
COPY packages/typescript-config/package*.json ./packages/typescript-config/
COPY packages/eslint-config/package*.json ./packages/eslint-config/
COPY packages/shared/package*.json ./packages/shared/

RUN --mount=type=cache,target=/root/.npm npm ci --no-audit

# Copy source and build
COPY packages/ ./packages/
COPY apps/api/ ./apps/api/

RUN npm run build --workspace=packages/shared
RUN npm run build --workspace=apps/api

FROM builder AS runtime-deps
# The root prepare hook installs Git hooks with dev-only Husky.
# Skip only that hook in this stage, retaining dependency install scripts.
RUN npm pkg delete scripts.prepare
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace=apps/api --workspace=packages/shared --no-audit

FROM node:24-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production

# Keep both npm resolution locations, including the workspace Express adapter.
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=runtime-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json

USER node
# Compile the dependency graph once in the final image with the runtime Node
# version and paths. Import modules only, without creating a Nest application.
ENV NODE_COMPILE_CACHE=/home/node/cvpilot-compile-cache
RUN node -e "require('./apps/api/dist/instrument');require('./apps/api/dist/app.module')" \
    && test -d "$NODE_COMPILE_CACHE"
EXPOSE 3001

CMD ["node", "apps/api/dist/main.js"]
