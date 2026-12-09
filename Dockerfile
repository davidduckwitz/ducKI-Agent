# DucKI agent as a Linux container: the Node server plus the web UI it serves itself.
#
# Generic on purpose - plain `docker run`, a NAS, or the Home Assistant add-on
# (apps/home-assistant, its own repository) which only layers its manifest on top of this image.
# Everything persistent lives below /data (override with DUCKI_DATA_DIR); see docker/start.mjs.
#
#   docker build -t ducki-agent .
#   docker run -p 3001:3001 -v ducki-data:/data ducki-agent
#
# The server has no login of its own: publish the port only on a trusted network (or behind a
# proxy that authenticates, like Home Assistant Ingress).

ARG NODE_VERSION=22

# ---------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true \
    # Browser and binaries come from the runtime image's apt packages, not from npm postinstalls.
    PUPPETEER_SKIP_DOWNLOAD=true YOUTUBE_DL_SKIP_DOWNLOAD=true
RUN apt-get update \
 # python-is-python3: yt-dlp-exec's preinstall checks for a `python` command.
 && apt-get install -y --no-install-recommends python3 python-is-python3 make g++ git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable
WORKDIR /src

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
RUN pnpm install --frozen-lockfile --filter "@ducki/server..." --filter "@ducki/web..."
RUN pnpm --filter "@ducki/server..." run build
# Relative asset URLs: the server adds a <base> per request, so the same build works at "/" and
# below a proxy prefix (Home Assistant Ingress) - apps/server/src/lib/web-ui.ts.
RUN pnpm --filter @ducki/web exec tsc -b && pnpm --filter @ducki/web exec vite build --base=./

# Runtime dependencies only, for the server and the workspace packages it imports.
RUN pnpm install --frozen-lockfile --prod --filter "@ducki/server..." --config.confirmModulesPurge=false
RUN set -e; mkdir -p /out/apps/web /out/apps/server; \
    cp -a node_modules package.json pnpm-workspace.yaml /out/; \
    cp -a apps/web/dist /out/apps/web/dist; \
    cd apps/server; cp -a package.json dist node_modules prompts skills /out/apps/server/; \
    if [ -d plugins ]; then cp -a plugins /out/apps/server/plugins-builtin; fi; \
    cd /src/packages; for pkg in */; do \
      mkdir -p "/out/packages/$pkg"; \
      cp -a "$pkg/package.json" "/out/packages/$pkg"; \
      for sub in dist node_modules; do [ -e "$pkg/$sub" ] && cp -a "$pkg/$sub" "/out/packages/$pkg"; done; \
    done; \
    rm -f /out/apps/server/plugins-builtin/.secret-key /out/apps/server/plugins-builtin/.state.json

# ---------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim
ARG WITH_CHROMIUM=true
ARG DUCKI_VERSION=dev
LABEL org.opencontainers.image.title="DucKI Agent" \
      org.opencontainers.image.source="https://github.com/davidduckwitz/ducKI-Agent" \
      org.opencontainers.image.version="${DUCKI_VERSION}"

# ffmpeg: video/audio tools. git/python3/curl: what the agent's shell and coding tools expect.
# chromium: the `browser` tool (skip with --build-arg WITH_CHROMIUM=false for a ~350MB smaller image).
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates curl git python3 ffmpeg fonts-dejavu-core \
 && if [ "$WITH_CHROMIUM" = "true" ]; then apt-get install -y --no-install-recommends chromium fonts-noto-color-emoji; fi \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /out /opt/ducki
COPY docker/start.mjs /opt/ducki/docker/start.mjs
RUN echo "${DUCKI_VERSION}" > /opt/ducki/BUILD_ID

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DUCKI_DATA_DIR=/data \
    DUCKI_CONTAINER=1
EXPOSE 3001
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/ducki/docker/start.mjs"]
