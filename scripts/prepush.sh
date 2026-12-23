#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

BASE="${BASE:-origin/main}"
# why(perf): agents share one host, so every step runs alone under a 3.5 GB heap, inside the 5 GB one agent may use, and lint reads only the changed files.
export NODE_OPTIONS="--max-old-space-size=3584"
# why(invariant): the PowerShell client tests need pwsh; a host without it skips them by their own documented switch, and CI runs them with pwsh.
[ -n "${TOKENSCOPE_PWSH:-}" ] || command -v pwsh >/dev/null 2>&1 || export TOKENSCOPE_SKIP_PWSH=1
step() { printf '\n== %s\n' "$1"; }
fail() { printf 'prepush: %s\n' "$1" >&2; exit 1; }

git rev-parse --verify --quiet "$BASE^{commit}" >/dev/null || fail "base $BASE does not resolve: fetch it, or set BASE to the branch you will merge into"
# why(invariant): nuxt prepare writes through a .nuxt that links to the main checkout and breaks it, so a linked worktree needs its own .nuxt first.
[ -L .nuxt ] && fail ".nuxt is a link to another checkout; remove it and run npx nuxt prepare here first"

committed=$(git diff --name-only --no-renames "$BASE"...HEAD) || fail "git diff against $BASE failed"
working=$(git diff --name-only --no-renames HEAD) || fail "git diff of the working tree failed"
untracked=$(git ls-files --others --exclude-standard) || fail "git ls-files failed"
mapfile -t changed < <(printf '%s\n%s\n%s\n' "$committed" "$working" "$untracked" | sed '/^$/d' | sort -u)
existing=()
for f in "${changed[@]}"; do [ -f "$f" ] && existing+=("$f"); done
# why(perf): the type checkers' build info and eslint's cache live outside git, one folder per checkout, so a second run redoes only what changed.
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/tokenscope-prepush/$(pwd -P | sha1sum | cut -c1-12)"
mkdir -p "$CACHE"
# why(invariant): grep reads a here-string, not a pipe, so its early exit on a match cannot fail the writer under pipefail.
changed_list="$(printf '%s\n' "${changed[@]}")"
touched() { grep -qE "$1" <<<"$changed_list"; }

step "Installed packages match the lockfile"
# why(invariant): a branch that changes the lockfile may share a checkout's older packages, so only its CI run can judge it.
if touched '^package-lock\.json$'; then
  printf 'installed packages: skipped, this branch changes the lockfile (CI installs it)\n'
else
  node scripts/check-installed-packages.mjs
fi

step "Typecheck, incremental (app, type-level assertions, Nitro entry points)"
npx nuxt prepare
npx vue-tsc --noEmit --incremental --tsBuildInfoFile "$CACHE/app.tsbuildinfo"
npx tsc -p tsconfig.type-tests.json --incremental --tsBuildInfoFile "$CACHE/types.tsbuildinfo"
npx tsc -p .nuxt/tsconfig.server.json --noEmit --incremental --tsBuildInfoFile "$CACHE/server.tsbuildinfo"

step "Lint the changed files, then the component and quality ratchet checks"
lintable=()
for f in "${existing[@]}"; do case "$f" in *.ts | *.mts | *.cts | *.js | *.mjs | *.cjs | *.vue) lintable+=("$f") ;; esac; done
if [ "${#lintable[@]}" -gt 0 ]; then npx eslint --cache --cache-location "$CACHE/eslintcache" "${lintable[@]}"; fi
if touched '^app/|^nuxt\.config\.ts$|^scripts/check-unresolved-components\.mjs$'; then node scripts/check-unresolved-components.mjs; fi
node scripts/check-quality-ratchet.mjs

step "Fast repo checks (the scoped ones only when what they read changed)"
# why(perf): each scoped check runs when a file it reads changed, or the check itself did; CI runs every one on every PR.
if touched '^(plugin|copilot-plugin)/|^shared/connect\.ts$|^scripts/check-(copilot-plugin-sync|plugin-version-bump)\.mjs$'; then
  npm run --silent check:copilot-plugin-sync
  VERSION_BUMP_BASE_REF="$BASE" node scripts/check-plugin-version-bump.mjs
fi
if touched '^(plugin|copilot-plugin|docs/skills)/|^server/utils/skill-prompts|^scripts/'; then npm run --silent check:skill-prompts-sync; fi
node scripts/check-no-upstream-backlinks.mjs --commits "${BASE}..HEAD"
if touched '^(app|server|shared|drizzle)/|^docs/design/reporting-consolidation/|^scripts/check-prototype-frozen\.mjs$'; then
  case "$BASE" in origin/*) GITHUB_BASE_REF="${BASE#origin/}" npm run --silent check:prototype-frozen ;; *) printf 'prototype-frozen: skipped, BASE is not a remote branch (CI runs it)\n' ;; esac
fi
if touched '^\.github/|^examples/|^scripts/check-workflow-pins\.mjs$'; then node scripts/check-workflow-pins.mjs; fi
node scripts/check-source-files-are-text.mjs
if touched '^(app|drizzle|server|shared|tests)/|^scripts/check-sql-comment-backticks\.mjs$'; then node scripts/check-sql-comment-backticks.mjs; fi
if touched '^server/|^scripts/check-handler-rls-context\.mjs$'; then node scripts/check-handler-rls-context.mjs; fi
node scripts/check-persona-override-params.mjs
npm run --silent check:docs-references

step "Unit tests related to what changed since $BASE"
# why(perf): a change to the package manifest or the test config makes vitest --changed rerun the whole unit suite, which this shared host refuses, so CI's Unit job runs it instead.
if printf '%s\n' "${changed[@]}" | grep -qE '^(package(-lock)?\.json|vitest\.config\.[cm]?[jt]s|tsconfig(\.[A-Za-z-]+)?\.json)$'; then
  printf 'related tests: skipped, the manifest or test config changed and every test relates (CI Unit runs them)\n'
else
  npx vitest run --changed "$BASE" --passWithNoTests tests/unit
fi

step "Unit tests that read the repo, for what changed"
# why(invariant): a test that reads files from disk imports none of them, so --changed never selects it: run a walker when it quotes a folder a changed file sits in, and a reader when it names a changed file.
mapfile -t walkers < <(grep -rlE "readdirSync|globSync|readdir\(|fg\.sync|walk\(" tests/unit --include='*.test.ts' || true)
mapfile -t readers < <(grep -rlE "readFileSync|readFile\(" tests/unit --include='*.test.ts' || true)
[ "${#walkers[@]}" -gt 0 ] || fail "found no repo-walking unit tests, so the search above is broken"
scanning=()
folders=()
for f in "${changed[@]}"; do
  case "$f" in tests/*) continue ;; esac
  d="$(dirname "$f")"
  while [ "$d" != "." ] && [ "$d" != "/" ]; do folders+=("$d"); d="$(dirname "$d")"; done
  while IFS= read -r t; do scanning+=("$t"); done < <(grep -rlF --include='*.test.ts' -- "$f" tests/unit || true)
  # why(invariant): a test may build the path from quoted segments (join(..., 'usage', 'index.vue')), so a reader quoting both the file's name and its folder's name is selected too.
  base="'$(basename "$f")'"
  parent="'$(basename "$(dirname "$f")")'"
  [ "${#readers[@]}" -gt 0 ] && [ "$parent" != "'.'" ] || continue
  while IFS= read -r t; do scanning+=("$t"); done < <(grep -lF -- "$base" "${readers[@]}" | xargs -r -d '\n' grep -lF -- "$parent" || true)
done
if [ "${#folders[@]}" -gt 0 ]; then
  patterns=()
  for d in $(printf '%s\n' "${folders[@]}" | sort -u); do
    # why(invariant): a walker may spell the folder relative to the test ('../../../drizzle/migrations'), so a folder after a slash counts too.
    for q in "'" '"' '`'; do patterns+=(-e "$q$d$q" -e "$q$d/" -e "/$d$q" -e "/$d/"); done
  done
  while IFS= read -r t; do scanning+=("$t"); done < <(grep -lF "${patterns[@]}" "${walkers[@]}" || true)
  # why(invariant): a test may walk the repo through a helper beside it (the spend and provider ratchets do), so the tests that import such a helper are selected by the folders it quotes.
  mapfile -t helpers < <(grep -rlE "readdirSync|globSync|readdir\(|fg\.sync|walk\(" tests/unit --include='*.ts' --exclude='*.test.ts' || true)
  if [ "${#helpers[@]}" -gt 0 ]; then
    while IFS= read -r h; do
      while IFS= read -r t; do scanning+=("$t"); done < <(grep -rlF --include='*.test.ts' -- "/$(basename "$h" .ts)'" tests/unit || true)
    done < <(grep -lF "${patterns[@]}" "${helpers[@]}" || true)
  fi
fi
mapfile -t scanning < <(printf '%s\n' "${scanning[@]}" | sed '/^$/d' | sort -u)
if [ "${#scanning[@]}" -gt 0 ]; then
  npx vitest run "${scanning[@]}"
else
  printf 'repo-reading tests: none read what changed\n'
fi

printf '\nprepush: green. Integration, E2E, smoke, the build and the full unit suite run in CI.\n'
