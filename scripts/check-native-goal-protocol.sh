#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

pins=$(
  for recipe in templates/base/Dockerfile.*; do
    pin=$(grep -oE '@openai/codex(@[^[:space:]]+)?' "$recipe" | sort -u)
    if [[ ! $pin =~ ^@openai/codex@[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf 'Expected exactly one pinned Codex version in %s\n' "$recipe" >&2
      exit 1
    fi
    printf '%s\n' "$pin"
  done
)

scratch=$(mktemp -d "${TMPDIR:-/tmp}/autopod-goal-ci.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
while IFS= read -r pin; do
  version=${pin##*@}
  prefix="$scratch/$version"
  npm install --prefix "$prefix" --no-audit --no-fund "$pin"
  cli="$prefix/node_modules/.bin/codex"
  [[ $("$cli" --version) == "codex-cli $version" ]]
  AUTOPOD_CODEX_GOAL_FIXTURE_CLI="$cli" npx pnpm --filter @autopod/daemon exec vitest run \
    src/runtimes/codex-goal-protocol.native.test.ts
done < <(printf '%s\n' "$pins" | sort -u)

npx pnpm --filter @autopod/daemon exec vitest run \
  src/containers/sandbox-goal-stream-detach.test.ts
