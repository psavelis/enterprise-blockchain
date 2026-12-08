#!/usr/bin/env bash
set -euo pipefail

validator=${PAYMENT_OPENSSL:-openssl}
git rev-parse HEAD
node -p 'JSON.stringify(process.versions)'
validator_path=$(command -v "$validator")
printf '%s\n' "$validator_path"
node - "$validator_path" <<'NODE'
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const sha384 = createHash("sha384").update(readFileSync(process.argv[2])).digest("hex");
console.log("Certificate verifier SHA-384 " + sha384);
NODE
"$validator_path" version -a
"$validator_path" list -providers
curl --version
npm --version
uname -srm
