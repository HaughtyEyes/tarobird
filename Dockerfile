# Use the target platform in both stages for SQLite, PTY and other native modules.
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Prebuilt SQLite binaries can require a newer glibc than the runtime image.
RUN --mount=type=cache,target=/root/.npm npm_config_nodedir=/usr/local npm_config_build_from_source=true npm ci --no-audit --no-fund
COPY client/package.json client/package-lock.json client/
RUN --mount=type=cache,target=/root/.npm ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix client --no-audit --no-fund
COPY tsconfig.json tsconfig.app.json release-version.json ./
COPY scripts/ scripts/
COPY src/ src/
COPY deepseek-harness-plugin/ deepseek-harness-plugin/
RUN npm run build
COPY LICENSING.md LICENSE ./
COPY third-party/ third-party/
COPY assets/product/fonts/*-OFL.txt assets/product/fonts/
COPY integrations/ integrations/
COPY skills/scrapling/SKILL.md skills/scrapling/
COPY docs/integrations.md docs/search-mcp.md docs/
RUN node --input-type=module -e "import { copyIntegrationAssets } from './scripts/integration-assets.mjs'; await copyIntegrationAssets('.', '/bundled')"
COPY client/ client/
RUN npm run build --prefix client
RUN --mount=type=cache,target=/root/.npm npm prune --omit=dev --no-audit --no-fund --ignore-scripts \
    && node scripts/verify-sqlite-driver.mjs && node -e "require('node-pty')" \
    && chmod -R a+rX dist client/dist /bundled

FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client openssl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules node_modules/
COPY --from=build /app/dist dist/
COPY --from=build /app/client/dist client/dist/
COPY --from=build /bundled/ ./
COPY --chmod=644 package.json package-lock.json LICENSE LICENSING.md ./
COPY --chmod=644 deepseek-harness-plugin/LICENSE deepseek-harness-plugin/LICENSE
COPY --chmod=755 bin/tarobot.mjs bin/
COPY --chmod=755 deploy/docker/entrypoint.sh /usr/local/bin/
COPY --chmod=644 deploy/docker/*.mjs /app/deploy/docker/
RUN chmod 755 /app/deploy /app/deploy/docker /app/deepseek-harness-plugin \
    && ln -s /app/bin/tarobot.mjs /usr/local/bin/tarobird \
    && ln -s /app/bin/tarobot.mjs /usr/local/bin/tarobot
ENV NODE_ENV=production HOME=/home/node NPM_CONFIG_PREFIX=/home/node/.local \
    PATH="${PATH}:/home/node/.local/bin:/home/node/.opencode/bin:/home/node/.bun/bin"
USER node
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 CMD ["node", "/app/deploy/docker/health.mjs"]
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["run"]
