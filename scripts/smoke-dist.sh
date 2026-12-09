#!/usr/bin/env bash
# Boots the compiled server (packages/server/dist) with the deterministic
# simulated LLM provider and waits for /api/ready and /api/health. This catches
# ESM resolution, missing-file and native-module failures that vitest (which
# transforms TypeScript in-process) cannot see. Build first:
#   pnpm --dir packages/shared build && pnpm --dir packages/server build
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
port="${SMOKE_PORT:-18080}"
timeout_s="${SMOKE_TIMEOUT_SECONDS:-30}"
workdir="$(mktemp -d)"
log="$workdir/server.log"
server_pid=""

cleanup() {
  if [[ -n "$server_pid" ]] && kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$workdir"
}
trap cleanup EXIT

if [[ ! -f "$root/packages/server/dist/index.js" ]]; then
  echo "packages/server/dist/index.js is missing; build the server first" >&2
  exit 1
fi

cd "$root/packages/server"
PROMPTSHEON_HOST=127.0.0.1 \
PROMPTSHEON_PORT="$port" \
PROMPTSHEON_LLM_PROVIDER=simulated \
PROMPTSHEON_AUTH=false \
PROMPTSHEON_DB_PATH="$workdir/promptsheon.db" \
PROMPTSHEON_CAS_PATH="$workdir/cas" \
  node dist/index.js >"$log" 2>&1 &
server_pid=$!

base="http://127.0.0.1:$port"
for _ in $(seq 1 "$timeout_s"); do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo "server exited before becoming ready" >&2
    cat "$log" >&2
    exit 1
  fi
  if curl --fail --silent "$base/api/ready" >/dev/null; then
    curl --fail --silent --show-error "$base/api/health"
    echo
    echo "dist smoke passed"
    exit 0
  fi
  sleep 1
done

echo "server did not become ready within ${timeout_s}s" >&2
cat "$log" >&2
exit 1
