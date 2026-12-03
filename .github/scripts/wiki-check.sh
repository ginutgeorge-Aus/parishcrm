#!/usr/bin/env bash
# Wiki drift check. Lists wiki pages that cite files changed in a git range,
# and flags feat changes / new source files no wiki page explains yet.
# Writes a job summary and warnings. FAILS (exit 1) on a real mismatch: a docs
# page cites a concrete file path that no longer exists in the working tree
# (deleted/renamed without updating the page). Everything else stays advisory.
# Run from the repo root.
#   usage: wiki-check.sh <git-range> <wiki-dir> [pr-title]
set -euo pipefail
range=$1 wiki=$2 title=${3:-}
summary=${GITHUB_STEP_SUMMARY:-/dev/stdout}

# page<TAB>cited-path for every `src/…`, `prisma/…`, `scripts/…` the wiki cites
# (a `path::symbol` citation matches on the path).
cites=$(grep -HoE '`(src|prisma|scripts)/[^` ]+`' "$wiki"/*.md | tr -d '`' |
  sed -E 's#^.*/([^/:]+)\.md:#\1\t#; s#::.*$##' | sort -u || true)

# Stale citations: concrete file paths (no glob/placeholder chars, not a directory prefix) that do not exist.
stale=()
while IFS=$'\t' read -r pg path; do
  [ -z "$path" ] && continue
  case "$path" in *'*'*|*'<'*|*'{'*|*'['*|*/) continue ;; esac
  [ -e "$path" ] || stale+=("$pg"$'\t'"$path")
done <<<"$cites"

page_for() { # prints pages citing $1 (exact path, or a cited directory prefix)
  awk -F'\t' -v f="$1" '$2 == f || (substr($2, length($2)) == "/" && index(f, $2) == 1) { print $1 }' <<<"$cites"
}

# --no-renames splits a rename into delete + add, so the old (now stale) path
# is checked too; deleted files are included for the same reason.
mapfile -t changed < <(git diff --name-only --no-renames --diff-filter=AMD "$range" -- src prisma scripts)
mapfile -t added < <(git diff --name-only --no-renames --diff-filter=A "$range" -- src/app src/lib scripts |
  grep -vE '(__tests__|\.test\.|/generated/)' || true)

declare -A hits=()
for f in "${changed[@]}"; do
  while IFS= read -r p; do [ -n "$p" ] && hits[$p]+=" \`$f\`"; done < <(page_for "$f")
done

uncovered=()
for f in "${added[@]}"; do [ -z "$(page_for "$f")" ] && uncovered+=("$f"); done

# A...B diffs from the merge base, but `git log A...B` is symmetric — log
# A..B so only commits on the PR side count.
feats=$( { [ -n "$title" ] && echo "$title"; git log --format=%s "${range/.../..}"; } |
  grep -E '^feat(\([^)]*\))?!?:' | sort -u || true)

{
  echo "## Docs check"
  if [ ${#hits[@]} -gt 0 ]; then
    echo; echo "These docs pages describe code this change touches — check they're still accurate:"; echo
    for p in $(printf '%s\n' "${!hits[@]}" | sort); do echo "- **$p** —${hits[$p]}"; done
  fi
  if [ -n "$feats" ]; then
    echo; echo "New features — each needs a docs page (new or extended) explaining what it does and who can use it:"; echo
    sed 's/^/- /' <<<"$feats"
  fi
  if [ ${#uncovered[@]} -gt 0 ]; then
    echo; echo "New source files no docs page mentions yet:"; echo
    printf -- '- `%s`\n' "${uncovered[@]}"
  fi
  if [ ${#stale[@]} -gt 0 ]; then
    echo; echo "Docs cite files that no longer exist — update or remove the citation:"; echo
    for e in "${stale[@]}"; do printf -- '- **%s** — `%s`\n' "${e%%$'\t'*}" "${e#*$'\t'}"; done
  fi
  [ ${#hits[@]} -eq 0 ] && [ -z "$feats" ] && [ ${#uncovered[@]} -eq 0 ] && [ ${#stale[@]} -eq 0 ] && echo && echo "Nothing to update."
} >>"$summary"

while IFS= read -r t; do [ -n "$t" ] && echo "::warning title=Docs::Explain this feature in the docs — $t"; done <<<"$feats"
[ ${#hits[@]} -gt 0 ] && echo "::notice title=Docs::${#hits[@]} docs page(s) cite changed files — see job summary"
if [ ${#stale[@]} -gt 0 ]; then
  for e in "${stale[@]}"; do echo "::error title=Docs::docs page ${e%%$'\t'*} cites missing file ${e#*$'\t'}"; done
  exit 1
fi
exit 0
