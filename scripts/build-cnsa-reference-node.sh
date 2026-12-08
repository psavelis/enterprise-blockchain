#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s NODE_SOURCE_ARCHIVE NEW_BUILD_DIRECTORY\n' "$0" >&2
  exit 2
fi

archive=$1
output=$2
jobs=${CNSA_NODE_BUILD_JOBS:-4}
if [[ ! $jobs =~ ^[1-9][0-9]*$ ]]; then
  printf '%s\n' 'Set CNSA_NODE_BUILD_JOBS to a positive integer.' >&2
  exit 2
fi

# Node.js v24.23.0 source digest from the release team's signed SHASUMS256.txt.
expected_sha256=762120ef4b869f99a4225f6b5c469a6f62e103569b4888ae0f56da82e14b404e
actual_sha256=$(openssl dgst -sha256 -r < "$archive" | awk '{print $1}')
if [[ "$actual_sha256" != "$expected_sha256" ]]; then
  printf '%s\n' 'Source archive differs from the approved Node.js v24.23.0 source.' >&2
  exit 1
fi

patch_dir=$(cd -- "$(dirname -- "$0")/patches" && pwd -P)
patch="$patch_dir/node-v24.23.0-mlkem1024-alert.patch"
mkdir -- "$output"
tar -xf "$archive" -C "$output"
cd -- "$output/node-v24.23.0"
patch -t -N -F 0 -p1 -i "$patch"
./configure
make -j "$jobs"

runtime="$PWD/out/Release/node"
"$runtime" -p 'JSON.stringify({node: process.version, openssl: process.versions.openssl, arch: process.arch, platform: process.platform})'
openssl dgst -sha384 "$runtime"
printf 'Reference Node executable at %s\n' "$runtime"
