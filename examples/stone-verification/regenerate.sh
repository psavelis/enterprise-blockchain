#!/usr/bin/env bash
set -eu
# Run with a cairo-lang 0.13.5 virtual environment on PATH.
: "${STONE_PROVER:?Set STONE_PROVER to your trusted Stone v6 cpu_air_prover}"
: "${STONE_VERIFIER:?Set STONE_VERIFIER to your trusted Stone v6 cpu_air_verifier}"
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
cairo-compile "$here/settlement.cairo" --output program.json --proof_mode
cairo-run --program=program.json --layout=small --proof_mode \
  --program_input="$here/input.json" --air_public_input=public.json --air_private_input=private.json \
  --trace_file=trace.bin --memory_file=memory.bin
"$STONE_PROVER" --out_file=proof.json --public_input_file=public.json --private_input_file=private.json \
  --parameter_file="$here/cpu_air_params.json" --prover_config_file="$here/cpu_air_prover_config.json"
"$STONE_VERIFIER" --in_file=proof.json
python - "$here" <<'PY'
import gzip, hashlib, json, pathlib, sys
here = pathlib.Path(sys.argv[1])
proof = json.loads(pathlib.Path("proof.json").read_bytes())
public = json.loads(pathlib.Path("public.json").read_bytes())
params = json.loads((here / "cpu_air_params.json").read_bytes())
assert proof["public_input"] == public
assert proof["proof_parameters"] == params
statement = json.dumps([public, params], sort_keys=True, separators=(",", ":")).encode()
assert hashlib.sha256(statement).hexdigest() == "8d0e360f4d8900ee51c37f1d236f8a7452021cf343399c34ace56d0128e2981f"
portable = {k: proof[k] for k in ("proof_hex","proof_parameters","public_input","version")}
with (here / "debit-proof.json.gz").open("wb") as out:
    out.write(gzip.compress(json.dumps(portable, separators=(",", ":")).encode(), mtime=0))
print("Verified enrolled statement and regenerated public proof fixture")
PY
