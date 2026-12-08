# @psavelis/enterprise-blockchain

TypeScript SDK for post-quantum payment building blocks, MPC, HSM patterns, STARK proof workflows, and settlement integration examples.

[![npm version](https://img.shields.io/npm/v/@psavelis/enterprise-blockchain)](https://www.npmjs.com/package/@psavelis/enterprise-blockchain)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://github.com/psavelis/enterprise-blockchain/blob/main/LICENSE)

## Install

```bash
npm install @psavelis/enterprise-blockchain
```

The install command follows npm's current `latest` tag. For a pinned version, use the README shipped with that version. For strict payments, verify and install the exact archive approved for your deployment. [Signed release instructions](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/sdk-release-staging.md)

```typescript
import { KyberKem } from "@psavelis/enterprise-blockchain/mpc";

// Post-quantum key exchange (NIST FIPS 203)
const kem = new KyberKem();
const { publicKey, secretKey } = kem.generateKeyPair("ml-kem-768");
const { ciphertext, sharedSecret } = kem.encapsulate(publicKey, "ml-kem-768");
const decrypted = kem.decapsulate(ciphertext, secretKey, "ml-kem-768");
console.log(Buffer.from(sharedSecret).equals(decrypted)); // true
```

---

## Upgrading from 1.x

SDK 2.0 changes two public ledger operations in `@psavelis/enterprise-blockchain/stark-settlement`.

- Pass the account owner's `spendingPublicKey` to `ledger.createAccount`. For existing accounts, bind the key to the recorded owner through your authenticated enrollment process before enabling debits.
- Build the final `TransactionPayload` with the ledger ID, transaction ID, idempotency key and validity window. Sign the complete payload in the owner's signing component and pass `{ payload, signature }` to `ledger.submitTransaction`. Keep the signing secret in the owner's component.

Custom persistence adapters must commit authorization, both balances and the proof atomically. The [STARK settlement example](#8-stark-settlement-layer) shows the commercial-profile API. For strict payments, follow the [external consumer migration guide](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/sdk-production-readiness.md#migrate-external-consumers).

## Payment deployment

The commercial payment examples use X25519 with ML-KEM-768 and ML-DSA-65. The opt-in strict staging profile uses ML-KEM-1024, ML-DSA-87, AES-256-GCM and SHA-384 with mutually authenticated TLS 1.3. Verify the signed archive from the approved revision and follow the installation and migration instructions before enabling settlement. The strict path refuses unqualified Fabric, Besu and Corda links. The Bitcoin, Solana and fiat adapters simulate settlement. [SDK migration](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/sdk-production-readiness.md) · [Signed release instructions](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/sdk-release-staging.md)

Set `PAYMENT_PROFILE=cnsa-2.0` for strict payment processes. The process profile blocks unapproved connector I/O, built-in settlement simulations, commercial TLS listeners, legacy HSM operations, software document-key creation and recovery signing, and P2MR spending or device attestation. For the strict Node.js transport, import the client and listener from the published subpath. Each hop needs operator-provisioned ML-DSA-87 leaf and trust anchor files, a sibling private key, a signed current CRL in `crlFile` and its independently approved SHA-384 digest in `crlSha384File`. Use separately enrolled peers for both legs of a relay, with explicit `clientAuth` and `serverAuth` extended key usages for their roles.

```typescript
import {
  startStrictPaymentIngress,
  startStrictPaymentReceiver,
  sendStrictPayment,
  type StrictPaymentHop,
} from "@psavelis/enterprise-blockchain/payment-transport";
```

The commercial TLS listener requires the `X25519MLKEM768` group. Strict payment TLS requires `MLKEM1024`, `TLS_AES_256_GCM_SHA384`, native recognition of ML-DSA-87 certificates and a compatible OpenSSL CLI for certificate validation. The staged payment reference uses the corrected Node 24.23.0 build. Set each hop's `runtimeSha384` and `certificateVerifier.sha384` to the independently approved SHA-384 digests of Node and the OpenSSL certificate verifier. Set `certificateVerifier.executable` to the absolute path of that OpenSSL CLI. The receiver callback verifies application authorization and decides settlement. See the [staging transport runbook](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/cnsa-payment-staging.md) for trust and revocation configuration.

For portable staging backups, import `createEncryptedStagingBackup` and `restoreEncryptedStagingBackup` from `@psavelis/enterprise-blockchain/mpc`. Use a dedicated AES-256 key with an immutable key ID and pin the archive SHA-384 and the independently reconciled state SHA-384 through the recovery trust channel. [Backup and restore runbook](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/staging-custody.md#checked-backup-and-restore)

## Industry Use Cases

### 1. Post-Quantum Key Exchange (ML-KEM-768)

**Use case:** Secure key agreement for encrypted channels, protecting against "harvest now, decrypt later" quantum attacks.

```typescript
import { KyberKem } from "@psavelis/enterprise-blockchain/mpc";

// Server generates long-term key pair
const kem = new KyberKem();
const server = kem.generateKeyPair("ml-kem-768");

// Client encapsulates a shared secret using server's public key
const { ciphertext, sharedSecret: clientKey } = kem.encapsulate(
  server.publicKey,
  "ml-kem-768",
);

// Server decapsulates to derive the same shared secret
const serverKey = kem.decapsulate(ciphertext, server.secretKey, "ml-kem-768");

// Both parties now have identical 32-byte keys for AES-256-GCM
console.log(Buffer.from(clientKey).equals(serverKey)); // true
```

---

### 2. Post-Quantum Digital Signatures (ML-DSA-65)

**Use case:** Transaction signing, document authentication, code signing — quantum-resistant.

```typescript
import { MlDsaSigner } from "@psavelis/enterprise-blockchain/mpc";

const signer = new MlDsaSigner();
const { publicKey, secretKey } = signer.generateKeyPair("ml-dsa-65");

// Sign a transaction payload
const payload = Buffer.from(
  JSON.stringify({
    from: "alice",
    to: "bob",
    amount: "1000000",
    timestamp: Date.now(),
  }),
  "utf8",
);

const { signature } = signer.sign(payload, secretKey, "ml-dsa-65");

// Anyone can verify with the public key
const isValid = signer.verify(payload, signature, publicKey, "ml-dsa-65");
console.log("Signature valid:", isValid); // true
```

---

### 3. Hybrid Key Encapsulation (X25519 + ML-KEM-768)

**Use case:** Defense-in-depth during the quantum transition — secure if either algorithm holds.

```typescript
import { HybridKem } from "@psavelis/enterprise-blockchain/mpc";

const hybrid = new HybridKem();

// Recipient generates both classical and post-quantum key pairs
const recipient = hybrid.generateKeyPairs();

// Sender encapsulates using both channels
const { x25519EphemeralPublicKeyDer, kyberCiphertext, combinedKey } =
  hybrid.encapsulate(recipient.x25519.publicKey, recipient.kyber.publicKey);

// Recipient decapsulates to derive the same combined key
const { combinedKey: recipientKey } = hybrid.decapsulate(
  recipient.x25519.privateKey,
  recipient.kyber.secretKey,
  x25519EphemeralPublicKeyDer,
  kyberCiphertext,
);

// Both parties have identical 32-byte keys
console.log(combinedKey.equals(recipientKey)); // true
```

---

### 4. Threshold Secret Sharing (Shamir k-of-n)

**Use case:** Key custody, board approvals, disaster recovery — any 3 of 5 shareholders can reconstruct.

```typescript
import { QuantumResistantVault } from "@psavelis/enterprise-blockchain/mpc";

const vault = new QuantumResistantVault({ fieldMode: "production" });

// CEO's master key (256-bit secret)
const masterKey =
  0xdeadbeefcafebabedeadbeefcafebabedeadbeefcafebabedeadbeefcafebaben;

// Distribute to 5 board members, require 3 to reconstruct
const shareholders = ["ceo", "cfo", "cto", "legal", "audit"];
const shares = vault.distributeSecret(masterKey, shareholders, 3);

// Any 3 shareholders can reconstruct
const subset = [shares.get("ceo")!, shares.get("cto")!, shares.get("audit")!];
const reconstructed = vault.reconstructSecretBigint(subset, 3);

console.log(reconstructed === masterKey); // true
// With only 2 shares: returns null (k-1 reveals nothing)
```

---

### 5. MPC additive share reconstruction

**Use case:** Reconstruct per-bank additive shares and combine the results in a local joint risk analysis demo.

```typescript
import { MPCEngine } from "@psavelis/enterprise-blockchain/mpc";

const mpc = new MPCEngine();

const parties = ["bank-a", "bank-b", "bank-c"];
parties.forEach((id) =>
  mpc.registerParty({ id, name: id, endpoint: `https://${id}.example.com` }),
);

// Each bank's synthetic exposure has its own reconstruction round.
const exposures = {
  "bank-a": 50_000_000,
  "bank-b": 75_000_000,
  "bank-c": 25_000_000,
};

let total = 0;
for (const [bankId, exposure] of Object.entries(exposures)) {
  const roundId = "exposure-" + bankId;
  for (const share of mpc.splitSecret(exposure, parties)) {
    mpc.submitShare(roundId, share);
  }
  total += mpc.compute(roundId, "sum").aggregate;
  mpc.releaseComputation(roundId);
}

console.log("Total market exposure:", total); // 150,000,000
```

---

### 6. HSM Envelope Encryption

**Use case:** Exercise envelope encryption with the in-process HSM simulator.

```typescript
import { HsmClient } from "@psavelis/enterprise-blockchain/hsm";

const hsm = new HsmClient();
hsm.initialize({ slotId: "slot-1", label: "software-demo" });

// Generate a Key Encryption Key (KEK) inside the HSM
hsm.generateSymmetricKey("master-kek");

// Encrypt a sensitive document
const document = JSON.stringify({
  ssn: "123-45-6789",
  accountNumber: "9876543210",
  balance: 1_500_000,
});

const { wrappedDek, encryptedRecord } = hsm.encryptWithEnvelope(
  "master-kek",
  document,
);

// Decrypt when needed
const decrypted = hsm.decryptWithEnvelope(wrappedDek, encryptedRecord);
console.log(JSON.parse(decrypted).balance); // 1500000

// Full audit trail
const auditLog = hsm.getAuditLog();
console.log("Operations logged:", auditLog.length);
```

---

### 7. HSM Transaction Signing

**Use case:** Sign synthetic transactions with software-held keys and an audit log.

```typescript
import { HsmClient } from "@psavelis/enterprise-blockchain/hsm";

const hsm = new HsmClient();
hsm.initialize({ slotId: "slot-1", label: "signing-hsm" });

// Generate signing key pair (EC P-256)
const { keyLabel } = hsm.generateKeyPair("tx-signing-key");

// Sign a transaction
const transaction = {
  type: "transfer",
  from: "0xAlice",
  to: "0xBob",
  value: "1000000000000000000", // 1 ETH
  nonce: 42,
  chainId: 1,
};

const { signature } = hsm.sign(keyLabel, JSON.stringify(transaction));

// Verify signature (typically done by blockchain nodes)
const isValid = hsm.verify(keyLabel, JSON.stringify(transaction), signature);
console.log("Transaction signature valid:", isValid); // true
```

---

### 8. STARK Settlement Layer

**Use case:** Cross-border payments with recursive proof aggregation and multi-rail settlement.

```typescript
import {
  createDefaultContext,
  LedgerService,
  type TransactionPayload,
} from "@psavelis/enterprise-blockchain/stark-settlement";

const ctx = createDefaultContext();
const ledger = new LedgerService(ctx, "synthetic-clearing");
const owner = ctx.dilithium.generateKeyPair();
const receiver = ctx.dilithium.generateKeyPair();
const alice = await ledger.createAccount({
  externalAddress: "alice",
  assetType: "SOL",
  spendingPublicKey: owner.publicKey,
  initialBalance: 10000000000n,
});
const bob = await ledger.createAccount({
  externalAddress: "bob",
  assetType: "SOL",
  spendingPublicKey: receiver.publicKey,
});
const createdAt = Date.now();
const payload: TransactionPayload = {
  ledgerId: ledger.ledgerId,
  txId: ctx.clock.uuid(),
  idempotencyKey: ctx.clock.uuid(),
  createdAt,
  expiresAt: createdAt + 60000,
  type: "transfer",
  fromAccountId: alice.id,
  toAccountId: bob.id,
  assetType: "SOL",
  amount: "1000000000",
  metadata: {},
};
// The owner performs this operation outside the ledger.
const signature = ctx.transactionSigning.signPayload(payload, owner.secretKey);
const tx = await ledger.submitTransaction({ payload, signature });
console.log(tx.transaction.txId);
```

---

### 9. Local Pay-to-Merkle-Root policy

**Use case:** Verify a spend against a synthetic output using the commercial-profile ML-DSA-65 policy.

```typescript
import { MlDsaSigner } from "@psavelis/enterprise-blockchain/mpc";
import {
  buildSpendProof,
  createMultisigLeaf,
  createP2MROutput,
  createSingleSigLeaf,
  createTimelockLeaf,
  encodeSpendMessage,
  hashPublicKey,
  interpretScript,
  P2MROutputStore,
  verifySpendProofStructure,
} from "@psavelis/enterprise-blockchain/p2mr";

const signer = new MlDsaSigner();
const primary = signer.generateKeyPair("ml-dsa-65");
const backup = signer.generateKeyPair("ml-dsa-65");
const board = Array.from({ length: 3 }, () =>
  signer.generateKeyPair("ml-dsa-65"),
);
const { output, tree } = createP2MROutput({
  leaves: [
    createSingleSigLeaf(hashPublicKey(primary.publicKey)),
    createTimelockLeaf(
      hashPublicKey(backup.publicKey),
      Date.now() + 86_400_000,
    ),
    createMultisigLeaf(
      board.map((key) => hashPublicKey(key.publicKey)),
      2,
    ),
  ],
  value: 100_000_000n,
});

const store = new P2MROutputStore();
store.add(output);
const message = encodeSpendMessage({
  domain: "31".repeat(32),
  outputId: output.outputId,
  merkleRoot: output.merkleRoot,
  leafHash: tree.leafHashes[0]!,
  recipient: "12".repeat(20),
  value: output.value,
});
const { signature } = signer.sign(message, primary.secretKey, "ml-dsa-65");
const proof = buildSpendProof({
  outputId: output.outputId,
  tree,
  leafIndex: 0,
  witness: { publicKeys: [primary.publicKey], signatures: [signature] },
});
const structure = verifySpendProofStructure(proof, output);
const authorization = interpretScript({
  leaf: proof.revealedLeaf,
  witness: proof.witness,
  message,
});
if (!structure.valid || !authorization.valid)
  throw new Error("Local spend verification failed");
store.markSpent(output.outputId);
console.log("Verified spend recorded in the local output store");
```

---

## Subpath Exports

| Import Path                                            | Description                                           |
| ------------------------------------------------------ | ----------------------------------------------------- |
| `@psavelis/enterprise-blockchain/mpc`                  | ML-KEM, ML-DSA, Hybrid KEM, Shamir SSS, MPC Engine    |
| `@psavelis/enterprise-blockchain/hsm`                  | PKCS#11 HSM simulator, envelope encryption, signing   |
| `@psavelis/enterprise-blockchain/p2mr`                 | Local Pay-to-Merkle-Root policy examples              |
| `@psavelis/enterprise-blockchain/stark-settlement`     | 3-tier STARK proof aggregation, multi-rail settlement |
| `@psavelis/enterprise-blockchain/credentialing`        | Clinical credential verification (healthcare)         |
| `@psavelis/enterprise-blockchain/privacy`              | Selective disclosure ledger (finance)                 |
| `@psavelis/enterprise-blockchain/traceability`         | Supply-chain traceability (food/pharma)               |
| `@psavelis/enterprise-blockchain/aid-settlement`       | Aid voucher reconciliation (humanitarian)             |
| `@psavelis/enterprise-blockchain/protocols`            | Fabric/Besu/Corda adapter interfaces                  |
| `@psavelis/enterprise-blockchain/integrations`         | Combined Fabric, Besu and Corda clients               |
| `@psavelis/enterprise-blockchain/integrations/fabric`  | Fabric Gateway client                                 |
| `@psavelis/enterprise-blockchain/integrations/besu`    | Besu JSON-RPC client                                  |
| `@psavelis/enterprise-blockchain/integrations/corda`   | Corda REST gateway client                             |
| `@psavelis/enterprise-blockchain/payment-transport`    | Profile-checked TLS payment transport                 |
| `@psavelis/enterprise-blockchain/shared`               | Utilities, crypto primitives, stores                  |
| `@psavelis/enterprise-blockchain/shared/telemetry`     | createTracer, createMeter, withSpan helpers           |
| `@psavelis/enterprise-blockchain/shared/telemetry-sdk` | OpenTelemetry SDK initialization                      |

---

## Architecture

Strict hexagonal architecture with clean domain/ports/adapters separation. Domain layers never import SDK code.

```
┌─────────────────────────────────────────────────────────────────┐
│                    Application Services                          │
│  LedgerService │ AggregatorService │ SettlementService           │
└──────────────────────────┬──────────────────────────────────────┘
                           │
┌──────────────────────────┴──────────────────────────────────────┐
│                     Domain Ports                                  │
│  StarkProofGeneratorPort │ LedgerPersistencePort │ SettlementPorts│
└──────────────────────────┬──────────────────────────────────────┘
                           │
┌──────────────────────────┴──────────────────────────────────────┐
│                 Infrastructure Adapters                           │
│  StoneProofAdapter │ SolanaAdapter │ BitcoinAdapter │ FiatAdapter │
└─────────────────────────────────────────────────────────────────┘
```

---

## Key Features

| Feature                   | Standard/Implementation                           |
| ------------------------- | ------------------------------------------------- |
| Post-Quantum Key Exchange | NIST FIPS 203 (ML-KEM-768)                        |
| Post-Quantum Signatures   | NIST FIPS 204 (ML-DSA-65)                         |
| Hybrid KEM                | X25519 + ML-KEM-768 (Chrome/Firefox TLS approach) |
| STARK Proofs              | 3-tier recursive aggregation (8,192 tx/block)     |
| Simulated settlement      | Solana, Bitcoin (PSBT), Fiat (ISO 20022)          |
| HSM simulator             | PKCS#11-style operations and audit logging        |
| Threshold Secret Sharing  | Shamir k-of-n with 256-bit production field       |
| Bitcoin policy examples   | BIP-360-inspired Pay-to-Merkle-Root               |
| Observability             | OpenTelemetry tracing and metrics                 |

---

## Peer Dependencies

Use the entry point for the rail your application needs. The aggregate `/integrations` entry remains available for applications that use the combined exports and install the Fabric, Besu and instrumentation peers.

| Connector import       | Runtime peers for the connector                                             |
| ---------------------- | --------------------------------------------------------------------------- |
| `/integrations/fabric` | `@hyperledger/fabric-gateway`, `@grpc/grpc-js`, and the instrumentation API |
| `/integrations/besu`   | `ethers` and the instrumentation API                                        |
| `/integrations/corda`  | The instrumentation API                                                     |

Each connector uses `@opentelemetry/api` and `@opentelemetry/semantic-conventions` for instrumentation. Their exporter and SDK peers apply when using `/shared/telemetry-sdk`. The strict SDK profile refuses these connectors. Use a transport with deployment-specific approval before enabling a rail.

```sh
# Select the connector peers for your application
npm install @opentelemetry/api @opentelemetry/semantic-conventions
npm install @hyperledger/fabric-gateway @grpc/grpc-js  # Fabric
npm install ethers                                     # Besu

# Optional OTLP exporter and SDK
npm install @opentelemetry/sdk-node @opentelemetry/sdk-metrics @opentelemetry/resources \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http

# Optional commercial-profile Starknet fixture
npm install 'starknet@^10.8.0'
```

---

## Requirements

- Node.js ≥ 22.14.0 for the SDK modules and software cryptography. Match the TLS capabilities above when deploying payment transport.
- TypeScript ≥ 5.0 (ESM modules)

---

## Documentation

- [Main Repository](https://github.com/psavelis/enterprise-blockchain)
- [Architecture Guide](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/architecture/README.md)
- [22 Runnable Examples](https://github.com/psavelis/enterprise-blockchain/tree/main/examples)
- [Skills Reference](https://github.com/psavelis/enterprise-blockchain/tree/main/skills)

---

## License

Apache 2.0

## Bank keys

The `/mpc` export includes `BankKeyDirectory` for signed enrollments. `SoftwareBankKeyProvider` and `encapsulateForBank` serve commercial payment flows. For strict payments, use enrolled custody through `ManagedBankProvider` or an independently approved implementation of `CnsaPaymentSender` and `CnsaPaymentReceiver`. Verify custody on the target hardware.

The published `/hsm` entry point exports the in-memory HSM simulator for the commercial profile. The repository’s optional classical PKCS#11 adapter also requires the commercial profile. The strict payment CLI uses the managed custody provider under `/mpc`, with an independently enrolled device attestation key. The provider checks the receipt and verifies signing results with the current enrolled ML-DSA-87 key. `ManagedCustodyError.code` supplies a local diagnostic when a managed operation fails. Use the [managed custody protocol](https://github.com/psavelis/enterprise-blockchain/blob/main/docs/security/staging-custody.md) for bridge setup, enrollment and diagnostic codes.

## Ledger authorization

The strict payment profile refuses legacy STARK signing key generation, transaction signing and signature verification, account enrollment, transaction posting, proof dispatch and settlement outbox creation. These restrictions apply to directly constructed SDK services and signing adapters. Use ledger queries for read-only reconciliation.

The Bitcoin, Solana and fiat simulators are commercial-only, including deposit subscriptions and callbacks, synthetic funding lookups and health checks.

The mock and Starknet proof adapters are commercial-profile fixtures. The Starknet fixture produces commitments and checks block structure. Real Starknet proof acceptance requires a deployed and independently validated Cairo verifier.

Enroll `spendingPublicKey` when creating a mirror account and sign the final `TransactionPayload` on the owner side. Pass `{payload,signature}` to `ledger.submitTransaction`. Custom persistence adapters must atomically commit authorization, both balances and the proof. See the [account-authorization example](https://github.com/psavelis/enterprise-blockchain/tree/main/examples/stark-cross-border-settlement).
