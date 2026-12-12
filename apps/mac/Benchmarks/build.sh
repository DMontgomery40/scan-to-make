#!/bin/bash
# Run in a Mac build lane. Supply a private, disposable scratch directory.
set -euo pipefail
cd "$(dirname "$0")/.."
swift build -c release --package-path ControlKit --scratch-path "$1/build" -j 4
out="$1/build/release"
# Xcode compiles ControlKit directly into the app, to disambiguate its types.
mkdir -p "$1/modules"
for target in AgentKit CounterpartKit; do
    ln -sfn "$out/$target.swiftmodule" "$1/modules/$target.swiftmodule"
done
swiftc -O -whole-module-optimization -target "$(uname -m)-apple-macos27.0" -I "$1/modules" \
  "$out"/{CounterpartKit,AgentKit}.o ControlKit/Sources/ControlKit/*.swift \
  App/{ObjectsModel,PublishedModel,NotificationPrefs,ModelAccessModel}.swift Benchmarks/Refresh.swift -o "$1/refresh"
