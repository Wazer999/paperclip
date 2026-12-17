#!/bin/bash
# Run from a release checkout on Linux with pnpm dependencies installed.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(cd ../../../.. && pwd)
pnpm -C "$root" --filter @paperclipai/plugin-sdk build
npm install --ignore-scripts --no-package-lock --no-audit --no-fund vite
mkdir -p node_modules/@paperclipai deploy/bundle/dist
ln -sfn "$root/packages/plugins/sdk" node_modules/@paperclipai/plugin-sdk
node "$root/node_modules/typescript/bin/tsc" --noEmit
node "$root/node_modules/vitest/vitest.mjs" run --maxWorkers=2
node "$root/node_modules/esbuild/bin/esbuild" src/plugin.ts src/manifest.ts deploy/worker.mjs \
  --bundle --platform=node --format=esm --outdir=dist --outbase=. \
  --banner:js="import {createRequire as pcRequire} from 'node:module'; const require=pcRequire(import.meta.url);"
cp dist/src/manifest.js dist/deploy/worker.js deploy/bundle/dist/
cp package.json deploy/bundle/
cp dist/src/plugin.js deploy/
cp "$root/server/src/services/agent-environment-test.ts" deploy/
mkdir -p deploy/process
cp "$root/server/src/adapters/process/"{execute,test}.ts deploy/process/
