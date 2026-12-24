#!/usr/bin/env bash
# Runs the CI checks, then a live smoke test, against throwaway local state.
set -euo pipefail
cd "$(dirname "$0")/../../.."

quick=false
[ "${1:-}" = "--quick" ] && quick=true

DB=railswitch_verify
REDIS_DB=9
export PORT=3999 NODE_ENV=test
export DATABASE_URL="postgres://railswitch:railswitch_dev@localhost:5432/$DB"
export REDIS_URL="redis://localhost:6379/$REDIS_DB"
# Exported values win over .env, so real credentials there are never used.
export NOMBA_CLIENT_ID= NOMBA_CLIENT_SECRET= NOMBA_ACCOUNT_ID= GEMINI_API_KEY=
export WHATSAPP_ACCESS_TOKEN= RESEND_API_KEY=
export NOMBA_WEBHOOK_SECRET=verify-only-secret

work=$(mktemp -d)
server=
psql_admin() { docker compose exec -T postgres psql -q -U railswitch -d postgres "$@"; }
cleanup() {
  status=$?
  set +e
  [ -n "$server" ] && kill "$server" 2>/dev/null && wait "$server" 2>/dev/null
  if [ "$status" -ne 0 ] && [ -f "$work/engine.log" ]; then
    echo "--- engine log (last 40 lines)"; tail -40 "$work/engine.log"
  fi
  psql_admin -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
  docker compose exec -T redis redis-cli -n "$REDIS_DB" flushdb >/dev/null 2>&1 || true
  rm -rf "$work"
  [ "$status" -eq 0 ] && echo "VERIFY PASSED" || echo "VERIFY FAILED"
  exit "$status"
}

docker info >/dev/null 2>&1 || { echo "Docker is not running"; exit 1; }
if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then echo "Port $PORT is in use"; exit 1; fi
trap cleanup EXIT

step() { echo "==> $*"; }
step "databases"
docker compose up -d --wait >/dev/null 2>&1
psql_admin -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" -c "CREATE DATABASE $DB" 2>/dev/null
npx drizzle-kit migrate >"$work/migrate.log" 2>&1 || { tail -20 "$work/migrate.log"; exit 1; }

# These don't depend on each other, so they run together.
names=(typecheck lint); pids=()
npm run -s typecheck >"$work/typecheck.log" 2>&1 & pids+=($!)
npm run -s lint >"$work/lint.log" 2>&1 & pids+=($!)
if ! $quick; then
  names+=(tests build)
  npm test >"$work/tests.log" 2>&1 & pids+=($!)
  npx tsc --outDir "$work/dist" >"$work/build.log" 2>&1 & pids+=($!)
fi
step "${names[*]}"
failed=false
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then echo "  ok    ${names[$i]}"
  else echo "  FAIL  ${names[$i]}"; tail -60 "$work/${names[$i]}.log"; failed=true; fi
done
[ -f "$work/tests.log" ] && grep -E "^ +(Test Files|Tests) " "$work/tests.log"
if $failed; then exit 1; fi

step "smoke test"
npx tsx scripts/seed-voice-demo.ts --env-out "$work/seed.env" \
  --webhook-url http://127.0.0.1:9/ --railswitch-url "http://localhost:$PORT" >/dev/null
node --import tsx src/index.ts >"$work/engine.log" 2>&1 & server=$!
node --env-file="$work/seed.env" .claude/skills/verify/smoke.mjs
