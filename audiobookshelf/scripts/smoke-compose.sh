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

setup_page=$(curl --fail --silent --show-error "$base_url/setup")
grep '<title>AudioStream</title>' <<< "$setup_page"
entry_script=$(node -p '
  const html = require("node:fs").readFileSync(0, "utf8");
  html.match(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)[1];
' <<< "$setup_page")
asset_type=$(curl --fail --silent --show-error --output /dev/null \
  --write-out '%{content_type}' "$base_url$entry_script")
grep -Eq '^(text|application)/javascript([;[:space:]]|$)' <<< "$asset_type"

entry_styles=$(node -p '
  const html = require("node:fs").readFileSync(0, "utf8");
  html.match(/<link\b[^>]*\bhref="(\/assets\/[^"]+\.css)"/)[1];
' <<< "$setup_page")
asset_type=$(curl --fail --silent --show-error --output /dev/null \
  --write-out '%{content_type}' "$base_url$entry_styles")
grep -Eq '^text/css([;[:space:]]|$)' <<< "$asset_type"

for route in /api/auth/me /api/home; do
  response=$(curl --silent --show-error --output /dev/null \
    --write-out '%{http_code} %{content_type}' "$base_url$route")
  grep -Eq '^401 application/json([;[:space:]]|$)' <<< "$response"
done
actual_version=$(curl --fail --silent --show-error "$base_url/api/version" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
test "$actual_version" = "$version"
"${compose[@]}" exec -T audiostream test -f /app/data/audiostream.db
