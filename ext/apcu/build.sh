#!/usr/bin/env bash
#
# Builds the apcu native extension into jhp_apcu.node (Linux/macOS).
# Windows: build\windows\build-native-ext.ps1 produces ext\apcu\jhp_apcu.dll
#
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CC="${CC:-cc}"

find_headers() {
  if [ -n "${JHP_NODE_INCLUDE:-}" ] && [ -f "${JHP_NODE_INCLUDE}/node_api.h" ]; then
    printf '%s' "$JHP_NODE_INCLUDE"
    return 0
  fi
  local candidate
  for candidate in \
    "$(node -p "require('path').resolve(process.execPath, '..', '..', 'include', 'node')" 2>/dev/null || true)" \
    /usr/include/node \
    /usr/local/include/node \
    "${HOME}/.node-gyp/include/node"; do
    if [ -n "$candidate" ] && [ -f "$candidate/node_api.h" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

INCLUDE_DIR="$(find_headers || true)"
if [ -z "$INCLUDE_DIR" ]; then
  echo "error: node_api.h not found. Install the Node.js headers or set JHP_NODE_INCLUDE." >&2
  exit 1
fi

"$CC" -std=c11 -O2 -fPIC -shared -Wall -Wextra \
  -DNAPI_VERSION=8 \
  -DNODE_GYP_MODULE_NAME=jhp_apcu \
  -I"$INCLUDE_DIR" \
  -o "$HERE/jhp_apcu.node" \
  "$HERE/src/jhp_apcu.c"

echo "built $HERE/jhp_apcu.node"
