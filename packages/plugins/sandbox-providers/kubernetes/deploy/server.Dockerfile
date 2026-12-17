FROM ghcr.io/paperclipai/paperclip:2026.1214.0
COPY --chown=node:node agent-environment-test.ts /app/server/src/services/agent-environment-test.ts
COPY --chown=node:node process/ /app/server/src/adapters/process/
RUN cd /app/server && ../node_modules/esbuild/bin/esbuild \
    src/services/agent-environment-test.ts src/adapters/process/execute.ts src/adapters/process/test.ts \
    --platform=node --format=esm --sourcemap --outbase=src --outdir=dist && \
    node scripts/bundle-runtime.mjs
