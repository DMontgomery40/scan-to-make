#!/bin/bash
# Gradle checks assemble, bundle and install through the shared trunk guard.
# Local development devices can use a logged override. Public builds require a clean main commit.
set -euo pipefail
exec "$(dirname "$0")/../../scripts/trunk_guard.sh" "${1:-the Android app}"
