# Examples

## Business Scenarios

| Example                       | Description                                                         | Module           |
| ----------------------------- | ------------------------------------------------------------------- | ---------------- |
| `food-recall-response`        | Recall planning for contaminated or temperature-exposed food lots   | `traceability`   |
| `consortium-order-sharing`    | Selective disclosure for shared purchase orders across a consortium | `privacy`        |
| `hospital-staffing-clearance` | Credential and sanction checks before assigning clinical work       | `credentialing`  |
| `aid-voucher-reconciliation`  | Voucher settlement and exception reporting for humanitarian aid     | `aid-settlement` |

## Protocol Projections

These examples show the transaction shapes a team might hand to a real platform runtime.

| Example                           | Platform           | Adapter                                                    |
| --------------------------------- | ------------------ | ---------------------------------------------------------- |
| `fabric-traceability-projection`  | Hyperledger Fabric | Chaincode-style invocations for recall and shipment events |
| `besu-order-privacy-projection`   | Hyperledger Besu   | Privacy-group contract calls for selective disclosure      |
| `corda-clearance-flow-projection` | R3 Corda           | Flow/state payloads for staffing clearance decisions       |

## MPC and Key Management

| Example                                                                              | Technique                                                                    |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `mpc-sealed-bid-auction`                                                             | Additive secret sharing across three competing suppliers                     |
| `mpc-joint-risk-analysis`                                                            | Cross-institution aggregate credit-risk reporting with threshold checks      |
| [Quantum-resistant key sharing](../examples/quantum-resistant-key-sharing/README.md) | Recover a signing key with 3 of 5 authenticated shares and verify a document |

## HSM

| Example                   | Pattern                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `hsm-transaction-signing` | EC P-256 key generation and ECDSA-SHA256 signing                                   |
| `hsm-key-ceremony`        | Root key ceremony combining HSM signing with 3-of-5 Shamir threshold custodianship |
| `hsm-envelope-encryption` | DEK/KEK envelope encryption for sensitive trade documents                          |

## Post-Quantum Cryptography

Local teaching examples using algorithms specified in NIST FIPS 203 and 204.

| Example                                                            | Technique                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `kyber-kem-key-exchange`                                           | ML-KEM-768 key encapsulation for quantum-resistant key establishment                               |
| `hybrid-kem-settlement`                                            | X25519 + ML-KEM-768 hybrid KEM for defense-in-depth key exchange                                   |
| [Quantum-safe payment](../examples/quantum-safe-payment/README.md) | Rotated bank credentials, hybrid envelopes and three independent signatures for one SQLite posting |
| `quantum-safe-merkle-root-payment`                                 | BIP-360-inspired Pay-to-Merkle-Root with post-quantum commitments                                  |

See the [packed SDK interoperability example](../examples/kyber-kem-key-exchange/README.md#packed-sdk-interoperability) for both directions of all six parameter sets.

## STARK Settlement

| Example                                                                                    | Technique                                                                      |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [Account-authorized STARK settlement](../examples/stark-cross-border-settlement/README.md) | Enrolled ML-DSA-65 owner signs externally, replay returns the original receipt |

The [payment TLS demo](../examples/hybrid-kem-settlement/README.md#local-authenticated-transport) exercises peer authentication, credential rotation and the negotiated hybrid group.

## Integration Sketches

| Example                             | SDK                                             |
| ----------------------------------- | ----------------------------------------------- |
| `fabric-gateway-integration-sketch` | `@hyperledger/fabric-gateway` + `@grpc/grpc-js` |
| `besu-ethers-integration-sketch`    | `ethers` v6 with contract ABI                   |
| `corda-rest-integration-sketch`     | HTTP gateway boundary (REST)                    |

## Running

Run all examples:

```bash
npm run examples
```

Run individual examples:

```bash
# Business scenarios
npm run example:food-recall
npm run example:order-sharing
npm run example:staffing-clearance
npm run example:aid-reconciliation

# Protocol projections
npm run example:fabric-projection
npm run example:besu-projection
npm run example:corda-projection

# MPC and threshold cryptography
npm run example:mpc-auction
npm run example:mpc-risk-analysis
npm run example:quantum-key-sharing

# HSM key management
npm run example:hsm-tx-signing
npm run example:hsm-key-ceremony
npm run example:hsm-envelope-encryption

# Post-quantum cryptography
npm run example:kyber-kem
npm run example:pq-sdk-interop
npm run example:hybrid-kem
npm run example:payment-tls
npm run example:quantum-safe-payment
npm run example:quantum-safe-merkle-root-payment
# Local EVM and Fabric mock, shared vector and spend authority (Foundry required)
npm run example:p2mr-evm

# STARK settlement
npm run example:stark-settlement

# Integration sketches
npm run example:fabric-gateway
npm run example:besu-ethers
npm run example:corda-rest
```

Full command list in [package.json](../package.json).

The [Merkle-root payment example](../examples/quantum-safe-merkle-root-payment/README.md) includes its v2 byte specification, shared vector and local EVM prerequisites.

### Verify a Stone debit proof

Run `npm run example:stark-settlement -- --real-prover` to verify a genuine local proof before simulated fiat posting. [Prerequisites, trust profile and fixture](../examples/stone-verification/README.md).
