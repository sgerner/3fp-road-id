# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS npm_seed
LABEL org.3fp.service="web"
RUN mkdir -p /_cacache

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS npm_manifest
LABEL org.3fp.service="web"

WORKDIR /manifest

COPY package.json ./package.json.raw
RUN node -e 'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync("package.json.raw", "utf8")); const keep = new Set(["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"]); const scripts = {}; for (const key of Object.keys(pkg.scripts || {}).sort()) { if (keep.has(key)) scripts[key] = pkg.scripts[key]; } if (Object.keys(scripts).length > 0) { pkg.scripts = scripts; } else { delete pkg.scripts; } fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");'

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
LABEL org.3fp.service="web"

WORKDIR /app

COPY --from=npm_manifest /manifest/package.json ./package.json
COPY package-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm \
	--mount=type=bind,from=npm_seed,source=_cacache,target=/tmp/npm-seed,readonly \
	sh -c 'if [ -d /tmp/npm-seed ] && [ -n "$(ls -A /tmp/npm-seed)" ]; then mkdir -p /root/.npm/_cacache && cp -an /tmp/npm-seed/. /root/.npm/_cacache/; fi && npm ci --prefer-offline'

COPY package.json tsconfig.json vite.config.ts ./
COPY static ./static
COPY src ./src
COPY docs/3ftwiki ./docs/3ftwiki

ENV DEPLOY_TARGET=node
ENV NODE_ENV=production

# Invalidate the build layer when PUBLIC_* values in build.env change without busting npm ci.
ARG PUBLIC_ENV_SHA256=unknown
# Build-time values are mounted as a BuildKit secret and are not saved in a layer.
RUN --mount=type=secret,id=production_env,target=/app/.env,required=true npm run build
RUN npm prune --omit=dev --no-audit --no-fund && rm -rf node_modules/.vite && chmod -R a-w,a+rX ./docs/3ftwiki

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
LABEL org.3fp.service="web"

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY --from=build --chown=node:node /app/build ./build
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=root:root /app/docs/3ftwiki ./docs/3ftwiki

ARG GIT_COMMIT=unknown
ARG BUILD_CREATED=unknown
ARG MANIFEST_SHA256=unknown
LABEL org.opencontainers.image.source="https://github.com/sgerner/3fp-road-id"
LABEL org.opencontainers.image.revision="${GIT_COMMIT}"
LABEL org.opencontainers.image.created="${BUILD_CREATED}"
LABEL org.opencontainers.image.base.name="docker.io/library/node:24-bookworm-slim"
LABEL org.opencontainers.image.base.digest="sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f"
LABEL org.3fp.release.manifest_sha256="${MANIFEST_SHA256}"
# Exposed by /api/health as `revision` so production staleness can be checked.
ENV GIT_COMMIT=${GIT_COMMIT}

USER node

EXPOSE 3000

CMD ["node", "build/index.js"]
