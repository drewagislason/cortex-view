#!/usr/bin/env bash
# Copyright (c) 2026 Drew Gislason
# Run the first-milestone Cortex-View tests: tests/run-all.sh [relay-url]
set -u
cd "$(dirname "$0")/.." || exit 1

if [ "$#" -eq 1 ] && { [ "$1" = "--help" ] || [ "$1" = "-h" ]; }; then
  echo "Usage: tests/run-all.sh [relay-url]"
  echo "Without a URL, builds and starts relay/ if present."
  echo "CORTEX_BROWSERS selects browsers (default: chromium,firefox,webkit)."
  echo "CORTEX_REQUIRE_ALL=1 makes skipped tests return a failure status."
  exit 0
fi
if [ "$#" -gt 1 ]; then
  echo "Usage: tests/run-all.sh [relay-url]" >&2
  exit 2
fi
for tool in node curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing required tool: $tool" >&2
    exit 2
  fi
done
exec node tests/run-all.js "$@"
