#!/bin/bash
# Emit a standalone post-install smoke checklist for TestFlight and USB build receipts.
set -euo pipefail
printf '# Counterpart build %s (%s)\n\n' "$1" "$2"
printf '%s\n\n' 'Optional device smoke checks (record device, time, and notes if run). Disconnect Continuity display for camera checks.'
cat <<'EOF'
- [ ] Open a scan and a printed project. Turn and zoom the part and the scan. Check dark material, Together, gallery pictures and the return from the background. Check the loading feedback on a slow scan.
- [ ] Open AR separately for the part and scan, then return to the same view.
- [ ] Open Print and verify the destination, spool, estimate and sliced preview. Close it without sending a print.
- [ ] On a test draft, interrupt the scan upload and resume Send. Confirm the same files arrive and the project starts once.
- [ ] Open Ask for changes and Make something else from this scan. Verify the reused scan, request and history on the resulting test project.
- [ ] On the matching Mac, try Finder Open With, File → Open and Choose Files. Check names and pictures before import.
EOF
