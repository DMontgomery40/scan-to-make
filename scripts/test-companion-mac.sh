#!/usr/bin/env bash
# Run the companion suite with the same Python packages as the workflow.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/companion-test.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
"${CI_LOCAL_PYTHON_3_12:-python3.12}" -m venv "$work/python"
export CAPTURE_TEST_PYTHON="$work/python/bin/python"
"$CAPTURE_TEST_PYTHON" -m pip install --disable-pip-version-check \
  -r tools/capture-mesh-convert/requirements.txt -r tools/scan-correct/requirements.txt
# Only CAPTURE_TEST_BLENDER opts into the legacy integration tests.
unset BLENDER
npm test --prefix services/companion
