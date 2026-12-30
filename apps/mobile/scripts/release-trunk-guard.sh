#!/bin/bash
# Build phase of the TrunkGuard aggregate target, which the iPhone app depends on: a signed Release
# builds use clean origin/main by default. A local developer install can use a logged override.
# TestFlight rejects overrides. Debug, simulator tests and CI's unsigned Release build skip this check.
set -euo pipefail
[ "${CONFIGURATION:-}" = Release ] && [ "${CODE_SIGNING_ALLOWED:-YES}" = YES ] || exit 0
"$SRCROOT/../../../scripts/trunk_guard.sh" 'a signed Release iPhone app' >/dev/null
