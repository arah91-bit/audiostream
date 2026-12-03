#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
project="audiostream-smoke-$$"
compose=(docker compose --project-name "$project" --file compose.yaml)
version=$(node -p 'require("./package.json").version')
export AUDIOSTREAM_PORT=0

cleanup() {
  "${compose[@]}" down --volumes --timeout 2 >/dev/null
}
trap cleanup EXIT

"${compose[@]}" up --detach --pull never
address=$("${compose[@]}" port audiostream 5058)
base_url="http://127.0.0.1:${address##*:}"
for attempt in {1..30}; do
  if curl --fail --silent "$base_url/api/health" >/dev/null; then
    break
  fi
  sleep 1
done

curl --fail --silent --show-error "$base_url/setup" | grep '<title>AudioStream</title>'
actual_version=$(curl --fail --silent --show-error "$base_url/api/version" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
test "$actual_version" = "$version"
"${compose[@]}" exec -T audiostream test -f /app/data/audiostream.db
