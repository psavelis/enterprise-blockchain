<p align="center">
  <img src="enterprise-blockchain-repo-logo.jpg" alt="Enterprise Blockchain" width="100%" />
</p>

# Enterprise Blockchain Case Studies

[![npm version](https://img.shields.io/npm/v/@psavelis/enterprise-blockchain)](https://www.npmjs.com/package/@psavelis/enterprise-blockchain)
[![Awesome](https://awesome.re/badge.svg)]()
[![CI](https://github.com/psavelis/enterprise-blockchain/actions/workflows/ci.yml/badge.svg)](https://github.com/psavelis/enterprise-blockchain/actions/workflows/ci.yml)
[![Known Vulnerabilities](https://snyk.io/test/github/psavelis/enterprise-blockchain/badge.svg)](https://snyk.io/test/github/psavelis/enterprise-blockchain)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D22.14.0-brightgreen)
[![CNSA 2.0 Reference](https://img.shields.io/badge/CNSA%202.0-Reference-blue)](#nsa-preparedness-cnsa-20)

TypeScript repository for enterprise blockchain case studies, protocol mappings, and integration patterns.

## npm Package

The TypeScript SDK is published as **`@psavelis/enterprise-blockchain`**:

```bash
npm install @psavelis/enterprise-blockchain
```

The install command follows npm's current `latest` tag. This checkout shows the SDK version in [its package metadata](packages/enterprise-blockchain/package.json). Use the README shipped with your installed version to check which APIs are available. For the strict payment profile, use a release verified from an approved revision. Review the [SDK readiness and migration guide](docs/security/sdk-production-readiness.md) and [signed release instructions](docs/security/sdk-release-staging.md) before enabling external settlement.

**Quick usage:**

```typescript
// Post-quantum key exchange (ML-KEM-768)
import { KyberKem } from "@psavelis/enterprise-blockchain/mpc";

const kem = new KyberKem();
const { publicKey, secretKey } = kem.generateKeyPair("ml-kem-768");
const { ciphertext, sharedSecret } = kem.encapsulate(publicKey, "ml-kem-768");

// STARK settlement layer
import {
  createDefaultContext,
  LedgerService,
} from "@psavelis/enterprise-blockchain/stark-settlement";

const ctx = createDefaultContext();
const ledger = new LedgerService(ctx);

// In-process HSM simulator
import { HsmClient } from "@psavelis/enterprise-blockchain/hsm";

const hsm = new HsmClient();
hsm.initialize({ slotId: "slot-1", label: "my-hsm" });
```

**Common SDK subpaths in this checkout**

| Export               | Description                                               |
| -------------------- | --------------------------------------------------------- |
| `/mpc`               | MPC engine, ML-KEM-768, ML-DSA-65, Hybrid KEM, Shamir SSS |
| `/hsm`               | PKCS#11 HSM simulator, envelope encryption                |
| `/p2mr`              | Pay-to-Merkle-Root policy examples                        |
| `/stark-settlement`  | STARK aggregation and simulated rail adapters             |
| `/protocols`         | Fabric, Besu, Corda adapter interfaces                    |
| `/integrations`      | Combined Fabric, Besu and Corda clients                   |
| `/payment-transport` | Profile-checked TLS payment transport                     |
| `/shared/telemetry`  | OpenTelemetry tracing and metrics                         |

See [packages/enterprise-blockchain/README.md](packages/enterprise-blockchain/README.md) for full API documentation.

The repository is organized around reusable domain modules and runnable examples. The focus is operational design: traceability, selective disclosure, credential verification, and reconciliation.

## NSA preparedness (CNSA 2.0)

NSA asks owners and operators of U.S. National Security Systems (NSS) to inventory cryptographic dependencies, assess risk, and accelerate the transition to post-quantum cryptography. This repository uses CNSA 2.0 as an engineering target for its opt-in payment profile. A deployment sponsor must determine the applicable policy and authorization scope. [NSA transition advisory](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) · [NSA CNSA Suite](https://www.nsa.gov/Resources/CNSA-Suite/) · [NIST transition planning](https://csrc.nist.gov/pubs/ir/8547/final)

### Completed in the reference repository

- [x] **Inventory and migration baseline.** Documented the reference payment profiles, SDK migration path, and safeguards for release signing. [SDK readiness and migration guide](docs/security/sdk-production-readiness.md)
- [x] **Strict profile in the Linux rehearsal.** At [`3934133`](https://github.com/psavelis/enterprise-blockchain/commit/3934133db9b34a51acc4fd308770319f835b3f97), SDK `2.0.0` passed all 23 installed acceptance cases and the Node `22.14.0` minimum-runtime check. The strict TLS tests exercised both peer roles and refused missing and wildcard certificate purposes and a changed certificate verifier. The stage, install, and promotion dry run reported the same archive SHA-384 `270d1b80bf1efc440a0668c6365e161704e52cd6757e91323e276dfac53320d5862355927f76686a0cb5eeb4fe5b1dd8`. [Staging guide](docs/security/cnsa-payment-staging.md) · [Verified Linux run](https://github.com/psavelis/enterprise-blockchain/actions/runs/48326295484)
- [x] **Release integrity rehearsal and branch restrictions.** Verified detached ML-DSA-87 signing with a throwaway key. Restricted the signing, staging, and promotion environments to the `main` branch and disabled administrator bypass. [Signing rehearsal](https://github.com/psavelis/enterprise-blockchain/actions/runs/48219785016) · [Release controls](docs/security/sdk-release-staging.md)

### Remaining for release and a named deployment

- [ ] **Confirm scope and policy.** Record the sponsor, system boundary, NSS determination, governing policy, applicable product profiles, and designated authorizing official.
- [ ] **Inventory exposure and plan the transition.** Record deployed algorithms, providers and firmware, trust anchors, owners, and data lifetimes across payment, management, backup, and partner links. Prioritize long-lived sensitive data, vulnerable firmware signatures, and hardware roots of trust. Specify approved capabilities for procurement, plan upgrades or replacements for fielded equipment, and verify capacity to upgrade cryptographic algorithms.
- [ ] **Verify custody, PKI, and rail boundaries.** Verify the actual hardware and firmware, approved modes, non-exportable keys, and independent custody roles. Exercise production identity checks, revocation, rollover, and downgrade refusal. For each enabled rail and correspondent, verify partner transport, native authorization, finality, and reconciliation. Verify that excluded rails are isolated.
- [ ] **Protect, publish, and test the exact SDK release.** Require independent GitHub review and prevent self-review. Enroll the custody-backed ML-DSA-87 signer and independently provision staging and promotion trust policies. Verify one archive digest through protected signing, staging, and promotion. Obtain separate publication approval and verify registry bytes before moving npm `latest`. Confirm downstream versions, integrity, and migrations, then exercise the strict profile from a clean install of the approved SDK. [Signed release instructions](docs/security/sdk-release-staging.md)
- [ ] **Verify recovery, monitor exposure, and obtain authorization.** Test failover and recovery, protect and reverify archived payment evidence across key rotation, and monitor and report vulnerable algorithms and legacy paths. Map acceptance evidence to every applicable control and record any approved, owned, expiring exception. Publish a badge for the named deployment after the authorizing official has issued a decision for the verified scope and revision.

## Repository Layout

- `modules/`: Reusable TypeScript modules that model enterprise blockchain capabilities.
- `examples/`: Runnable case studies, one folder per scenario.
- `docs/`: Research material, presentation assets, and supporting documentation.
- `scripts/`: Utility entrypoints for repository workflows.
- `skills/`: AI skill files for coding assistants and agents — structured knowledge covering platform selection, privacy patterns, HSM, MPC, traceability, integration adapters, and smart contract patterns.

## Included Case Studies

1. `food-recall-response`: Recall planning for contaminated or temperature-exposed food lots.
2. `consortium-order-sharing`: Selective disclosure for shared purchase orders across a consortium.
3. `hospital-staffing-clearance`: Credential and sanction checks before assigning clinical work.
4. `aid-voucher-reconciliation`: Voucher settlement and exception reporting for humanitarian aid.

## Protocol Projection Examples

In addition to the business scenarios, the repository includes protocol-focused projection examples that show the transaction shapes a team might hand to a real platform runtime.

1. `fabric-traceability-projection`: Fabric chaincode-style invocations for recall and shipment events.
2. `besu-order-privacy-projection`: Besu privacy-group contract calls for selective disclosure.
3. `corda-clearance-flow-projection`: Corda flow/state payloads for staffing clearance decisions.

## MPC and Key Management Examples

Three examples cover off-chain cryptographic techniques that complement the ledger-based scenarios.

1. `mpc-sealed-bid-auction`: Sealed-bid procurement auction using additive secret sharing across three competing suppliers.
2. `mpc-joint-risk-analysis`: Cross-institution aggregate credit-risk reporting with secret-shared inputs and threshold checks.
3. `quantum-resistant-key-sharing`: Recover an ML-DSA-65 key with three authenticated shares and verify document provenance.

## HSM Key Management Examples

Three examples show hardware security module patterns for production blockchain deployments.

1. `hsm-transaction-signing`: EC P-256 key generation and ECDSA-SHA256 signing of equity trade orders (Apex Capital scenario).
2. `hsm-key-ceremony`: Root key ceremony combining HSM signing with 3-of-5 Shamir threshold custodianship (GlobalNet consortium).
3. `hsm-envelope-encryption`: DEK/KEK envelope encryption for sensitive trade documents stored on a shared ledger (TradeFin platform).

## Post-Quantum Cryptography Examples

Three examples demonstrate NIST-standardized post-quantum algorithms (FIPS 203/204).

1. `kyber-kem-key-exchange`: ML-KEM-768 key encapsulation for quantum-resistant key establishment.
2. `hybrid-kem-settlement`: X25519 + ML-KEM-768 hybrid KEM for defense-in-depth key exchange.
3. [Quantum-safe payment](examples/quantum-safe-payment/README.md) authenticates bank keys, rotates a software signing handle and settles a hybrid-encrypted payment after three enrolled officers approve.
4. [Account-authorized STARK settlement](examples/stark-cross-border-settlement/README.md) enrolls a spending key and verifies externally signed transfers.

## STARK Settlement Layer

The cross-border example exercises the three-tier pipeline with an explicitly labeled mock prover. With a local Stone v6 verifier, run `npm run example:stark-settlement -- --real-prover` to verify an enrolled debit against its program, public inputs and transfer before simulated fiat settlement. Recursive production proving requires an external integration. [Setup and reproducible proof](examples/stone-verification/README.md).

## Live Demo

Interactive web application demonstrating STARK-based settlement with real-time proof generation, multi-rail settlement, and post-quantum cryptography.

<table>
<tr>
<td width="33%">

### Scenario Selection

Choose from enterprise scenarios including food recall settlement, aid voucher reconciliation, cross-border FX, and MPC sealed-bid auctions. Select settlement rails (Solana, Bitcoin, or Fiat) and toggle between mock and real Stone prover.

</td>
<td width="33%">

### Live Proof Generation

Watch real-time 3-tier STARK proof aggregation with step-by-step progress visualization. Live logs stream proof commitments, state roots, and settlement rail confirmations as they happen.

</td>
<td width="33%">

### Settlement Results

View final block proof with verification status, multi-rail settlement confirmations, and security verification badges. Copy proof IDs and state roots for external verification.

</td>
</tr>
<tr>
<td>

![Scenario Selection](docs/img/enterprise-blockchain-demo1.png)

</td>
<td>

![Live Proof Generation](docs/img/enterprise-blockchain-demo2.png)

</td>
<td>

![Settlement Results](docs/img/enterprise-blockchain-demo3.png)

</td>
</tr>
</table>

**Run the demo:**

```bash
cd demo
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to explore the interactive settlement flow.

For local proof verification in the web demo, use the [enrolled Stone fixture](examples/stone-verification/README.md).

## Quick Start

```bash
# Clone with submodules (required for Foundry contracts)
git clone --recursive https://github.com/psavelis/enterprise-blockchain.git
cd enterprise-blockchain

# Or if already cloned without --recursive:
git submodule update --init --recursive

npm install
npm run typecheck
npm run test
npm run examples
npm run demo:adapters
npm run demo:integrations
```

You can also run individual scenarios:

```bash
npm run example:food-recall
npm run example:order-sharing
npm run example:staffing-clearance
npm run example:aid-reconciliation
npm run example:fabric-projection
npm run example:besu-projection
npm run example:corda-projection
npm run example:fabric-gateway
npm run example:besu-ethers
npm run example:corda-rest
npm run example:mpc-auction
npm run example:mpc-risk-analysis
npm run example:quantum-key-sharing
npm run example:hsm-tx-signing
npm run example:hsm-key-ceremony
npm run example:hsm-envelope-encryption
npm run example:kyber-kem
npm run example:hybrid-kem
npm run example:quantum-safe-payment
npm run example:quantum-safe-merkle-root-payment
npm run example:stark-settlement
```

## Infrastructure

Local development uses Docker Compose to provision blockchain nodes and observability services.

### Quick Start

```bash
# Start all services
make up

# Run smoke tests
make smoke

# View service status
make ps

# Stop services
make down
```

### Service Endpoints

| Service       | Port  | URL                    |
| ------------- | ----- | ---------------------- |
| Besu RPC      | 8545  | http://localhost:8545  |
| Fabric Peer   | 7051  | localhost:7051         |
| Corda RPC     | 10006 | localhost:10006        |
| Jaeger UI     | 16686 | http://localhost:16686 |
| Prometheus    | 9090  | http://localhost:9090  |
| OTEL Receiver | 4318  | http://localhost:4318  |

### Telemetry

Run examples with distributed tracing enabled:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_SERVICE_NAME=my-service
npm run example:food-recall
```

Traces appear in Jaeger at http://localhost:16686.

### Available Make Targets

| Target        | Description                   |
| ------------- | ----------------------------- |
| `make up`     | Start all blockchain services |
| `make down`   | Stop and remove containers    |
| `make smoke`  | Run smoke tests               |
| `make verify` | Run full CI validation        |
| `make logs`   | Tail logs from all services   |

See [skills/infrastructure-reference.md](skills/infrastructure-reference.md) for container topology, security hardening, and observability architecture.

## Design Goals

- Keep the examples close to operational problems faced by consortiums, regulators, and platform teams.
- Show where blockchain changes system behavior: auditability, provenance, privacy boundaries, and cross-organization coordination.
- Keep the repository small enough to study and structured enough to present.

## Protocol Adapters

<p align="center">
  <img src="big-picture-architecture.png" alt="Enterprise Blockchain - Big Picture" width="100%" />
</p>

The repository includes protocol adapters that map domain events into platform-specific transaction shapes.

- `modules/protocols/fabric/`: Chaincode-style command generation for endorsement-driven workflows.
- `modules/protocols/besu/`: EVM/Besu-style contract call generation for consortium deployments.
- `modules/protocols/corda/`: State-and-flow style command generation for point-to-point regulated workflows.

These modules model protocol semantics. They are not full application runtimes.

## MPC Module

- `modules/mpc/`: `MPCEngine` (additive secret sharing) and `QuantumResistantVault` (Shamir threshold sharing, hash-ladder anchoring). MPC operates off-chain; results can be anchored on-chain via the Besu adapter's `anchorOrder` pattern, or via a custom transaction in a Fabric chaincode.

## Integration Sketches

The repository also includes integration clients and request builders that show how a TypeScript service can move from domain logic to submission boundaries.

- `modules/integrations/fabric-gateway/`: Fabric Gateway-oriented proposal planning and identity scaffolding.
- `modules/integrations/besu-client/`: `ethers`-based transaction encoding for Besu or other EVM-compatible consortium networks.
- `modules/integrations/corda-gateway/`: REST-oriented request shaping for Corda-style workflow gateways.

These modules stay runnable offline while preserving realistic interfaces and payload shapes.

The SDK choices are real:

- Fabric uses `@hyperledger/fabric-gateway` plus `@grpc/grpc-js`.
- Besu uses `ethers` with a contract ABI under `contracts/`.
- Corda is demonstrated through an HTTP gateway boundary, which is the practical TypeScript integration model in most teams.

## Documentation

- Research notes live under `docs/research/`.
- Presentation material lives under `docs/presentation/` as a Marp deck.
- Architecture and platform guidance live under `docs/architecture/`.
- Each example folder includes a small scenario brief.

The architecture folder includes per-adapter flow documents for design reviews and presentation walkthroughs.

For guided reading and presentation prep, use [docs/study-guide.md](docs/study-guide.md).

## Quality Gates

Enterprise blockchain systems demand correctness guarantees that exceed typical application standards.

Cryptographic operations (MPC additive shares, Shamir threshold reconstruction, ML-KEM encapsulation, ML-DSA signing) produce silent failures when implemented incorrectly—no runtime exception, just compromised security.

Protocol adapters must generate transaction shapes that precisely match Fabric chaincode, Besu contract ABIs, and Corda flow expectations. Hexagonal architecture boundaries prevent infrastructure concerns from leaking into domain logic, preserving testability and protocol portability.

These quality gates enforce reproducibility across every example, maintain architectural invariants, and catch regressions before they reach any environment.

### Local Verification Command

Run the full quality gate locally before committing:

```bash
npm run verify
```

This aliases `npm run ci:core`, which executes five sequential checks:

```bash
npm run format:check && npm run lint && npm run typecheck && npm run test && npm run examples
```

| Step | Script         | Tool                          | Description                                                                                            |
| ---- | -------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1    | `format:check` | Prettier                      | Validates consistent formatting across all source files                                                |
| 2    | `lint`         | ESLint + typescript-eslint    | Static analysis on `modules/`, `examples/`, `scripts/`, `tests/` with `--max-warnings=0`               |
| 3    | `typecheck`    | `tsc --noEmit`                | TypeScript strict mode validation (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| 4    | `test`         | Node.js native test runner    | Executes `node --import tsx --test tests/**/*.test.ts`                                                 |
| 5    | `examples`     | `scripts/run-all-examples.ts` | Runs every case study, protocol projection, MPC, HSM, and PQC demonstration                            |

All five checks must pass. Any failure blocks the pipeline.

### CI/CD Enforcement

The GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every push to `main`/`master` and every pull request. It executes four parallel matrix jobs:

- **Core validation** (`npm run ci:core`): Format, lint, typecheck, tests, primary examples
- **Protocol projections** (`npm run ci:protocol-projections`): Fabric, Besu, Corda projection entrypoints
- **Demo scripts** (`npm run ci:demos`): Adapter and integration client demonstrations
- **Integration examples** (`npm run ci:integration-examples`): Fabric Gateway, Besu ethers, Corda REST sketches

CI installs the lockfile with `npm ci` on Node.js 22.14.0. The staging payment workflow also exercises the installed SDK and strict transport on Node.js 24.18.0. Pull requests receive a report for the four matrix suites. `npm run verify` runs the core suite locally.

### Detailed Quality Criteria

- **Formatting & style**: Prettier enforces consistent whitespace, trailing commas, and quote style across TypeScript, JSON, and markdown
- **Linting**: ESLint with `typescript-eslint/recommendedTypeChecked` catches type-aware issues; zero warnings tolerated
- **Type safety**: TypeScript strict mode with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` prevents null/undefined surprises
- **Testing**: Node.js native test runner validates domain logic, application services, and cross-module interactions
- **Example execution**: Every demonstration script must run to completion without error, proving each pattern remains functional
- **Architectural compliance**: Domain layers import no infrastructure; adapters implement ports without leaking protocol details; no circular dependencies
- **Contribution hygiene**: Conventional Commits required; PRs address single concerns; no dead code, unused imports, or commented blocks

### Blockchain-Specific Gates

These gates exist because blockchain bugs are expensive and often irreversible:

- **MPC correctness**: Additive secret sharing and Shamir reconstruction rely on precise field arithmetic—off-by-one errors silently corrupt computations
- **Protocol fidelity**: Fabric endorsement policies, Besu gas estimation, and Corda flow serialization require exact transaction shapes; malformed payloads fail at network boundaries
- **Quantum-resistance invariants**: ML-KEM and ML-DSA implementations must preserve ciphertext/signature lengths and decapsulation semantics across refactors
- **Selective disclosure properties**: Audience projections and audit proof hashes must remain deterministic; any drift breaks cross-party verification
- **Traceability chain integrity**: Lot anchoring and recall assessment depend on consistent hashing—corrupted state roots propagate through supply chain queries

### How to Use

1. **Before committing**: Run `npm run verify` locally. All five checks must pass.
2. **On failure**: Fix the issue, re-run `npm run verify`. Do not push failing code.
3. **Before opening PR**: Confirm `npm run verify` passes. CI will re-validate independently.
4. **During review**: Reviewers run `npm run verify` to confirm changes integrate cleanly.

Environment templates for the integration examples live under `examples/config/`. The Besu integration uses a contract ABI under `contracts/` (e.g., `ConsortiumOrderRegistry.sol` and its JSON ABI).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, branch naming, commit conventions, and pull request guidelines.

## Security

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## License

This project is licensed under the Apache License 2.0. See [LICENSE](LICENSE) for details.
