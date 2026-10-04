#!/bin/bash
# Generate a relative-path SHA-256 manifest for a tree, pruning non-copied and link paths.
# Usage: hash-manifest.sh <root> <output-file>
set -u
ROOT="$1"
OUT="$2"
cd "$ROOT" || exit 1
find . \
  -path './.git' -prune -o \
  -path './.hvigor' -prune -o \
  -path './entry/build' -prune -o \
  -path './migration' -prune -o \
  -name '.cxx' -prune -o \
  -name '.preview' -prune -o \
  -path './oh_modules/@ohos/hypium' -prune -o \
  -path './oh_modules/.ohpm/oh_modules/@ohos/hypium' -prune -o \
  -path './entry/oh_modules/libself_native.so' -prune -o \
  -path './backend/.sources/integrated-components-v2-20260928-e/rectified_observations' -prune -o \
  -path './backend/.sources/integrated-components-v2-20260928-e/component_masks' -prune -o \
  -path './backend/.sources/tools/da3-3d835ec/venv/lib64' -prune -o \
  -path './backend/.sources/tools/da3-3d835ec/venv/bin/python' -prune -o \
  -path './backend/.sources/tools/da3-3d835ec/venv/bin/python3' -prune -o \
  -path './backend/.sources/tools/da3-3d835ec/venv/bin/python3.10' -prune -o \
  -type f -print0 | xargs -0 sha256sum > "$OUT" 2>> "$OUT.err"
echo "MANIFEST_DONE rc=$? lines=$(wc -l < "$OUT") out=$OUT"
