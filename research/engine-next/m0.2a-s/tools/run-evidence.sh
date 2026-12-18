#!/usr/bin/env bash
# M0.2A-S — one-shot evidence run (local only; no CI, no deploy, no network beyond loopback).
# Usage (from anywhere): research/engine-next/m0.2a-s/tools/run-evidence.sh <out-dir outside repo> <three-build-dir>
#   <three-build-dir> must hold three@0.187.0 build/three.module.js and build/three.core.js
#   (e.g. `npm pack three@0.187.0 && tar xzf three-0.187.0.tgz` -> package/build).
set -u
OUT="${1:?out dir}"
THREE="${2:?three build dir}"
REPO="$(cd "$(dirname "$0")/../../../.." && pwd)"
mkdir -p "$OUT/logs"
cd "$REPO"
{
  echo "date_utc=$(date -u +%FT%TZ)"
  echo "head=$(git rev-parse HEAD)"
  echo "branch=$(git rev-parse --abbrev-ref HEAD)"
  echo "start_sha=545e7e015e2042404efa001a67f0ecf7fc495e74"
  echo "node=$(node --version)"
  echo "npm=$(npm --version)"
  echo "playwright=$(node -e "console.log(require('playwright/package.json').version)")"
  echo "three_module_sha256=$(sha256sum "$THREE/three.module.js" | cut -d' ' -f1)"
  echo "three_core_sha256=$(sha256sum "$THREE/three.core.js" | cut -d' ' -f1)"
  echo "--- git status --porcelain"
  git status --porcelain
  echo "--- files changed vs start sha (must all be under research/engine-next/m0.2a-s/)"
  git diff --name-status 545e7e015e2042404efa001a67f0ecf7fc495e74 HEAD
  git status --porcelain --untracked-files=all | sed 's/^/worktree: /'
} > "$OUT/logs/00-environment.txt" 2>&1

run() { # name, command...
  local name="$1"; shift
  echo "\$ $*" > "$OUT/logs/$name.log"
  ( "$@" ) >> "$OUT/logs/$name.log" 2>&1
  local code=$?
  echo "exit=$code" >> "$OUT/logs/$name.log"
  echo "$name exit=$code"
}

run 01-check-all npm run check:all
run 02-renderer-self-tests bash -c "cd research/engine-next/renderer && npm test"
# read-only run of the independent tests, command as given in research/engine-next/README.md
run 03-independent-verification-readonly bash -c "node --test research/engine-next/verification/renderer/*.mjs research/engine-next/verification/geometry/new-geometry.test.mjs"
run 04-m02as-node-tests node --test research/engine-next/m0.2a-s/tests/node/m02as.test.mjs
run 05-m02as-browser-suite node research/engine-next/m0.2a-s/tests/m02as-suite.mjs --out "$OUT" --three "$THREE"
{
  echo "--- isolation: no change outside research/engine-next/m0.2a-s/ (committed or in the worktree)"
  outside="$( (git diff --name-only 545e7e015e2042404efa001a67f0ecf7fc495e74 HEAD; git status --porcelain --untracked-files=all | cut -c4-) | grep -v '^research/engine-next/m0.2a-s/' || true)"
  if [ -z "$outside" ]; then echo "ISOLATION_OK"; else echo "ISOLATION_FAIL"; echo "$outside"; fi
  echo "--- baseline page and shared files byte-identical to the start sha"
  for f in games/supuli/index.html games/supuli/world.json src/core/sim.js src/core/rng.js src/render/sim-loader.js src/render/hud.js .github/workflows/check.yml; do
    if git diff --quiet 545e7e015e2042404efa001a67f0ecf7fc495e74 -- "$f" && git diff --quiet HEAD -- "$f"; then echo "UNCHANGED $f"; else echo "CHANGED $f"; fi
  done
  echo "--- research/engine-next/verification untouched"
  if git diff --quiet 545e7e015e2042404efa001a67f0ecf7fc495e74 -- research/engine-next/verification && [ -z "$(git status --porcelain -- research/engine-next/verification)" ]; then echo "VERIFICATION_UNCHANGED"; else echo "VERIFICATION_CHANGED"; fi
} > "$OUT/logs/06-isolation.txt" 2>&1
cat "$OUT/logs/06-isolation.txt"
