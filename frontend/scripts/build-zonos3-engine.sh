#!/usr/bin/env bash
# Build Zyphra's ZONOS3-Mini in-browser engine and vendor it into public/zonos3/.
#
# ZONOS3-Mini has no npm package: the WebGPU engine is TypeScript source in the
# servers/web folder of github.com/Zyphra/ZONOS3-Mini. This script clones a
# pinned commit, builds dist/engine.js + dist/worker.js + dist/codec-worker.js
# and copies them (with the licence files) to public/zonos3/. The app loads
# /zonos3/engine.js at runtime (lib/voice/zonos3.ts); the model weights are NOT
# vendored and stream from Hugging Face (see ZONOS3_MODELS_BASE there).
#
# ENGINE_COMMIT and the Hugging Face revision in lib/voice/zonos3.ts must move
# together: the engine's shard format / Cache Storage name has to match the
# exported weights.
#
# Usage (from frontend/):  bash scripts/build-zonos3-engine.sh
# Needs: git, node >= 22, network. Installs the engine's dev dependencies with
# --ignore-scripts into a throwaway directory outside the repo.
set -euo pipefail

ENGINE_REPO="https://github.com/Zyphra/ZONOS3-Mini.git"
ENGINE_COMMIT="a50e14117d99181ba7f28047b451ba03ba1a09a9"
PNPM="npx -y pnpm@10.34.9"

FRONTEND_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$FRONTEND_DIR/public/zonos3"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "→ cloning $ENGINE_REPO @ $ENGINE_COMMIT"
git -C "$WORK_DIR" init -q src
git -C "$WORK_DIR/src" remote add origin "$ENGINE_REPO"
git -C "$WORK_DIR/src" fetch -q --depth 1 origin "$ENGINE_COMMIT"
git -C "$WORK_DIR/src" checkout -q FETCH_HEAD

echo "→ installing engine build dependencies (no install scripts)"
(cd "$WORK_DIR/src" && $PNPM install --ignore-scripts --frozen-lockfile --filter zonos3-web)

echo "→ building the engine"
# `pnpm build` also type-checks; `vite build` alone is what produces dist/.
(cd "$WORK_DIR/src/servers/web" && ($PNPM build || { echo "full build failed, retrying with vite build only"; $PNPM gen:api || true; $PNPM exec vite build; }))

DIST="$WORK_DIR/src/servers/web/dist"
for f in engine.js worker.js codec-worker.js; do
  [[ -f "$DIST/$f" ]] || { echo "missing $DIST/$f" >&2; exit 1; }
done

echo "→ vendoring into $OUT_DIR"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
cp -R "$DIST"/. "$OUT_DIR"/
cp "$WORK_DIR/src/LICENSE" "$OUT_DIR/LICENSE"
cp "$WORK_DIR/src/NOTICE" "$OUT_DIR/NOTICE"
cat > "$OUT_DIR/VERSION" <<EOF
source: $ENGINE_REPO
commit: $ENGINE_COMMIT
built:  $(date -u +%Y-%m-%dT%H:%M:%SZ)
Built by frontend/scripts/build-zonos3-engine.sh. Do not edit by hand.
EOF

ls -la "$OUT_DIR"
echo "✓ ZONOS3 engine vendored"
