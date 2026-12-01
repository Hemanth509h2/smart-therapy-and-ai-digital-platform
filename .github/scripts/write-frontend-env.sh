#!/usr/bin/env bash
# Writes frontend/.env for CI from the repository's Actions variables.
#
# The website's settings are all NEXT_PUBLIC_* values, which Next.js builds
# into the JavaScript sent to browsers (public by design), so they live in
# repository *variables*, not secrets:
#   Settings > Secrets and variables > Actions > Variables
#
# Every variable whose name starts with NEXT_PUBLIC_ (plus BACKEND_URL) is
# written. The Firebase ones below are required: without them `next build`
# fails while prerendering.
#
# Usage (in a workflow step):
#   env:
#     VARS_JSON: ${{ toJSON(vars) }}
#   run: .github/scripts/write-frontend-env.sh frontend/.env
set -euo pipefail

out="${1:?usage: write-frontend-env.sh <path to .env>}"
required=(
  NEXT_PUBLIC_FIREBASE_API_KEY
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
  NEXT_PUBLIC_FIREBASE_PROJECT_ID
  NEXT_PUBLIC_FIREBASE_APP_ID
)

json="${VARS_JSON:-}"
[ -n "$json" ] && [ "$json" != "null" ] || json='{}'

missing=()
for name in "${required[@]}"; do
  value="$(jq -r --arg k "$name" '.[$k] // ""' <<<"$json")"
  [ -n "$value" ] || missing+=("$name")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "::error::Missing repository variables for the frontend build: ${missing[*]}. Add them under Settings > Secrets and variables > Actions > Variables (see frontend/.env.example)."
  exit 1
fi

# One KEY=value line each; a value with a line break would corrupt .env.
jq -r '
  to_entries[]
  | select((.key | startswith("NEXT_PUBLIC_")) or .key == "BACKEND_URL")
  | if (.value | test("[\r\n]")) then error("\(.key) contains a line break") else "\(.key)=\(.value)" end
' <<<"$json" > "$out"

echo "Wrote $(wc -l < "$out") settings to $out:"
cut -d= -f1 "$out" | sed 's/^/  /'
