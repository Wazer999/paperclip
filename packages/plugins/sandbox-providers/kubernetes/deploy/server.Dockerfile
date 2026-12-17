FROM ghcr.io/paperclipai/paperclip:2026.1214.0
COPY server-release.patch /tmp/paperclip-server-release.patch
RUN cd /app && git apply --no-index /tmp/paperclip-server-release.patch && \
    cd /app/server && ../node_modules/esbuild/bin/esbuild \
    src/services/agent-environment-test.ts src/adapters/process/execute.ts src/adapters/process/test.ts \
    --platform=node --format=esm --sourcemap --outbase=src --outdir=dist && \
    node scripts/bundle-runtime.mjs
