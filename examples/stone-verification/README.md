# Local Stone verification for one enrolled debit

This profile is for developers verifying one synthetic single-debit Cairo execution. The ledger instruction specifies one USD credit of 10 to `test-beneficiary`, from a balance of 100. Stone verifies the range-checked arithmetic and the public output, including the instruction digest. The settlement service dispatches the enrolled transfer to its local fiat simulator only after verification.

Install the repository dependencies with `npm ci` on Node 22.14 or later. Install a trusted Stone v6 `cpu_air_verifier` and set `STONE_VERIFIER` to its absolute path and `STONE_VERIFIER_SHA256` to its independently confirmed binary digest. For macOS arm64 the [release binary](https://github.com/dipdup-io/stone-packaging/releases/tag/v3.0.2) is `cpu_air_verifier-arm64`, SHA-256 `bfd92c9f8c6be41a0486c936b0f12df153ee2743edbf782e21f15fa56e3bdb70`. For Linux x86-64 the corresponding digest is `f83d66f5f9cd60c070fee02524d4ccb86b1c37865d75c022fbd54c349d7d972b`. Check the [pinned Stone CLI build manifest](https://github.com/zksecurity/stone-cli/blob/v0.2.0/build.rs) for platform requirements.

```sh
npm run example:stark-settlement -- --real-prover
```

```text
Stone verified the enrolled 100 - 10 = 90 debit; local USD simulator posted once
Changed beneficiary, invalid proof and unavailable verifier each produced zero postings
```

## Trust decision

The trusted profile pins the local verifier executable and the SHA-256 of a two-element JSON array containing the independently generated complete Cairo AIR public input and the Stone proof parameters. Keys in the committed fixture are sorted as emitted by Stone. The pin includes program memory, execution pointers, output cells, layout, query counts and FRI settings. Stone uses a transparent AIR, so the SDK’s verification-key fingerprint identifies the verifier and enrolled statement. [Stone verifier scope](https://github.com/starkware-libs/stone-prover#running-the-example)

`settlement.cairo` range-checks the debit and emits a 128-bit pair containing the SHA-256 operation digest followed by opening balance, debit and closing balance. The adapter recomputes the digest over a fixed-order UTF-8 JSON array covering block identity, state, transaction and tier identifiers, the outbox entry, rail, beneficiary and amount. It checks the output against the block and settlement instruction before invoking Stone on the same parsed proof. `fixture.ts` contains the independently enrolled statement and exact transfer. A different operation needs separate trusted enrollment. The example does not generate recursive proofs, attest external balance ownership or contact a live rail.

## Regenerate the fixture

Install the matching v6 `cpu_air_prover` from the same release and verify its digest against the build manifest. Set its absolute path in `STONE_PROVER`. In a Python 3.9 virtual environment install `cairo-lang==0.13.5` and `sympy==1.11.1`. Then run `bash examples/stone-verification/regenerate.sh`. This compiles the program, generates its trace, checks the independent public input and security parameters against the enrolled pin, verifies the fresh proof, and writes only the public proof fixture. The [upstream CairoZero configuration](https://github.com/starkware-libs/stone-prover/tree/1414a545e4fb38a85391289abe91dd4467d268e1/e2e_test/CairoZero) is adapted to the 4096-step trace.

## Web demo

With the same verifier environment, run `npm ci && npm run dev` in `demo/`. The web build uses the repository source and only the dependencies installed in `demo/`. Select Cross-Border FX, Fiat, and Local Stone verifier. The single-process local web server uses the same fixture and settlement service. A multi-process deployment needs a shared session store and signing secret. For standalone deployments set `STONE_FIXTURE_PATH` to an installed copy of the gzip fixture. Unenrolled scenarios and missing or rejected proofs end with an error. The separately selected Mock Prover reports `SIMULATED`.
