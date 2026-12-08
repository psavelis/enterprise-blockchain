#!/usr/bin/env bash
set -euo pipefail

evidence=$1
mkdir -p "$evidence"
if ! command -v python3 > /dev/null; then
  apt-get update
  apt-get install -y --no-install-recommends python3
fi
{
  cc --version
  c++ --version
  python3 --version
  make --version
} > "$evidence/node-build-toolchain.txt"

archive="$RUNNER_TEMP/node-v24.23.0.tar.xz"
curl --fail --silent --show-error --location --proto '=https' \
  https://nodejs.org/dist/v24.23.0/node-v24.23.0.tar.xz -o "$archive"
CNSA_NODE_BUILD_JOBS=4 bash scripts/build-cnsa-reference-node.sh "$archive" "$RUNNER_TEMP/cnsa-node" \
  | tee "$evidence/node-build.log"
printf '%s\n' "$RUNNER_TEMP/cnsa-node/node-v24.23.0/out/Release" >> "$GITHUB_PATH"
