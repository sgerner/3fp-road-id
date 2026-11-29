# syntax=docker/dockerfile:1.7

FROM node:24-bookworm-slim AS build
LABEL org.3fp.service="web"

WORKDIR /app

COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY tsconfig.json vite.config.ts ./
COPY static ./static
COPY src ./src

ENV DEPLOY_TARGET=node
ENV NODE_ENV=production

# Build-time values are mounted as a BuildKit secret and are not saved in a layer.
RUN --mount=type=secret,id=production_env,target=/app/.env,required=true npm run build
RUN npm prune --omit=dev --no-audit --no-fund && rm -rf node_modules/.vite

FROM node:24-bookworm-slim AS runtime
LABEL org.3fp.service="web"

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY --from=build --chown=node:node /app/build ./build
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json

USER node

EXPOSE 3000

CMD ["node", "build/index.js"]
