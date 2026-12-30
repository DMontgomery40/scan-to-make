#!/usr/bin/env bash
# Public distribution uses a clean commit on origin/main. Local development installs may opt in below.
#
#   scripts/trunk_guard.sh "<what is being built>"
#
# Exit 0 and print HEAD's full SHA when this checkout is clean and HEAD is already on origin/main.
# Otherwise refuse (exit 1) and say why. Every Mac, iPhone, Linux and Android build/install script
# calls this first.
#
# Local debugging and installs on the developer’s own devices: STM_TRUNK_OVERRIDE="<why>" warns and
# appends one line to $STM_TRUNK_OVERRIDE_LOG (default ~/.local/state/counterpart/trunk-overrides.log).
# Never distribute or publish an override build.
set -euo pipefail
purpose=${1:?usage: trunk_guard.sh "<what is being built>"}
repo=${STM_TRUNK_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
main=${STM_TRUNK_MAIN:-origin/main}

refuse() {
  local why=$1
  if [ -n "${STM_TRUNK_OVERRIDE:-}" ]; then
    local log=${STM_TRUNK_OVERRIDE_LOG:-$HOME/.local/state/counterpart/trunk-overrides.log}
    mkdir -p "$(dirname "$log")"
    printf '%s\thost=%s\tpurpose=%s\thead=%s\tbranch=%s\trefused=%s\treason=%s\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(hostname -s 2>/dev/null || hostname)" "$purpose" "${head:-none}" \
      "${branch:-none}" "$why" "$STM_TRUNK_OVERRIDE" >> "$log"
    echo "trunk_guard: OVERRIDE for local debugging only ($purpose): $why" >&2
    echo "trunk_guard: logged to $log. Local installation on your own development devices is allowed. Do not distribute or publish." >&2
    echo "${head:-unknown}"
    exit 0
  fi
  echo "trunk_guard: refusing to build $purpose: $why" >&2
  echo "trunk_guard: merge to main by PR, check out main (or a commit on it) with a clean tree, then build." >&2
  echo "trunk_guard: local debugging only: STM_TRUNK_OVERRIDE=\"<why>\" (logged; includes your development devices)." >&2
  exit 1
}

git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || refuse "$repo is not a git checkout"
head=$(git -C "$repo" rev-parse HEAD)
branch=$(git -C "$repo" rev-parse --abbrev-ref HEAD)

status=$(git -C "$repo" status --porcelain --untracked-files=normal)
[ -z "$status" ] || refuse "the tree has uncommitted or untracked files: $(printf '%s\n' "$status" | sed -n 1,5p | tr '\n' ' ')"

# A stale origin/main only makes this stricter: main is never rewritten, so anything already on
# an older main is still on the current one.
if [ "$main" = origin/main ] && [ -z "${STM_TRUNK_NO_FETCH:-}" ]; then
  # Never prompt for credentials or hang inside an Xcode phase or Gradle task.
  GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=10" \
    git -C "$repo" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 fetch -q origin main 2>/dev/null || echo "trunk_guard: could not fetch origin/main; checking against the local copy" >&2
fi
git -C "$repo" rev-parse -q --verify "$main^{commit}" >/dev/null || refuse "$main does not exist here"
git -C "$repo" merge-base --is-ancestor "$head" "$main" ||
  refuse "HEAD ${head:0:12} ($branch) is not on $main"

echo "trunk_guard: $purpose from ${head:0:12}, on $main, clean tree" >&2
echo "$head"
