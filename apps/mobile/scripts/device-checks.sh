#!/bin/bash
# Keep one procedure for a TestFlight archive and a USB build. Neither proves a
# control worked on the device. The trace or a device run supplies that evidence.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../.." && pwd)
checks=$(sed -n '/^<!-- device-checks:start -->$/,/^<!-- device-checks:end -->$/ { /^- \[ \]/p; }' "$repo/docs/operations.md")
[ -n "$checks" ] || { echo 'Missing device checklist in docs/operations.md.' >&2; exit 1; }
printf '# Counterpart build %s (%s)\n\n' "$1" "$2"
printf '%s\n\n' 'Record the device, time and evidence for each check. See docs/operations.md for camera precautions.'
printf '%s\n' "$checks"
