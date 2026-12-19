FROM ghcr.io/paperclipai/paperclip:2026.1214.0
COPY server-release.patch /tmp/paperclip-server-release.patch
RUN cd /app && git apply --no-index /tmp/paperclip-server-release.patch && \
    node_modules/esbuild/bin/esbuild packages/shared/src/environment-support.ts \
    --platform=node --format=esm --sourcemap --outfile=packages/shared/dist/environment-support.js && \
    cd /app/server && ../node_modules/esbuild/bin/esbuild \
    src/services/agent-environment-test.ts src/services/environment-execution-target.ts src/services/remote-workspaces.ts \
    src/services/agent-harness-verification.ts src/services/heartbeat/environment-selection.ts src/services/heartbeat/workspace-preparation.ts \
    src/services/environment-run-orchestrator.ts src/services/environment-runtime.ts src/services/execution-policy-bootstrap.ts src/services/warm-sandbox-expiry.ts \
    src/adapters/process/execute.ts src/adapters/process/test.ts src/adapters/registry.ts src/routes/agents.ts \
    --platform=node --format=esm --sourcemap --outbase=src --outdir=dist && \
    node scripts/bundle-runtime.mjs
