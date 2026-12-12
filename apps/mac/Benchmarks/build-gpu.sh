#!/bin/bash
# From the repo root in scripts/lane.py, pass a disposable output folder and optionally a source root.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:?absolute scratch directory}"
src="${2:-$here/../../..}"
mkdir -p "$out/modules"
swift build -c release --package-path "$src/tools/mac-reconstruct" --scratch-path "$out/helper" --product mac-reconstruct -j 4
swift build -c release --package-path "$src/packages/CounterpartKit" --scratch-path "$out/package" -j 4
ln -sfn "$out/helper/release/HandheldKit.swiftmodule" "$out/modules/HandheldKit.swiftmodule"
ln -sfn "$out/package/release/CounterpartKit.swiftmodule" "$out/modules/CounterpartKit.swiftmodule"
flags=(-O -whole-module-optimization)
if ! grep -q 'var source: StageModel' "$src/apps/mac/App/ModelStage.swift"; then flags+=(-D ORIGINAL_STAGE); fi
swiftc "${flags[@]}" -target "$(uname -m)-apple-macos27.0" -I "$out/modules" \
  "$out/package/release/CounterpartKit.o" "$out/helper/release/HandheldKit.o" \
  "$src/apps/mac/App"/{ModelStage,ModelMesh,Files}.swift "$here/GPU.swift" -o "$out/gpu"
