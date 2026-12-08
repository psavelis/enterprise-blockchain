#!/usr/bin/env bash
set -euo pipefail

validator=${PAYMENT_OPENSSL:-openssl}
git rev-parse HEAD
node -p 'JSON.stringify(process.versions)'
command -v "$validator"
"$validator" version -a
"$validator" list -providers
curl --version
npm --version
uname -srm
