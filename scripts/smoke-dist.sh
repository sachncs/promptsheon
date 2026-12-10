#!/usr/bin/env bash
# Boots the compiled server (packages/server/dist) on the Anthropic provider,
# waits for /api/ready and /api/health, then has the server validate a Claude
# connection through its LLM router. Claude is a local replay endpoint
# answering from a recorded exchange, so the smoke needs no key and makes no
# network call. This catches ESM resolution, missing-file and native-module
# failures that vitest (which transforms TypeScript in-process) cannot see.
# Build first:
#   pnpm --dir packages/shared build && pnpm --dir packages/server build
# Re-record the exchange (local only, needs the key in .env):
#   PROMPTSHEON_CLAUDE_RECORD=1 bash scripts/smoke-dist.sh
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
port="${SMOKE_PORT:-18080}"
replay_port="${SMOKE_REPLAY_PORT:-18081}"
timeout_s="${SMOKE_TIMEOUT_SECONDS:-30}"
cassettes="$root/packages/server/test/claude-cassettes/smoke-dist"
model="claude-haiku-5-5"
workdir="$(mktemp -d)"
log="$workdir/server.log"
replay_log="$workdir/replay.log"
server_pid=""
replay_pid=""

stop() {
  if [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null; then
    kill "$1" 2>/dev/null || true
    wait "$1" 2>/dev/null || true
  fi
}

cleanup() {
  stop "$server_pid"
  stop "$replay_pid"
  rm -rf "$workdir"
}
trap cleanup EXIT

fail() {
  echo "$1" >&2
  for file in "$log" "$replay_log"; do
    [[ -f "$file" ]] && cat "$file" >&2
  done
  exit 1
}

if [[ ! -f "$root/packages/server/dist/index.js" ]]; then
  echo "packages/server/dist/index.js is missing; build the server first" >&2
  exit 1
fi

cd "$root/packages/server"
node --import tsx evals/claude-replay.ts --cassettes "$cassettes" --port "$replay_port" >"$replay_log" 2>&1 &
replay_pid=$!
replay_url="http://127.0.0.1:$replay_port"
for _ in $(seq 1 "$timeout_s"); do
  grep -q "claude replay listening" "$replay_log" 2>/dev/null && break
  kill -0 "$replay_pid" 2>/dev/null || fail "Claude replay endpoint exited before listening"
  sleep 1
done
grep -q "claude replay listening" "$replay_log" || fail "Claude replay endpoint did not start within ${timeout_s}s"

# No key reaches the server: env -u keeps an operator's real key out of the smoke.
env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY \
  PROMPTSHEON_HOST=127.0.0.1 \
  PROMPTSHEON_PORT="$port" \
  PROMPTSHEON_LLM_PROVIDER=anthropic \
  PROMPTSHEON_LLM_MODEL="$model" \
  ANTHROPIC_BASE_URL="$replay_url" \
  PROMPTSHEON_AUTH=false \
  PROMPTSHEON_DB_PATH="$workdir/promptsheon.db" \
  PROMPTSHEON_CAS_PATH="$workdir/cas" \
  node dist/index.js >"$log" 2>&1 &
server_pid=$!

base="http://127.0.0.1:$port"
ready=""
for _ in $(seq 1 "$timeout_s"); do
  kill -0 "$server_pid" 2>/dev/null || fail "server exited before becoming ready"
  if curl --fail --silent "$base/api/ready" >/dev/null; then
    ready="yes"
    break
  fi
  sleep 1
done
[[ -n "$ready" ]] || fail "server did not become ready within ${timeout_s}s"

curl --fail --silent --show-error "$base/api/health"
echo

# The replay endpoint accepts any key and never forwards it.
validation="$(curl --silent --show-error --request POST "$base/api/bootstrap/validate-llm" \
  --header 'content-type: application/json' \
  --data "{\"provider\":\"anthropic\",\"model\":\"$model\",\"apiKey\":\"replayed\"}")"
echo "$validation"
[[ "$validation" == *'"ok":true'* ]] || fail "the server could not validate its Claude connection"

echo "dist smoke passed"
