ARG NODE_VERSION=24.24.0
# Runtime base: Debian packages patched with the latest security updates
# (the upstream node image can lag behind trixie-security, e.g. libzstd1).
FROM node:${NODE_VERSION}-trixie-slim AS runtime
WORKDIR /app
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM runtime AS base
RUN npm install --global pnpm@12.28.0

# Production dependencies, installed per target platform because they include
# native addons.
FROM base AS prod-deps
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Check, test, and build once on the builder's own platform. The output is
# platform independent, and running this under QEMU takes over 10 minutes.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS build
WORKDIR /app
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@12.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

ARG APP_VERSION=""
ARG APP_BUILD_DATE=""
ARG APP_COMMIT_HASH=""
ARG APP_BRANCH=""
ARG APP_REPOSITORY=""
ARG APP_REPO_URL=""
ENV VITE_APP_VERSION=$APP_VERSION
ENV VITE_APP_BUILD_DATE=$APP_BUILD_DATE
ENV VITE_APP_COMMIT_HASH=$APP_COMMIT_HASH
ENV VITE_APP_BRANCH=$APP_BRANCH
ENV VITE_APP_REPOSITORY=$APP_REPOSITORY
ENV VITE_APP_REPO_URL=$APP_REPO_URL

COPY . .
RUN pnpm run check \
    && pnpm run test \
    && pnpm run build

# Shared runner, common to the regular and the rootless image. The app runs
# with plain node, so the package managers (npm, corepack, pnpm) and their
# bundled dependencies (e.g. glob) are removed to shrink the attack surface.
FROM runtime AS runner
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/lib/node_modules/pnpm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg
ARG APP_VERSION=""
ARG APP_BUILD_DATE=""
ARG APP_COMMIT_HASH=""
ARG APP_BRANCH=""
ARG APP_REPOSITORY=""
ARG APP_REPO_URL=""

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/assets ./assets
COPY --from=build /app/package.json ./
COPY docker/entrypoint.sh ./entrypoint.sh
RUN chmod +x entrypoint.sh && mkdir -p /data
# Tests only run on the builder's platform, so confirm the native addons load
# on this one.
RUN node -e "new (require('better-sqlite3'))(':memory:').close(); require('ssh2')"

ENV NODE_ENV=production
ENV LUDASH_DB_PATH=/data/dashboard.db
ENV LUDASH_APP_VERSION=$APP_VERSION
ENV LUDASH_APP_BRANCH=$APP_BRANCH
ENV LUDASH_APP_REPOSITORY=$APP_REPOSITORY
ENV LUDASH_APP_REPO_URL=$APP_REPO_URL
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3001/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "dist/server/index.js"]


# Rootless image (tags *-rootless). Starts as the unprivileged 'node' user
# (1000:1000) and never changes file ownership, so it needs no capabilities
# and meets the Kubernetes Pod Security Standards "restricted" profile. Mounted
# data directories must already be accessible to the container user (host
# chown, or fsGroup on Kubernetes). /data is group 0 writable so platforms that
# assign a random UID with GID 0 (OpenShift) can use the image's directory for
# named volumes.
FROM runner AS rootless
ENV LUDASH_IMAGE_VARIANT=rootless
RUN chown 1000:0 /data && chmod 0770 /data
USER 1000:1000


# Regular image, and the default target for plain `docker build` calls. It
# starts as root so the entrypoint can give the data directory to 'node' before
# it drops privileges with gosu; the app itself never runs as root. Security
# updates are applied in runtime.
FROM runner AS production
RUN apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/* \
    && gosu nobody true
